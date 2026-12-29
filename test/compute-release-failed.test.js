'use strict';
// Plan new 282: a rental the provider never confirms deleted is asked again a bounded number of times, then marked
// release_failed; it stays held, blocked and shown to the operator, and is settled only once a probe sees it deleted.
const assert=require('node:assert/strict');
const http=require('node:http');
const express=require('express');
const {testDb}=require('./helpers/db');
const {createBroker,RELEASE_TRIES}=require('../server/compute/broker');
const {createPlacement}=require('../server/dispatch/placement');
const {computeRouter}=require('../server/compute/routes');
(async()=>{
 const t=await testDb();let time=Date.UTC(2026,11,23,12);
 let deletes=0,probes=0,deleted=false,probeFails=false;
 const q={provider:'hetzner',id:'cx',hourly:1,currency:'EUR',ram_mb:4096,gpu_mb:0,tier:'dedicated',region:'eu',setup:0,billing_seconds:3600,expires_at:time+60000};
 const config={compute:{enabled:true,dry_run:false,owner:'alice',operators:['user:op'],pools:{browsers:{kind:'browser',currency:'EUR',providers:['hetzner'],min_warm:0,strategy:'automatic'}},inventory:{},providers:{hetzner:{key:'stub',monthly_cap:'20',currency:'EUR',image:'prepared',costs_bounded:true,extra_hourly:'0'}}}};
 const adapters={hetzner:{quote:async()=>[q],provision:async()=>({id:'remote-1'}),
  health:async()=>{probes++;if(probeFails)throw new Error('provider down');return {deleted,state:deleted?'deleted':'running'};},
  release:async()=>{deletes++;}}};
 const machine='dev_01JDK6F1T9W2X3Y4Z5A6B7C8D9';
 const desks={enabled:true,hosts:async()=>[{machine_id:machine,trust:'user-owned',name:'x',online:true,free:4,max_browser_desks:4}]};
 const broker=createBroker({db:t.db,config,desks,adapters,now:()=>time,log:{warn(){}}});
 const row=id=>t.db.maybe('SELECT * FROM run_compute_rentals WHERE id=$1',[id]);
 const journal=async ev=>(await t.db.many('SELECT * FROM run_compute_journal WHERE event=$1',[ev]));
 let server;
 try {
  const made=await broker.provision('browsers',q);assert.ok(made.rental,JSON.stringify(made));
  const id=made.rental;
  await t.db.query("UPDATE run_compute_rentals SET machine=$2,state='running' WHERE id=$1",[id,machine]);
  // The deadline passes: each pass asks for the deletion once; the provider accepts it but never shows it deleted.
  time+=3600000;
  for(let i=1;i<RELEASE_TRIES;i++){await broker.tick();assert.equal((await row(id)).state,'releasing',`still releasing after ${i} tries`);}
  assert.equal(deletes,RELEASE_TRIES-1);
  await broker.tick();
  let r=await row(id);
  assert.equal(r.state,'release_failed','the last unconfirmed try marks the rental failed');
  assert.equal(deletes,RELEASE_TRIES,'exactly the capped number of deletions was asked for');
  assert.equal(r.release_attempts,RELEASE_TRIES);
  assert.match(r.last_error,new RegExp(`after ${RELEASE_TRIES} tries`));
  assert.equal((await journal('release.failed')).length,1);
  // From now on: probed, never asked again, whoever calls release() (the tick, or the autoscaler's release action).
  probes=0;
  for(let i=0;i<5;i++) await broker.tick();
  await Promise.all([broker.release(r),broker.release(r)]);
  assert.equal(deletes,RELEASE_TRIES,'a failed rental gets no more DELETE calls');
  assert.ok(probes>=7,'a failed rental is still probed');
  assert.equal((await row(id)).state,'release_failed','a probe that does not say deleted keeps it failed');
  probeFails=true;await broker.tick();probeFails=false;
  assert.equal((await row(id)).state,'release_failed','a probe that fails is not read as deleted');
  assert.equal((await journal('release.failed')).length,1,'failed is journalled once');
  // It stays held, blocks its provider and its machine, and stays in the operator's status past 200 newer rentals.
  q.expires_at=time+60000;
  assert.match((await broker.provision('browsers',q)).reason,/unresolved/,'a failed deletion blocks new rentals from that provider');
  assert.deepEqual(await broker.available([{machine_id:machine}]),[],'its machine is not offered to sessions');
  assert.equal((await broker.inventory(await desks.hosts(),'alice'))[0].draining,true,'inventory counts it as draining');
  const placement=createPlacement({config:{network:{url:'http://network.invalid',internalUrl:'http://network.invalid'},dispatch:{offersTtlMs:60000,timeoutMs:1000},oauth:{}},db:t.db,fetchImpl:async()=>{throw new Error('no network in this test');},log:{warn(){},info(){}}});
  assert.equal((await placement.pinStatus(machine,'browser')).detail,'the machine is draining','a job pinned to its machine is refused');
  for(let i=0;i<201;i++) await t.db.query("INSERT INTO run_compute_rentals (id,pool,provider,state,month,currency,hourly_micros,reserved_micros,quote,created_at,deadline) VALUES ($1,'browsers','ovh','released','2026-12','EUR',0,0,'{}',$2,$2)",['old-'+i,time+i+1]);
  let s=await broker.status();
  assert.ok(s.rentals.some(x=>x.id===id),'a failed rental never drops out of the status');
  assert.equal(s.budgets.find(b=>b.provider==='hetzner').committed_micros,String(r.reserved_micros),'its reservation stays committed');
  assert.deepEqual(s.failed_releases.map(f=>[f.id,f.attempts]),[[id,RELEASE_TRIES]]);
  // The operator page says so.
  const app=express();
  app.use((req,res,next)=>{req.principal={kind:'user',subject:'user:op'};next();});
  app.use('/api/v1',computeRouter({broker,config:{...config,baseUrl:'http://127.0.0.1'}}));
  server=http.createServer(app);await new Promise(ok=>server.listen(0,'127.0.0.1',ok));
  const page=await (await fetch(`http://127.0.0.1:${server.address().port}/api/v1/compute`,{headers:{connection:'close'}})).text();
  server.closeAllConnections();server.close();server=null;
  assert.match(page,new RegExp(`role="alert">hetzner did not confirm it deleted rental ${id} after ${RELEASE_TRIES} tries`));
  // The provider finally shows it deleted: two probes at once settle it once, charged to the confirmation.
  deleted=true;
  await Promise.all([broker.release(await row(id)),broker.tick()]);
  r=await row(id);
  assert.equal(r.state,'released');
  assert.equal(deletes,RELEASE_TRIES,'settling a failed rental asks for no deletion');
  assert.equal((await t.db.many('SELECT * FROM run_compute_charges WHERE rental=$1',[id])).length,1);
  const confirmed=await journal('release.confirmed');
  assert.equal(confirmed.length,1,'confirmed once');
  assert.equal((typeof confirmed[0].detail==='string'?JSON.parse(confirmed[0].detail):confirmed[0].detail).after_failed_release,true);
  s=await broker.status();assert.deepEqual(s.failed_releases,[]);
  // A rental left releasing by the release before this change (release_attempts 0) gets the full number of tries.
  await t.db.query("INSERT INTO run_compute_rentals (id,pool,provider,remote_id,state,month,currency,hourly_micros,reserved_micros,quote,created_at,deadline) VALUES ('ov-before','browsers','hetzner','remote-2','releasing','2026-12','EUR',1000000,2000000,$1,$2,$2)",[JSON.stringify(q),time-3600000]);
  deleted=false;deletes=0;
  await broker.tick();
  assert.equal((await row('ov-before')).state,'releasing');assert.equal((await row('ov-before')).release_attempts,1);
  // A released rental is never put back to releasing by a late call.
  deleted=true;await broker.tick();assert.equal((await row('ov-before')).state,'released');
  const before=deletes;await broker.release(await row('ov-before'));
  assert.equal((await row('ov-before')).state,'released');assert.equal(deletes,before,'a late release() of a settled rental sends nothing');
  console.log('capped release tries, release_failed held and shown until a probe confirms deletion: passed');
 } finally {if(server){server.closeAllConnections();server.close();}await t.close?.();}
})().catch(e=>{console.error(e);process.exit(1);});
