'use strict';
// A rental whose name more than one of the owner's machines carries is not bound to either, and the operator sees why:
// once in the journal (not on every pass), on the rental, and on the compute page. One machine left binds it.
const assert=require('node:assert/strict');
const express=require('express');
const {testDb}=require('./helpers/db');
const {createBroker}=require('../server/compute/broker');
const {computeRouter}=require('../server/compute/routes');
(async()=>{
 const t=await testDb(); let time=Date.UTC(2026,11,23);
 const q={provider:'hetzner',id:'cx',hourly:1,currency:'EUR',ram_mb:4096,gpu_mb:0,tier:'dedicated',region:'eu',setup:0,billing_seconds:3600,expires_at:time+60000};
 const config={baseUrl:'http://run.test',compute:{enabled:true,dry_run:false,owner:'alice',operators:['alice'],pools:{browsers:{kind:'browser',currency:'EUR',providers:['hetzner'],min_warm:0,strategy:'automatic'}},inventory:{},providers:{hetzner:{key:'stub',monthly_cap:'10',currency:'EUR',image:'prepared',costs_bounded:true,extra_hourly:'0'}}}};
 const adapters={hetzner:{quote:async()=>[q],provision:async()=>({id:'remote'}),health:async()=>({deleted:false,state:'running'}),release:async()=>{}}};
 let hosts=[];
 const desks={enabled:true,hosts:async()=>hosts};
 const broker=createBroker({db:t.db,config,desks,adapters,now:()=>time});
 const app=express();
 app.use((req,res,next)=>{req.principal={kind:'user',subject:'alice'};next();});
 app.use('/api/v1',computeRouter({broker,config}));
 const server=app.listen(0);
 const page=async()=>(await fetch(`http://127.0.0.1:${server.address().port}/api/v1/compute`)).text();
 const row=id=>t.db.maybe('SELECT machine,state,last_error FROM run_compute_rentals WHERE id=$1',[id]);
 const events=async id=>(await t.db.many("SELECT event,detail FROM run_compute_journal WHERE rental=$1 AND event LIKE 'machine.%' ORDER BY id",[id])).map(j=>({event:j.event,detail:typeof j.detail==='string'?JSON.parse(j.detail):j.detail}));
 try {
  const {rental}=await broker.provision('browsers',q);
  assert.ok(rental,'a rental was made');
  assert.equal((await row(rental)).state,'starting');
  const host=id=>({machine_id:id,name:rental,trust:'user-owned',online:true,free:4,max_browser_desks:4});
  hosts=[host('dev_b'),host('dev_a')];

  await broker.tick();
  assert.equal((await row(rental)).machine,null,'neither twin is bound');
  assert.equal((await row(rental)).state,'starting');
  assert.deepEqual(await events(rental),[{event:'machine.bind_ambiguous',detail:{machines:['dev_a','dev_b'],hosts:2,source:'authenticated owner host label'}}]);
  const s=await broker.status();
  assert.deepEqual(s.ambiguous,[{rental,pool:'browsers',reason:'not bound: 2 machines carry its name (dev_a, dev_b)'}]);
  const html=await page();
  assert.match(html,new RegExp(`<p role="alert">Rental ${rental} is not bound: 2 machines carry its name \\(dev_a, dev_b\\)\\. Rename or remove all but one in OpenVibe\\.Link\\.`));

  // The next passes, two at once too, add nothing to the journal while the same machines carry the name.
  await Promise.all([broker.tick(),broker.tick()]);time+=30000;await broker.tick();
  assert.equal((await events(rental)).length,1,'said once, not every pass');

  // A third twin is a new fact, said once more.
  hosts=[...hosts,host('dev_c')];
  await broker.tick();await broker.tick();
  const said=await events(rental);
  assert.equal(said.length,2);assert.deepEqual(said[1].detail.machines,['dev_a','dev_b','dev_c']);

  // An unreadable host list says nothing new and binds nothing.
  desks.hosts=async()=>{throw new Error('bot down');};
  await broker.tick();
  assert.equal((await events(rental)).length,2);assert.equal((await row(rental)).machine,null);
  desks.hosts=async()=>hosts;

  // Every twin gone: the rental no longer says it is ambiguous, and the page drops the warning.
  hosts=[];
  await broker.tick();
  assert.equal((await row(rental)).last_error,null);
  assert.deepEqual((await broker.status()).ambiguous,[]);
  assert.doesNotMatch(await page(),/carry its name/);

  // One machine carries it: bound, and nothing ambiguous is left on the rental.
  hosts=[host('dev_b'),host('dev_a')];await broker.tick();
  hosts=[host('dev_a')];
  await broker.tick();
  const bound=await row(rental);
  assert.equal(bound.machine,'dev_a');assert.equal(bound.state,'running');assert.equal(bound.last_error,null);
  assert.equal((await events(rental)).at(-1).event,'machine.bound');
  assert.deepEqual((await broker.status()).ambiguous,[]);

  // The journal entry fails after the note was written (a lost connection): the note goes with it, so the next pass
  // says it again instead of never.
  const twins=id=>[{...host('dev_p'),name:id},{...host('dev_q'),name:id}];
  {
   let fail=true;
   const failing=h=>Object.assign(Object.create(h),{query:(sql,params)=>{if(fail && /INSERT INTO run_compute_journal/.test(sql) && params[1]==='machine.bind_ambiguous'){fail=false;return Promise.reject(new Error('connection lost'));}return h.query(sql,params);}});
   const db=Object.assign(failing(t.db),{tx:fn=>t.db.tx(x=>fn(failing(x)))});
   const flaky=createBroker({db,config,desks,adapters,now:()=>time});
   const {rental:lost}=await flaky.provision('browsers',q);
   hosts=twins(lost);
   await assert.rejects(flaky.tick(),/connection lost/);
   await flaky.tick();
   assert.deepEqual((await events(lost)).map(e=>e.event),['machine.bind_ambiguous'],'said on the next pass');
   assert.match((await row(lost)).last_error,/^not bound: 2 machines/);
  }

  // The operator binds a refused rental by machine id: it no longer says it is not bound.
  config.compute.inventory.dev_x={pool:'browsers'};
  const {rental:manual}=await broker.provision('browsers',q);
  hosts=twins(manual);await broker.tick();
  await broker.bind(manual,'dev_x');
  assert.deepEqual(await row(manual),{machine:'dev_x',state:'running',last_error:null});

  // The release before this one, running beside it, binds the one machine left without clearing the note (main's
  // statement, verbatim): the next pass clears it.
  const {rental:older}=await broker.provision('browsers',q);
  hosts=twins(older);await broker.tick();
  await t.db.maybe("UPDATE run_compute_rentals SET machine=$2,state='running' WHERE id=$1 AND machine IS NULL AND state='starting' RETURNING id",[older,'dev_p']);
  hosts=[];await broker.tick();
  assert.deepEqual(await row(older),{machine:'dev_p',state:'running',last_error:null});
  console.log('a rental name two machines carry is refused, journaled once, shown on the compute page, bound when one is left: passed');
 } finally {server.close();await t.close();}
})().catch(e=>{console.error(e);process.exit(1);});
