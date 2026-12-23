'use strict';
const { randomUUID }=require('node:crypto');
const {choose,scale,micros,charge,createProviders,STRATEGIES}=require('openvibe-sdk/compute');
const {deskDeadline}=require('../sessions/store').maintenance; // the same billable-desk deadline sessions meter by
const obj=v=>typeof v==='string'?JSON.parse(v):v;
const bare=v=>String(v || '').replace(/^user:/,'');
// The least memory a rented plan needs to be worth offering for each kind when the caller names none (12-05): a
// browser under 2 GB thrashes, a desktop under 4 GB too, and a 128 MB box runs a function but not a coding agent.
const PLAN_RAM_FLOOR_MB=Object.freeze({browser:2048,desktop:4096,code:512,linux:256,function:128,gpu:0});
function createBroker({db,config,desks,now=Date.now,fetchImpl=globalThis.fetch,adapters,nodeOffers=null,log=console}) {
 const cfg=config.compute || {pools:{},inventory:{},providers:{},operators:[],dry_run:true};
 const {createSandboxProviders,createPriceReader}=require('./sandbox-providers');
 const providers=adapters || {...createProviders({fetch:fetchImpl,config:cfg.providers,now}),...createSandboxProviders({config:cfg,fetchImpl,now,prices:createPriceReader({fetchImpl,now})})};
 let timer=null,running=null,finish=null,finishJobs=null;
 const month=()=>new Date(now()).toISOString().slice(0,7);
 const journal=(event,detail={},r={})=>db.query('INSERT INTO run_compute_journal (at,event,rental,pool,detail) VALUES ($1,$2,$3,$4,$5)',[now(),event,r.id || null,r.pool || null,JSON.stringify(detail)]);
 const live=()=>db.many("SELECT * FROM run_compute_rentals WHERE state <> 'released'");
 async function poolConfig(id) {
  const p=Object.hasOwn(cfg.pools,id)?cfg.pools[id]:null; if(!p) throw Object.assign(new Error('unknown compute pool'),{status:422,code:'run.compute.pool'});
  const saved=await db.maybe('SELECT * FROM run_compute_pools WHERE id=$1',[id]);
  return {...p,strategy:saved?.strategy || p.strategy || 'automatic',last_machine:saved?.last_machine};
 }
 async function inventory(hosts,owner) {
  const rentals=await live();
  const counts=await db.many("SELECT machine, count(*)::int AS n FROM run_sessions WHERE state IN ('running','starting') AND machine IS NOT NULL GROUP BY machine");
  const jobs=await db.many("SELECT node_id,count(*)::int AS n FROM run_jobs WHERE state IN ('placed','running') GROUP BY node_id");
  return hosts.map(h=>{
   const rental=rentals.find(r=>r.machine===h.machine_id);
   const rented=rental?obj(rental.quote):{};
   const v={...(rental?{pool:rental.pool,ram_mb:rented.ram_mb,region:rented.region,tier:rented.tier}:{}),...(cfg.inventory[h.machine_id] || {})};
   const ramPerSession=Math.max(cfg.pools[v.pool]?.kind==='desktop'?2048:300,Number(v.measured_peak_ram_mb) || 0,Number(cfg.pools[v.pool]?.measured_peak_ram_mb) || 0);
   const sessions=Math.max(counts.find(c=>c.machine===h.machine_id)?.n || 0,(h.max_browser_desks || 0)-(h.free || 0))+(jobs.find(j=>j.node_id===h.machine_id)?.n || 0);
   return {...v,id:h.machine_id,owner:h.trust==='user-owned'?bare(owner):null,
    tier:rental?(rented.tier || 'partner'):h.trust==='user-owned'?'own':h.trust==='community'?'community':h.trust==='first-party'?(v.tier || 'dedicated'):'partner',
    hourly:rental?Number(rental.hourly_micros)/1e6:(h.trust==='user-owned'?0:v.hourly ?? null),currency:rental?.currency || v.currency || 'USD',
    health:h.online?'up':'down',free_slots:Number(h.free) || 0,
    free_ram_mb:Number(h.free_ram_mb ?? (v.ram_mb!=null?Math.max(0,v.ram_mb-1024-sessions*ramPerSession):0)),
    sessions,draining:rental?['draining','releasing','uncertain'].includes(rental.state):Boolean(v.draining),managed:Boolean(rental),
    state:rental?.state || 'running',idle_since:rental?.idle_since==null?undefined:Number(rental.idle_since)};
  });
 }
 async function decide(row,hosts) {
  const pool=await poolConfig(row.compute_pool);
  const rentalMachines=await inventory(hosts,row.owner);
  const allowed=row.requirements?.trust;
  const filtered=hosts.filter(h=>!allowed || allowed.includes(h.trust)).map(h=>h.machine_id);
  const candidates=rentalMachines.filter(m=>filtered.includes(m.id) && (!m.pool || m.pool===row.compute_pool));
  const d=choose({strategy:row.compute_strategy || pool.strategy,owner:bare(row.owner),kind:row.kind,machine:row.machine_asked || undefined,
   region:row.requirements?.region==='nearest'?undefined:row.requirements?.region,max_hourly:row.requirements?.max_cost_usd == null ? undefined : row.requirements.max_cost_usd / Math.max(1,row.ttl_s || 3600) * 3600,public_egress:pool.public_egress!==false,ram_mb:pool.measured_peak_ram_mb},candidates,pool,{now:now(),current:null});
  if(d.selected) {
   const prev=await db.maybe('SELECT * FROM run_compute_pools WHERE id=$1',[row.compute_pool]);
   if(prev?.last_tier && prev.last_tier!==d.tier) await journal('strategy.switch',{from:prev.last_tier,to:d.tier,strategy:d.strategy,reasons:d.reasons},{pool:row.compute_pool});
   await db.query('INSERT INTO run_compute_pools (id,strategy,last_machine,last_tier) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO UPDATE SET last_machine=EXCLUDED.last_machine,last_tier=EXCLUDED.last_tier',[row.compute_pool,pool.strategy,d.selected,d.tier]);
  }
  return d;
 }
 async function quotes(poolId) {
  const p=await poolConfig(poolId);
  const results=await Promise.all((p.providers || []).map(async name=>{
   if(!providers[name]) return {provider:name,quotes:[],error:'unsupported provider'};
   try {return {provider:name,quotes:await providers[name].quote({gpu_mb:p.gpu_mb || 0})};}
   catch {return {provider:name,quotes:[],error:'catalogue unavailable or credentials required'};}
  }));
  return results;
 }
 async function reserve(pool,q) {
  const pc=cfg.providers[q.provider] || {};
  if(!pc.key || micros(pc.monthly_cap || '0')===0n) return {reason:'quote only: key and positive monthly cap required'};
  if(q.provisionable===false || !pc.image || !pc.costs_bounded || pc.extra_hourly==null) return {reason:'quote only: prepared image and bounded disk/egress costs required'};
  if(q.currency!==pc.currency || q.expires_at<now() || !Number.isFinite(q.hourly) || q.hourly<=0) return {reason:'invalid or expired quote'};
  const p=await poolConfig(pool);
  if(pc.managed && (!pc.enabled || !pc.allowed_kinds.includes(p.kind || 'browser') || (pc.promotion_expires && !(Date.parse(pc.promotion_expires)>now())))) return {reason:'provider disabled, kind refused or promotion expired'};
  const hourly=BigInt(Math.ceil(q.hourly*1e6))+micros(pc.extra_hourly);
  if(p.max_hourly!=null && hourly>micros(p.max_hourly)) return {reason:'total price exceeds pool ceiling'};
  let runtime=Math.min(3600000,Math.max(60000,p.max_runtime_ms || 3600000));
  // 12-13: a per-session cap (USD) shortens the rental to what it may cost, deletion quantum and setup included; one that
  // cannot run a minute within it is refused.
  const sessionCap=micros(pc.session_cap || '0');
  const overSession={reason:'one session would cost more than the per-session cap'};
  if(sessionCap>0n){
   const budget=sessionCap-micros(q.setup || 0);
   const quantum=Math.max(1,Number(q.billing_seconds) || 1)*1000;
   const fit=budget>0n?Number(budget*3600000n/hourly)-300000-quantum:-1;
   if(fit<60000) return overSession;
   runtime=Math.min(runtime,fit);
  }
  // Reserve one extra billing quantum for asynchronous deletion. Stop before the reservation's deadline.
  const reserved=charge(hourly,runtime+300000,q.billing_seconds)+micros(q.setup || 0);
  if(sessionCap>0n && reserved>sessionCap) return overSession;
  const cap=micros(pc.monthly_cap);
  return db.tx(async t=>{
   await t.query('INSERT INTO run_compute_budget_locks (provider) VALUES ($1) ON CONFLICT DO NOTHING',['pool:'+pool]);
   await t.maybe('SELECT provider FROM run_compute_budget_locks WHERE provider=$1 FOR UPDATE',['pool:'+pool]);
   await t.query('INSERT INTO run_compute_budget_locks (provider) VALUES ($1) ON CONFLICT DO NOTHING',[q.provider]);
   await t.maybe('SELECT provider FROM run_compute_budget_locks WHERE provider=$1 FOR UPDATE',[q.provider]);
   const poolRows=await t.many("SELECT id FROM run_compute_rentals WHERE pool=$1 AND state <> 'released'",[pool]);
   if(poolRows.length >= (p.max_machines ?? 10)) return {reason:'pool machine limit reached'};
   const rows=await t.many("SELECT * FROM run_compute_rentals WHERE provider=$1 AND (month=$2 OR state <> 'released')",[q.provider,month()]);
   if(rows.some(r=>['uncertain','releasing'].includes(r.state))) return {reason:'an unresolved provider call blocks new rentals'};
   if(pc.managed && rows.filter(r=>r.state!=='released').length>=pc.max_concurrent) return {reason:'provider concurrency limit reached'};
   const settled=await t.value('SELECT COALESCE(SUM(c.amount_micros),0) FROM run_compute_charges c JOIN run_compute_rentals r ON r.id=c.rental WHERE r.provider=$1 AND c.month=$2',[q.provider,month()]);
   const committed=BigInt(settled)+rows.filter(r=>r.state!=='released').reduce((sum,r)=>sum+BigInt(r.reserved_micros),0n);
   if(committed+reserved>cap) return {reason:'monthly cap reached'};
   const r={id:'ov-'+randomUUID(),pool,provider:q.provider,month:month(),currency:q.currency,created_at:now(),deadline:now()+runtime,quote:q};
   await t.query("INSERT INTO run_compute_rentals (id,pool,provider,state,month,currency,hourly_micros,reserved_micros,quote,created_at,deadline) VALUES ($1,$2,$3,'provisioning',$4,$5,$6,$7,$8,$9,$10)",[r.id,pool,r.provider,r.month,r.currency,hourly.toString(),reserved.toString(),JSON.stringify(q),r.created_at,r.deadline]);
   if((committed+reserved)*100n>=cap*80n) await t.query('INSERT INTO run_compute_journal (at,event,rental,pool,detail) VALUES ($1,$2,$3,$4,$5)',[now(),'budget.near_cap',r.id,pool,JSON.stringify({provider:q.provider,cap:pc.monthly_cap,committed_micros:(committed+reserved).toString()})]);
   await t.query('INSERT INTO run_compute_journal (at,event,rental,pool,detail) VALUES ($1,$2,$3,$4,$5)',[now(),'provision.reserved',r.id,pool,JSON.stringify({reserved_micros:reserved.toString(),hourly_micros:hourly.toString(),quote:q.id})]);
   return {rental:r};
  });
 }
 async function provision(pool,q) {
  if(cfg.dry_run || !cfg.enabled) return {dry_run:true,provider:q.provider,quote:q.id,hourly:q.hourly,currency:q.currency};
  const result=await reserve(pool,q); if(!result.rental) return result;
  const r=result.rental;
  // A rented machine joins as the compute owner's own (plan S12, 12-13): an adapter that says joins:true gets a single-use
  // join code from Bot (ref rental:<id>, ~10 minutes) as the machine's environment, and its image pairs with it at boot. It is
  // the one credential that reaches a provider: a code for one machine the provider already hosts, spent on first use. No
  // code, no rental: nothing was asked of the provider, so nothing is charged.
  let env=null;
  if(providers[q.provider]?.joins===true){
   let join=null;
   try { join=desks && typeof desks.rentalPairing==='function' ? await desks.rentalPairing(cfg.owner,r.id) : null; } catch { join=null; }
   if(!join){
    await db.query("UPDATE run_compute_rentals SET state='released',last_error='no join code from Bot; nothing rented' WHERE id=$1",[r.id]);
    await journal('provision.no_join_code',{},r);
    return {reason:'no join code from Bot; nothing rented'};
   }
   env={OV_NETWORK_URL:String(join.network_url||''),OV_PAIRING_ID:String(join.pairing_id||''),OV_PAIRING_CODE:String(join.code),OV_RENTAL_ID:r.id};
  }
  try {
   const remote=await providers[q.provider].provision(q,{label:r.id,image:cfg.providers[q.provider].image,runtime_ms:r.deadline-now(),...(env?{env}:{})});
   if(!remote?.id) throw new Error('no remote id');
   await db.query("UPDATE run_compute_rentals SET remote_id=$2,state='starting' WHERE id=$1",[r.id,String(remote.id)]);
   await journal('provision.accepted',{remote_id:String(remote.id)},r);
   return {rental:r.id};
  } catch (err) {
   // A coded pre-send refusal (template changed/deleted/malformed, or its lookup failed: all before any purchase
   // request) bought nothing, so its hold is released. Anything else may have bought, so the hold is preserved.
   if (err && err.code === 'template_refusal') {
    await db.query("UPDATE run_compute_rentals SET state='released',last_error=$2 WHERE id=$1",[r.id,String(err.message).slice(0,200)]);
    await journal('provision.template_refused',{provider:q.provider},r);
    return {reason:String(err.message)};
   }
   await db.query("UPDATE run_compute_rentals SET state='uncertain',last_error='provision outcome unknown; reservation retained' WHERE id=$1",[r.id]);
   await journal('provision.uncertain',{},r); return {reason:'provider outcome unknown; reservation retained'};
  }
 }
 async function release(r) {
  if(!r.remote_id) return;
  await db.query("UPDATE run_compute_rentals SET state='releasing' WHERE id=$1",[r.id]);
  await journal('release.requested',{},r);
  try {
   await providers[r.provider].release(r.remote_id);
   const h=await providers[r.provider].health(r.remote_id);
   if(!h.deleted) return; // A stop or accepted DELETE is not proof that billing ended.
   const q=obj(r.quote);
   const spent=charge(BigInt(r.hourly_micros),now()-Number(r.created_at),q.billing_seconds)+micros(q.setup || 0);
   await db.tx(async t=>{
    const locked=await t.maybe('SELECT state FROM run_compute_rentals WHERE id=$1 FOR UPDATE',[r.id]);
    if(locked.state==='released')return;
    const begin=Number(r.created_at),end=now();
    const setup=micros(q.setup || 0),runtime=spent-setup;
    let allocated=0n;
    for(let start=begin;start<end;) {
     const d=new Date(start),boundary=Math.min(end,Date.UTC(d.getUTCFullYear(),d.getUTCMonth()+1,1));
     const share=boundary===end?runtime-allocated:runtime*BigInt(boundary-start)/BigInt(end-begin);
     const value=share+(start===begin?setup:0n);allocated+=share;
     await t.query('INSERT INTO run_compute_charges (rental,month,amount_micros) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING',[r.id,new Date(start).toISOString().slice(0,7),value.toString()]);
     start=boundary;
    }
    await t.query("UPDATE run_compute_rentals SET state='released',spent_micros=$2,released_at=$3,last_error=NULL WHERE id=$1",[r.id,spent.toString(),now()]);
   });
   await journal('release.confirmed',{spent_micros:spent.toString(),over_reservation:spent>BigInt(r.reserved_micros)},r);
  } catch {await db.query("UPDATE run_compute_rentals SET last_error='release unconfirmed; billing reservation retained' WHERE id=$1",[r.id]);}
 }
 async function tickOnce() {
  const rentals=await live();
  for(const r of rentals) {
   const pc=cfg.providers[r.provider] || {};
   if(r.state==='provisioning') { // another process may still be completing the call; do not retry it
    if(now()-Number(r.created_at)>60000) await db.query("UPDATE run_compute_rentals SET state='uncertain' WHERE id=$1 AND state='provisioning'",[r.id]);
    continue;
   }
   if(r.state==='releasing') {await release(r); continue;}
   const settled=BigInt(await db.value('SELECT COALESCE(SUM(c.amount_micros),0) FROM run_compute_charges c JOIN run_compute_rentals p ON p.id=c.rental WHERE p.provider=$1 AND c.month=$2',[r.provider,month()]));
   const committed=rentals.filter(x=>x.provider===r.provider).reduce((sum,x)=>sum+BigInt(x.reserved_micros),settled);
   let unhealthy=false;
   if(r.remote_id) { try { const h=await providers[r.provider].health(r.remote_id); unhealthy=h.deleted || ['error','stopped','off','dead'].includes(String(h.state).toLowerCase()); } catch { /* unknown health keeps the reservation and deadline */ } }
   const stop=!cfg.enabled || (pc.managed && (!pc.enabled || (pc.promotion_expires && now()>=Date.parse(pc.promotion_expires)))) || now()>=Number(r.deadline) || committed>micros(pc.monthly_cap || '0') || unhealthy;
   if(stop && r.remote_id) {
    await db.query("UPDATE run_compute_rentals SET state='draining' WHERE id=$1",[r.id]);
    if(r.machine && finish) for(const s of await db.many("SELECT id FROM run_sessions WHERE machine=$1 AND state <> 'ended'",[r.machine])) await finish(s.id);
    if(r.machine && finishJobs) await finishJobs(r.machine);
    const jobs=r.machine ? await db.value("SELECT count(*)::int FROM run_jobs WHERE node_id=$1 AND state IN ('placed','running')",[r.machine]):0;
    const count= r.machine ? await db.value("SELECT count(*)::int FROM run_sessions WHERE machine=$1 AND state <> 'ended'",[r.machine]):0;
    if(!count && !jobs) await release(r);
   }
  }
  if(!cfg.enabled || !cfg.owner || !desks.enabled) return;
  let hosts; try {hosts=await desks.hosts(cfg.owner);} catch {return;}
  // Bot returns a name only for this authenticated owner's own machines. A community seller cannot
  // claim a paid rental by copying its label. The prepared image must enroll a fresh Link identity.
  for(const r of await live()) {
   if(r.state!=='starting' || r.machine || !r.remote_id)continue;
   const matches=hosts.filter(h=>h.trust==='user-owned' && h.name===r.id && h.online);
   if(matches.length!==1)continue;
   const updated=await db.maybe("UPDATE run_compute_rentals SET machine=$2,state='running' WHERE id=$1 AND machine IS NULL AND state='starting' RETURNING id",[r.id,matches[0].machine_id]);
   if(updated)await journal('machine.bound',{machine:matches[0].machine_id,source:'authenticated owner host label'},r);
  }

  for(const id of Object.keys(cfg.pools)) {
   const p=await poolConfig(id);
   const all=await inventory(hosts,cfg.owner);
   const rows=(await live()).filter(r=>r.pool===id);
   const ms=all.filter(m=>m.pool===id || rows.some(r=>r.machine===m.id));
   for(const r of rows) {
    const m=ms.find(m=>m.id===r.machine);
    if(m) {
     if(m.sessions===0 && r.idle_since==null) await db.query('UPDATE run_compute_rentals SET idle_since=$2 WHERE id=$1',[r.id,now()]);
     if(m.sessions>0 && r.idle_since!=null) await db.query('UPDATE run_compute_rentals SET idle_since=NULL WHERE id=$1',[r.id]);
    } else ms.push({id:r.id,state:'provisioning',health:'starting',sessions:null});
   }
   const waiting=await db.many("SELECT created_at,compute_strategy,requirements FROM run_sessions WHERE compute_pool=$1 AND state='placing' AND machine_asked IS NULL AND (compute_strategy IS NULL OR compute_strategy <> 'own') ORDER BY created_at",[id]);
   if(cfg.job_pool===id) waiting.push(...await db.many("SELECT created_at,job->'requirements' AS requirements FROM run_jobs WHERE state='queued' AND class=$1 AND job->>'node' IS NULL AND COALESCE(job->'requirements'->>'objective','') NOT IN ('private','first-party-only')",[p.kind]));
   waiting.sort((a,b)=>Number(a.created_at)-Number(b.created_at));
   const need=obj(waiting[0]?.requirements) || {};
   const desired=scale(p,ms,waiting.map(s=>({created_at:Number(s.created_at)})),{now:now()});
   for(const a of desired.actions) {
    const r=rows.find(r=>r.machine===a.id || r.id===a.id);
    if(a.action==='drain' && r && !cfg.dry_run) {await db.query("UPDATE run_compute_rentals SET state='draining' WHERE id=$1",[r.id]);await journal('drain.started',{reason:a.reason},r);}
    if(a.action==='release' && r && !cfg.dry_run) await release(r);
    if(a.action==='provision') {
     const qs=(await quotes(id)).flatMap(x=>x.quotes).filter(q=>q.provisionable!==false && q.hourly!=null && q.currency===(p.currency || 'USD') && q.ram_mb>=((p.kind==='desktop'?2048:300)+1024));
     const creditAvailable={};
     for(const q of qs) {
      const pc=cfg.providers[q.provider] || {};
      if(!pc.managed || !(Date.parse(pc.credit_expires)>now()+Math.min(3600000,Math.max(60000,p.max_runtime_ms || 3600000))+300000))continue;
      const spent=BigInt(await db.value('SELECT COALESCE(SUM(c.amount_micros),0) FROM run_compute_charges c JOIN run_compute_rentals r ON r.id=c.rental WHERE r.provider=$1',[q.provider]));
      const held=(await live()).filter(r=>r.provider===q.provider).reduce((n,r)=>n+BigInt(r.reserved_micros),0n);
      creditAvailable[q.provider]=micros(pc.credit_amount)-spent-held;
     }
     let candidates=qs.flatMap(q=>{
      const pc=cfg.providers[q.provider] || {};
      if(pc.managed && (!pc.enabled || !pc.allowed_kinds.includes(p.kind || 'browser') || (pc.promotion_expires && !(Date.parse(pc.promotion_expires)>now()))))return [];
      if(!cfg.dry_run && (!pc.key || micros(pc.monthly_cap || '0')===0n || !pc.image || !pc.costs_bounded || pc.extra_hourly==null))return [];
      const resources=need.resources || {};
      const trust=pc.managed?'partner':q.tier==='dedicated'?'first-party':q.tier==='community'?'community':'partner';
      if((need.trust && !need.trust.includes(trust)) || (resources.gpu && !(q.gpu_mb>0))
          || (resources.cpu && !(q.cpu>=resources.cpu)) || (resources.memory_mb && !(q.ram_mb-1024>=resources.memory_mb))
          || (resources.scratch_gb && !(q.disk_gb>=resources.scratch_gb))
          || (need.residency && q.region!==need.residency)
          || (need.region && need.region!=='nearest' && q.region!==need.region)
          || (need.max_latency_ms!=null && !(q.latency_ms<=need.max_latency_ms)))return [];
      const extra=pc.extra_hourly==null?0:Number(micros(pc.extra_hourly))/1e6;
      const duration=Math.min(3600000,Math.max(60000,p.max_runtime_ms || 3600000))+300000;
      const estimate=charge(BigInt(Math.ceil((q.hourly+extra)*1e6)),duration,q.billing_seconds)+micros(q.setup || 0);
      if(need.max_cost_usd!=null && estimate>micros(need.max_cost_usd))return [];
      const promotion=pc.promotion_expires && Date.parse(pc.promotion_expires)>now()+duration && Date.parse(q.promotion_expires)>now()+duration;
      // A free CPU promotion does not waive disk/network or setup charges. Apply confirmed
      // remaining credit to the complete bounded job cost, including a partially covered job.
      const cash=promotion?charge(micros(pc.extra_hourly || '0'),duration,q.billing_seconds)+micros(q.setup || 0):estimate;
      const credit=creditAvailable[q.provider]>0n?creditAvailable[q.provider]:0n;
      const net=cash-(credit>cash?cash:credit);
      const ranked=pc.managed?Number(net)/1e6*3600000/duration:q.hourly+extra;
      return [{...q,hourly:ranked,id:q.provider+':'+q.id,health:'up',free_ram_mb:q.ram_mb-1024,free_slots:p.slots_per_machine || 1}];
     });
     while(true) {
      const d=choose({kind:p.kind,strategy:waiting[0]?.compute_strategy || ({private:'private','first-party-only':'private','lowest-latency':'fastest',cheapest:'cheapest'}[need.objective]) || p.strategy,region:p.region,gpu_mb:p.gpu_mb},candidates,p,{now:now()});
      const q=qs.find(q=>q.provider+':'+q.id===d.selected);
      if(!q){await journal('scale.decision',{reason:a.reason,decision:d,result:{reason:'no eligible rental quote'}},{pool:id});break;}
      const result=await provision(id,q);
      await journal('scale.decision',{reason:a.reason,decision:d,result},{pool:id});
      if(result.rental || result.dry_run || /unknown/.test(result.reason || ''))break;
      // A provider's exhausted cap or pending release must not hide eligible alternatives.
      candidates=candidates.filter(c=>c.provider!==q.provider);
     }
     break; // one fresh quote/reservation per pool/pass, observes previous launches on next pass
    }
   }
  }
 }
 // One pass at a time; a pass asked for while one runs gets one follow-up after it (the running pass may have read
 // the state before the caller's change), shared by every caller during that pass.
 let again=null;
 function tick(){if(!running){running=tickOnce().finally(()=>{running=null;});return running;}if(!again)again=running.catch(()=>{}).then(()=>{again=null;return tick();});return again;}
 async function status() {
  const rentals=await db.many('SELECT * FROM run_compute_rentals ORDER BY created_at DESC LIMIT 200');
  const budgets=[];
  for(const [provider,pc] of Object.entries(cfg.providers || {})) {
   const rs=await db.many("SELECT * FROM run_compute_rentals WHERE provider=$1 AND (month=$2 OR state <> 'released')",[provider,month()]);
   const settled=BigInt(await db.value('SELECT COALESCE(SUM(c.amount_micros),0) FROM run_compute_charges c JOIN run_compute_rentals r ON r.id=c.rental WHERE r.provider=$1 AND c.month=$2',[provider,month()]));
   let spent=settled,committed=settled,hourly=0n;
   for(const r of rs.filter(r=>r.state!=='released')){const h=BigInt(r.hourly_micros);spent+=charge(h,now()-Math.max(Number(r.created_at),Date.parse(month()+'-01T00:00:00Z')),obj(r.quote).billing_seconds);committed+=BigInt(r.reserved_micros);hourly+=h;}
   budgets.push({near_cap:micros(pc.monthly_cap || '0')>0n && committed*100n>=micros(pc.monthly_cap)*80n,provider,currency:pc.currency,cap:pc.monthly_cap,configured:Boolean(pc.key),spent_micros:spent.toString(),committed_micros:committed.toString(),hourly_micros:hourly.toString()});
  }
  let machines=[];
  if(cfg.owner && desks.enabled) {try {machines=await inventory(await desks.hosts(cfg.owner),cfg.owner);} catch {machines=Object.entries(cfg.inventory).map(([id,v])=>({...v,id,health:'unknown'}));}}
  return {enabled:cfg.enabled,dry_run:cfg.dry_run,machines,pools:await Promise.all(Object.keys(cfg.pools).map(async id=>({id,...await poolConfig(id)}))),budgets,rentals,
   sessions:await db.many("SELECT machine,compute_pool,count(*)::int AS sessions FROM run_sessions WHERE state IN ('starting','running') GROUP BY machine,compute_pool"),
   journal:await db.many('SELECT * FROM run_compute_journal ORDER BY id DESC LIMIT 100')};
 }
 // Hourly compute, offered (GET /api/v1/compute/offers, public): every route that could run a machine of a kind now,
 // cheapest first, and the pick. Our own and shared nodes are free to us and come first, summarized by tier and
 // region (never a machine id or an owner); then each matching pool's providers quote live, cached five minutes so
 // a public read never hammers a provider. A quote says whether it can be rented now and, when not, why.
 const quoteCache=new Map();
 const QUOTE_TTL=5*60000;
 async function cachedQuotes(name,gpu_mb) {
  const key=name+':'+(gpu_mb || 0); const hit=quoteCache.get(key);
  if(hit && now()-hit.at<QUOTE_TTL) return hit.value;
  let value;
  try {value={quotes:await Promise.race([providers[name].quote({gpu_mb}),new Promise((_,no)=>setTimeout(()=>no(new Error('timeout')),15000))])};}
  catch(e) {value={quotes:[],error:/key|credential/i.test(e.message)?'needs a key':'price list unavailable'};}
  quoteCache.set(key,{at:now(),value}); return value;
 }
 const EUR_USD=Number(cfg.eur_usd) || 1.08;   // for ranking only: each route keeps its own currency
 const usd=(q)=>q.currency==='EUR'?q.hourly*EUR_USD:q.hourly;
 async function offers({kind='linux',ram_mb=0,max_hourly=null,region=''}={}) {
  const pools=Object.entries(cfg.pools).filter(([,p])=>(p.kind || 'browser')===kind);
  const want=(r)=>(!ram_mb || (Number(r.ram_mb) || 0)>=ram_mb) && (!region || String(r.region || '').toLowerCase().includes(String(region).toLowerCase()));
  const ram_floor_mb=Math.max(Number(ram_mb) || 0,PLAN_RAM_FLOOR_MB[kind] || 0);
  const wantPlan=(q)=>want(q) && (Number(q.ram_mb) || 0)>=ram_floor_mb;
  const routes=[];
  if(cfg.owner && desks.enabled && pools.length) {
   try {
    const ms=await inventory(await desks.hosts(cfg.owner),cfg.owner);
    const groups=new Map();
    for(const m of ms.filter(m=>m.health==='up' && !m.draining && pools.some(([id])=>!m.pool || m.pool===id) && m.tier!=='own')) {
     const k=m.tier+'|'+(m.region || 'unknown'); const g=groups.get(k) || {route:'node',tier:m.tier,region:m.region || 'unknown',machines:0,free_slots:0,ram_mb:0,hourly:m.hourly ?? 0,currency:m.currency || 'USD',available:false};
     g.machines++; g.free_slots+=m.free_slots; g.ram_mb=Math.max(g.ram_mb,Number(m.free_ram_mb) || 0); g.hourly=Math.min(g.hourly,m.hourly ?? 0); g.available=g.free_slots>0; groups.set(k,g);
    }
    routes.push(...[...groups.values()].filter(g=>!ram_mb || g.ram_mb>=ram_mb).map(g=>({...g,reason:g.available?undefined:'no free slot right now'})));
   } catch {/* nodes unreachable: the providers still answer */}
  }
  // The Fabric's public nodes that run this kind (worker:<kind>), up, never a person's own: our servers, shared and
  // community machines, and a TierHive VPS enrolled as a Link node. Priced at their own published marginal rate.
  if(nodeOffers) {
   try {
    const groups=new Map();
    for(const o of await nodeOffers()) {
     if(o.trust==='user-owned' || !(o.health && o.health.status==='up') || !(o.capabilities || []).includes('worker:'+kind)) continue;
     if(region && !String(o.region || '').toLowerCase().includes(String(region).toLowerCase())) continue;
     const p=o.pricing || {}; const perSecond=/second/.test(String(p.unit || '')); const rate=Number(p.marginal_usd_per_unit) || 0;
     const hourly=Math.round((perSecond?rate*3600:rate)*1e6)/1e6;
     if(max_hourly!=null && hourly>max_hourly) continue;
     const tier=o.trust==='first-party'?'dedicated':o.trust || 'community';
     const k=tier+'|'+(o.region || 'unknown')+'|'+hourly;
     const g=groups.get(k) || {route:'node',source:'fabric',tier,region:o.region || 'unknown',machines:0,hourly,hourly_usd:hourly,currency:'USD',available:true};
     g.machines++; groups.set(k,g);
    }
    routes.push(...groups.values());
   } catch {/* the Fabric unreachable: the providers still answer */}
  }
  const names=[...new Set(pools.flatMap(([,p])=>p.providers || []))].filter(n=>providers[n]);
  const errors=[];
  for(const name of names) {
   const {quotes:qs,error}=await cachedQuotes(name,kind==='gpu'?1:0);
   if(error) errors.push({provider:name,error});
   for(const q of qs.filter(q=>q.hourly>0 && wantPlan(q) && (max_hourly==null || usd(q)<=max_hourly))) {
    const pc=cfg.providers[name] || {};
    let why=q.provisionable===false?(q.reason || 'quote only'):!pc.key?'needs a key':micros(pc.monthly_cap || '0')===0n?'needs a monthly cap':cfg.dry_run?'quotes only (dry run)':undefined;
    // The configured template/snapshot id is operator-only: scrub it from any adapter reason before it can
    // leave in this public route (or the cheapest quote, which is the same object).
    if(why && pc.image && why.includes(String(pc.image))) why=why.split(String(pc.image)).join('configured template');
    routes.push({route:'provider',provider:name,id:q.id,region:q.region,tier:q.tier,ram_mb:q.ram_mb,gpu_mb:q.gpu_mb || 0,...(q.gpu?{gpu:q.gpu}:{}),
     ...(q.disk_gb?{disk_gb:q.disk_gb}:{}),...(q.network?{network:q.network}:{}),hourly:q.hourly,currency:q.currency,hourly_usd:Math.round(usd(q)*1e6)/1e6,
     billing_seconds:q.billing_seconds,source:q.source || null,checked_at:q.checked_at || null,quoted_at:q.quoted_at || null,available:!why,...(why?{reason:why}:{})});
   }
  }
  const rank=(r)=>(r.route==='node'?0:1);
  routes.sort((a,b)=>rank(a)-rank(b) || (a.hourly_usd ?? a.hourly)-(b.hourly_usd ?? b.hourly));
  const selected=routes.find(r=>r.available) || null;
  const cheapest=routes.filter(r=>r.route==='provider')[0] || null;
  return {kind,quoted_at:new Date(now()).toISOString(),dry_run:cfg.dry_run,ram_floor_mb,selected,cheapest_quote:cheapest,
   ...(selected?{}:{reason:pools.length?'no route can run it right now':'no pool offers this kind yet'}),routes:routes.slice(0,200),errors};
 }
 // Per-person desk-hour cost report (E2): billable desk seconds per owner in [from,to), and the settled
 // rental charges allocated to them. A rental's settled cost in the window (its whole settled sum pro-rated
 // by overlap with its lifetime) is split across the people whose desks ran on that machine in the window,
 // by their desk seconds there; time no desk used stays unattributed and is reported as such, never spread
 // across people. Unreleased rentals have no settled charges yet, so they allocate nothing.
 async function userReport({from,to}={}) {
  // Query strings may be blank (or repeated); only a single string of decimal digits (optionally negative) is a
  // bound. Number() would round a fraction ('0.99999999999999999', '8640000000000000.4', '1e-400') to a whole
  // value that then passes the integer check, so the spelling is checked before converting.
  const parseMs=v=>typeof v==='number'?v:typeof v==='string'&&/^-?\d+$/.test(v.trim())?Number(v.trim()):NaN;
  const F=parseMs(from),T=parseMs(to);
  // A database bigint can be an integer outside the range Date#toISOString can represent.
  const dateMs=v=>Number.isSafeInteger(v)&&Math.abs(v)<=8640000000000000;
  if(!dateMs(F)||!dateMs(T)||T<=F||T-F>366*86400000) throw Object.assign(new Error('from and to must be integer ms timestamps with from < to spanning at most 366 days'),{status:422,code:'run.compute.report_range'});
  const at=now();
  const overlap=(a,b,c,d)=>Math.max(0,Math.min(b,d)-Math.max(a,c));
  const rows=await db.many('SELECT * FROM run_sessions WHERE started_at IS NOT NULL AND started_at < $1 AND COALESCE(ended_at,$2) > $3',[T,at,F]);
  const users=new Map();
  const ensure=(owner)=>{const u=users.get(owner)||{owner,sessions:0,desk_ms:0,rental_cost_micros:0n,by_currency:{}};users.set(owner,u);return u;};
  const finite=(v)=>v!=null&&Number.isFinite(Number(v));
  for(const r of rows){
   if(!finite(r.started_at)||!finite(r.created_at)) continue;
   const dl=deskDeadline(r);
   if(!finite(dl)) continue;
   const end=Math.min(r.ended_at==null?at:Number(r.ended_at),dl);
   const ms=overlap(Number(r.started_at),end,F,T);
   if(ms<=0) continue;
   const u=ensure(bare(r.owner)); u.sessions++; u.desk_ms+=ms;
  }
  let unattributed=0n;
  const unattributedByCurrency={};
  const rentals=await db.many('SELECT * FROM run_compute_rentals WHERE machine IS NOT NULL');
  for(const r of rentals){
   const lifeStart=Number(r.created_at),lifeEnd=Number(r.released_at ?? r.deadline);
   if(!Number.isFinite(lifeStart)||!Number.isFinite(lifeEnd)) continue;
   const winStart=Math.max(lifeStart,F),winEnd=Math.min(lifeEnd,T);
   if(winEnd<=winStart || lifeEnd<=lifeStart) continue;
   const currency=String(r.currency||'USD').toUpperCase();
   const settled=BigInt(await db.value('SELECT COALESCE(SUM(amount_micros),0) FROM run_compute_charges WHERE rental=$1',[r.id])||0);
   if(settled===0n) continue;
   const periodCost=settled*BigInt(winEnd-winStart)/BigInt(lifeEnd-lifeStart);
   // Each desk's overlap inside this rental's window slice, not the whole report window.
   const sliced=rows.filter(x=>x.machine===r.machine&&finite(x.started_at)&&finite(x.created_at)&&finite(deskDeadline(x))).map(x=>{
    const end=Math.min(x.ended_at==null?at:Number(x.ended_at),deskDeadline(x));
    const s0=Math.max(Number(x.started_at),winStart), s1=Math.min(end,winEnd);
    return {owner:bare(x.owner),ms:overlap(Number(x.started_at),end,winStart,winEnd),from:s0,to:s1};
   }).filter(x=>x.ms>0&&x.to>x.from);
   const totalMs=sliced.reduce((n,x)=>n+x.ms,0);
   const windowMs=Math.round(winEnd-winStart);
   // Used time is the UNION of busy intervals (FIX round 2): two overlapping desks for the same half
   // hour used half the machine-hour once, not twice — summing desk-ms would erase real idle time.
   let unionMs=0;
   {
    const ivs=sliced.map(x=>[x.from,x.to]).sort((a,b)=>a[0]-b[0]);
    let cs=null,ce=null;
    for(const [a,b] of ivs){
     if(cs==null){cs=a;ce=b;}
     else if(a<=ce){ce=Math.max(ce,b);}
     else {unionMs+=ce-cs;cs=a;ce=b;}
    }
    if(cs!=null) unionMs+=ce-cs;
   }
   // Only the used fraction of the slice is allocated; the idle remainder stays unattributed (FIX):
   // spreading the whole slice across whoever ran would charge people for time no desk used.
   const usedCost=unionMs>0?periodCost*BigInt(Math.min(Math.round(unionMs),windowMs))/BigInt(windowMs):0n;
   let allocated=0n;
   sliced.forEach((x,i)=>{
    // Rounding dust goes to the last share so allocations sum to usedCost exactly.
    const share=i===sliced.length-1?usedCost-allocated:usedCost*BigInt(Math.round(x.ms))/BigInt(totalMs);
    allocated+=share;
    const u=ensure(x.owner);
    if(currency==='USD') u.rental_cost_micros+=share;
    else u.by_currency[currency]=String(BigInt(u.by_currency[currency]||'0')+share);
   });
   const rest=periodCost-allocated;
   if(currency==='USD') unattributed+=rest;
   else unattributedByCurrency[currency]=String(BigInt(unattributedByCurrency[currency]||'0')+rest);
  }
  // Rentals that never bound still settled money (reservation charges): no desk ever ran on them, so
  // their whole in-window cost is unattributed — omitting them hid paid idle time entirely (FIX round 2).
  for(const r of await db.many('SELECT * FROM run_compute_rentals WHERE machine IS NULL')){
   const lifeStart=Number(r.created_at),lifeEnd=Number(r.released_at ?? r.deadline);
   if(!Number.isFinite(lifeStart)||!Number.isFinite(lifeEnd)||lifeEnd<=lifeStart) continue;
   const winStart=Math.max(lifeStart,F),winEnd=Math.min(lifeEnd,T);
   if(winEnd<=winStart) continue;
   const currency=String(r.currency||'USD').toUpperCase();
   const settled=BigInt(await db.value('SELECT COALESCE(SUM(amount_micros),0) FROM run_compute_charges WHERE rental=$1',[r.id])||0);
   if(settled===0n) continue;
   const periodCost=settled*BigInt(Math.round(winEnd-winStart))/BigInt(Math.round(lifeEnd-lifeStart));
   if(currency==='USD') unattributed+=periodCost;
   else unattributedByCurrency[currency]=String(BigInt(unattributedByCurrency[currency]||'0')+periodCost);
  }
  const list=[...users.values()].map(u=>({
   owner:u.owner,sessions:u.sessions,desk_seconds:Math.round(u.desk_ms/100)/10,desk_hours:Math.round(u.desk_ms/360)/10000,
   rental_cost_micros:u.rental_cost_micros.toString(),rental_cost_usd:Number(u.rental_cost_micros)/1e6,
   rental_cost_by_currency:u.by_currency,
  })).sort((a,b)=>b.desk_seconds-a.desk_seconds||a.owner.localeCompare(b.owner));
  const deskMs=list.reduce((n,u)=>n+Math.round(u.desk_seconds*1000),0);
  return {from:new Date(F).toISOString(),to:new Date(T).toISOString(),generated_at:new Date(at).toISOString(),users:list,
   totals:{desk_seconds:Math.round(deskMs/100)/10,desk_hours:Math.round(deskMs/360)/10000,unattributed_rental_micros:unattributed.toString(),unattributed_by_currency:unattributedByCurrency}};
 }
 return {decide,inventory,quotes,offers,reserve,provision,release,tick,status,poolConfig,userReport,
  async available(hosts){const blocked=new Set((await live()).filter(r=>['draining','releasing','uncertain'].includes(r.state)).map(r=>r.machine));return hosts.filter(h=>!blocked.has(h.machine_id));},
  async setStrategy(id,strategy){await poolConfig(id);if(!STRATEGIES.includes(strategy))throw Object.assign(new Error('invalid strategy'),{status:422});await db.query('INSERT INTO run_compute_pools (id,strategy) VALUES ($1,$2) ON CONFLICT(id) DO UPDATE SET strategy=EXCLUDED.strategy',[id,strategy]);await journal('strategy.changed',{strategy},{pool:id});},
  async bind(id,machine){const r=await db.maybe("SELECT * FROM run_compute_rentals WHERE id=$1 AND state='starting'",[id]);if(!r)throw new Error('rental not starting');if(!cfg.inventory[machine] || cfg.inventory[machine].pool!==r.pool)throw new Error('machine must be in configured pool inventory');await db.query("UPDATE run_compute_rentals SET machine=$2,state='running' WHERE id=$1",[id,machine]);await journal('machine.bound',{machine},r);},
  attachSessions(fn){finish=fn;},
  attachJobs(fn){finishJobs=fn;},
  start(){if(!timer){timer=setInterval(()=>tick().catch(()=>log.warn('[Run] compute reconcile failed')),cfg.tick_ms || 30000);timer.unref?.();}},
  async stop(){if(timer)clearInterval(timer);timer=null;if(running)await running;},
 };
}
module.exports={createBroker};
