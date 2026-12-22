'use strict';
const assert=require('node:assert/strict');
const {testDb}=require('./helpers/db');
const {createBroker}=require('../server/compute/broker');
const {loadCompute}=require('../server/compute/config');
(async()=>{
 const t=await testDb(); let time=Date.UTC(2026,10,8); let created=0,removed=0,deleted=false,uncertain=false;
 const q={provider:'hetzner',id:'cx',hourly:1,currency:'EUR',ram_mb:4096,gpu_mb:0,tier:'dedicated',region:'eu',setup:0,billing_seconds:3600,expires_at:time+60000};
 const config={compute:{enabled:true,dry_run:false,owner:'alice',pools:{browsers:{kind:'browser',currency:'EUR',providers:['hetzner'],min_warm:1,strategy:'automatic'}},inventory:{m:{pool:'browsers',tier:'dedicated',ram_mb:4096,hourly:1,currency:'EUR'}},providers:{hetzner:{key:'stub',monthly_cap:'2',currency:'EUR',image:'prepared',costs_bounded:true,extra_hourly:'0'}}}};
 const adapters={hetzner:{quote:async()=>[q],provision:async()=>{created++;if(uncertain)throw new Error('timeout');return {id:'remote'};},health:async()=>({deleted,state:'running'}),release:async()=>{removed++;}}};
 const desks={enabled:true,hosts:async()=>[{machine_id:'m',trust:'first-party',online:true,free:4,max_browser_desks:4}]};
 let broker=createBroker({db:t.db,config,desks,adapters,now:()=>time});
 try {
  assert.equal(loadCompute({}).dry_run,true);assert.equal(loadCompute({}).providers.hetzner.monthly_cap,'0');
  config.compute.providers.hetzner.monthly_cap='0';
  assert.match((await broker.provision('browsers',q)).reason,/quote only/);assert.equal(created,0);
  config.compute.providers.hetzner.monthly_cap='2';
  config.compute.dry_run=true;assert.equal((await broker.provision('browsers',q)).dry_run,true);assert.equal(created,0);
  config.compute.dry_run=false;
  const results=await Promise.all([broker.provision('browsers',q),broker.provision('browsers',q)]);
  assert.equal(created,1);assert.equal(results.filter(r=>r.rental).length,1);assert.ok(results.some(r=>/cap/.test(r.reason)));
  const id=results.find(r=>r.rental).rental;
  await broker.bind(id,'m');
  const choice=await broker.decide({compute_pool:'browsers',owner:'user:alice',kind:'browser'},await desks.hosts());
  assert.equal(choice.selected,'m');assert.equal(choice.hourly,1);
  broker=createBroker({db:t.db,config,desks,adapters,now:()=>time});
  assert.match((await broker.provision('browsers',q)).reason,/cap/,'restart retains reservation');
  time+=3600000;await broker.tick();assert.equal(removed,1);
  let state=await broker.status();assert.equal(state.rentals[0].state,'releasing');assert.equal(state.budgets[0].committed_micros,'2000000');
  q.expires_at=time+60000;
  assert.match((await broker.provision('browsers',q)).reason,/unresolved/,'unconfirmed release blocks new provider spending');
  deleted=true;await broker.tick();state=await broker.status();assert.equal(state.rentals[0].state,'released');assert.equal(state.rentals[0].spent_micros,'1000000');
  assert.ok(state.journal.some(j=>j.event==='release.confirmed'));
  config.compute.providers.hetzner.monthly_cap='10';
  time=Date.UTC(2026,10,30,23,30);q.expires_at=time+60000;
  deleted=false;
  const cross=await broker.provision('browsers',q);
  desks.hosts=async()=>[{machine_id:'auto',name:cross.rental,trust:'community',online:true,free:4,max_browser_desks:4}];
  await broker.tick();assert.equal((await t.db.maybe('SELECT machine FROM run_compute_rentals WHERE id=$1',[cross.rental])).machine,null,'a community name cannot claim a rental');
  desks.hosts=async()=>[{machine_id:'auto',name:cross.rental,trust:'user-owned',online:true,free:4,max_browser_desks:4}];
  await broker.tick();assert.equal((await t.db.maybe('SELECT machine FROM run_compute_rentals WHERE id=$1',[cross.rental])).machine,'auto');
  const bound=await broker.decide({compute_pool:'browsers',owner:'user:alice',kind:'browser'},await desks.hosts());
  assert.equal(bound.hourly,1);assert.equal(bound.tier,'dedicated','rental retains provider tier and cost');
  const ownOnly=await broker.decide({compute_pool:'browsers',compute_strategy:'own',owner:'user:alice',kind:'browser'},await desks.hosts());
  assert.equal(ownOnly.selected,null,'rental is not an own-machine placement');
  time+=3600000;
  deleted=true;
  await broker.release(await t.db.maybe('SELECT * FROM run_compute_rentals WHERE id=$1',[cross.rental]));
  const charges=await t.db.many('SELECT * FROM run_compute_charges WHERE rental=$1 ORDER BY month',[cross.rental]);
  assert.deepEqual(charges.map(c=>[c.month,String(c.amount_micros)]),[['2026-11','500000'],['2026-12','500000']]);
  assert.equal((await broker.status()).budgets[0].spent_micros,'500000');
  q.expires_at=time+60000;deleted=false;
  config.compute.pools.browsers.min_warm=0;desks.hosts=async()=>[];
  const lowered=await broker.provision('browsers',q);
  config.compute.providers.hetzner.monthly_cap='2.25';
  await broker.tick();
  assert.equal((await t.db.maybe('SELECT state FROM run_compute_rentals WHERE id=$1',[lowered.rental])).state,'releasing','lowered cap includes already settled spend, not only live reservations');
  deleted=true;await broker.tick();config.compute.providers.hetzner.monthly_cap='10';
  q.expires_at=time+60000;uncertain=true;
  assert.match((await broker.provision('browsers',q)).reason,/unknown/);
  assert.match((await broker.provision('browsers',q)).reason,/unresolved/);
  time=Date.UTC(2027,0,1);q.expires_at=time+60000;
  assert.match((await broker.provision('browsers',q)).reason,/unresolved/,'month rollover cannot forget an unknown purchase');
  const privateChoice=await broker.decide({compute_pool:'browsers',compute_strategy:'private',owner:'user:alice',kind:'browser'},[{machine_id:'community',trust:'community',online:true,free:10}]);
  assert.equal(privateChoice.selected,null);
  // Public offers: the configured template id stays operator-only even when an adapter's reason names it, and
  // both price timestamps (source checked_at, quote quoted_at) survive the public projection.
  let mode='refuse';
  const qE={provider:'e2b',id:'p1',hourly:.1656,currency:'USD',ram_mb:4096,cpu:2,gpu_mb:0,tier:'partner',region:'provider-default',setup:0,billing_seconds:1,expires_at:time+3600000,checked_at:'2026-12-12T00:00:00Z',quoted_at:'2026-12-20T00:00:00.000Z',source:'https://e2b.dev/pricing',provisionable:false,reason:'e2b template dimensions unavailable for tpl-secret-123 (deleted or malformed template), priced shape is 2 CPU / 4096 MB'};
  const adapters2={e2b:{quote:async()=>[qE],provision:async()=>{if(mode==='refuse'){const e=new Error('e2b template dimensions unavailable for tpl-secret-123 (deleted or malformed template)');e.code='template_refusal';throw e;}if(mode==='ambiguous')throw new Error('provider timeout');return{id:'remote'};},health:async()=>({deleted:false,state:'running'}),release:async()=>{}}};
  const config2={compute:{enabled:true,dry_run:false,owner:'alice',pools:{vps2:{kind:'linux',currency:'USD',providers:['e2b'],min_warm:0,strategy:'automatic'}},inventory:{},providers:{e2b:{key:'stub',monthly_cap:'10',currency:'USD',image:'tpl-secret-123',costs_bounded:true,extra_hourly:'0'}}}};
  const broker2=createBroker({db:t.db,config:config2,desks,adapters:adapters2,now:()=>time});
  const pub=await broker2.offers({kind:'linux'});
  const pubRoute=pub.routes.find(r=>r.provider==='e2b');
  assert.ok(pubRoute,'the e2b route is offered');
  assert.equal(pubRoute.checked_at,'2026-12-12T00:00:00Z','source check time reaches the public offer');
  assert.equal(pubRoute.quoted_at,'2026-12-20T00:00:00.000Z','quote time reaches the public offer');
  assert.ok(!JSON.stringify(pubRoute).includes('tpl-secret-123'),'the configured template id never leaves in a public offer');
  assert.ok(!JSON.stringify(pub.cheapest_quote).includes('tpl-secret-123'),'nor in the cheapest quote');
  // A pre-send template refusal releases the budget hold; an ambiguous send keeps it (and blocks the next rental).
  const qRent={...qE,provisionable:true};
  const refused=await broker2.provision('vps2',qRent);
  assert.match(refused.reason,/dimensions unavailable/);
  assert.ok(!/unknown/.test(refused.reason),'a template refusal is not an unknown outcome');
  assert.ok((await t.db.maybe("SELECT count(*)::int AS n FROM run_compute_rentals WHERE provider='e2b' AND state='released'")).n>=1,'the pre-send refusal releases its hold');
  mode='ok';
  assert.ok((await broker2.provision('vps2',qRent)).rental,'the released hold does not strand the cap: the next rental proceeds');
  mode='ambiguous';
  assert.match((await broker2.provision('vps2',qRent)).reason,/unknown/);
  assert.ok((await t.db.maybe("SELECT count(*)::int AS n FROM run_compute_rentals WHERE provider='e2b' AND state='uncertain'")).n>=1,'an ambiguous send keeps its hold');
  assert.match((await broker2.provision('vps2',qRent)).reason,/unresolved/,'the uncertain hold still blocks new rentals');
  // Through the real E2B adapter: every no-send outcome (template changed, deleted, malformed; lookup answered with a
  // body that is not JSON, HTTP 503, or a timeout) releases its hold, and the next rental proceeds once the provider
  // recovers; a purchase request that fails (HTTP 503 or a timeout) may have bought, so its hold is kept.
  await t.db.query("UPDATE run_compute_rentals SET state='released' WHERE provider='e2b' AND state='uncertain'"); // the operator settled the earlier unknown
  const {createSandboxProviders}=require('../server/compute/sandbox-providers');
  let tpl='ok',post='ok',posts=0;
  const timeoutError=()=>Object.assign(new Error('The operation was aborted due to timeout'),{name:'TimeoutError'});
  const e2bFetch=async(url,opts)=>{
   if(url.includes('/templates/')) {
    if(tpl==='timeout')throw timeoutError();
    if(tpl==='503')return {ok:false,status:503,json:async()=>({})};
    if(tpl==='deleted')return {ok:false,status:404,json:async()=>({})};
    return {ok:true,status:200,json:async()=>{
     if(tpl==='badjson')throw new SyntaxError('Unexpected token < in JSON');
     return tpl==='changed'?{cpuCount:2,memoryMB:2048}:tpl==='malformed'?{cpuCount:'two'}:{cpuCount:2,memoryMB:4096};
    }};
   }
   if(opts.method==='POST') {posts++;
    if(post==='timeout')throw timeoutError();
    if(post==='503')return {ok:false,status:503,json:async()=>({})};
    return {ok:true,status:201,json:async()=>({sandboxID:'sbx-'+posts})};
   }
   return {ok:true,status:200,json:async()=>({})};
  };
  const config3={compute:{...config2.compute,providers:{e2b:{...config2.compute.providers.e2b,price_id:'p1',region:'provider-default'}}}};
  const e2bReal=()=>({e2b:createSandboxProviders({config:config3.compute,fetchImpl:e2bFetch,now:()=>time,prices:async()=>[{...qE,provisionable:undefined,reason:undefined,quoted_at:undefined}]}).e2b});
  const desks3={...desks,rentalPairing:async()=>({network_url:'https://openvibe.network',pairing_id:'pair',code:'join'})};
  const broker3=createBroker({db:t.db,config:config3,desks:desks3,adapters:e2bReal(),now:()=>time});
  const states=async()=>Object.fromEntries((await t.db.many("SELECT state,count(*)::int AS n FROM run_compute_rentals WHERE provider='e2b' GROUP BY state")).map(r=>[r.state,r.n]));
  for(const mode of ['changed','deleted','malformed','badjson','503','timeout']) {
   tpl=mode; const before=await states(), sent=posts;
   const out=await broker3.provision('vps2',qRent);
   assert.ok(!out.rental && !/unknown/.test(out.reason),mode+': refused, not an unknown outcome');
   assert.equal(posts,sent,mode+': no purchase request was sent');
   const after=await states();
   assert.equal(after.released,(before.released || 0)+1,mode+': the no-send hold is released');
   assert.equal(after.uncertain || 0,0,mode+': nothing is left uncertain');
   tpl='ok';
   assert.ok((await broker3.provision('vps2',qRent)).rental,mode+': after recovery the next rental proceeds, the budget not held');
  }
  for(const mode of ['503','timeout']) {
   post=mode; const sent=posts;
   assert.match((await broker3.provision('vps2',qRent)).reason,/unknown/,mode+': a failed purchase request is ambiguous');
   assert.equal(posts,sent+1,mode+': the purchase request was sent');
   assert.equal((await states()).uncertain,1,mode+': its hold is kept');
   post='ok';
   assert.match((await broker3.provision('vps2',qRent)).reason,/unresolved/,mode+': the kept hold blocks new rentals');
   await t.db.query("UPDATE run_compute_rentals SET state='released' WHERE provider='e2b' AND state='uncertain'");
  }
  // The public offers keep the dated quote when the lookup fails, marked unavailable, without the template id.
  for(const mode of ['badjson','503','timeout']) {
   tpl=mode;
   const view=await createBroker({db:t.db,config:config3,desks:desks3,adapters:e2bReal(),now:()=>time}).offers({kind:'linux'});
   const route=view.routes.find(r=>r.provider==='e2b');
   assert.ok(route,mode+': the e2b quote stays in the public offers');
   assert.equal(route.available,false);
   assert.match(route.reason,/template dimensions unavailable \(template lookup failed\)/);
   assert.equal(route.checked_at,'2026-12-12T00:00:00Z');
   assert.equal(route.quoted_at,new Date(time).toISOString());
   assert.ok(!JSON.stringify(view).includes('tpl-secret-123'),mode+': the template id never leaves publicly');
   assert.ok(!view.errors.some(e=>e.provider==='e2b'),mode+': not reported as a missing price list');
  }
  tpl='ok';
  console.log('compute cap, concurrent reservation, dry run, restart, release confirmation, unknown outcome and rollover: passed');
 } finally {await t.close();}
})().catch(e=>{console.error(e);process.exit(1);});
