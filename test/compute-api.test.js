'use strict';
const assert=require('node:assert/strict');
const {boot}=require('./helpers/app');
const {ids}=require('openvibe-contracts');
(async()=>{
 const owner=ids.newId('user'), stranger=ids.newId('user');
 const machine=ids.newId('device');
 const desks={enabled:true,note:'stub',hosts:async()=>[{machine_id:machine,trust:'user-owned',online:true,free:2,max_browser_desks:2}],lease:async()=>({ok:true}),get:async()=>({ok:true})};
 const t=await boot({appOpts:{desks},env:{RUN_COMPUTE_OPERATORS:owner,RUN_COMPUTE_POOLS:JSON.stringify({browser:{strategy:'own',currency:'USD'}}),RUN_COMPUTE_INVENTORY:JSON.stringify({[machine]:{pool:'browser',ram_mb:4096,region:'us'}})}});
 try {
  const as=u=>({token:t.network.signUser({subject:u})});
  assert.equal((await t.call('GET','/api/v1/compute?format=json',as(stranger))).status,403);
  assert.equal((await t.call('GET','/api/v1/compute?format=json',as(owner))).status,200);
  const form=await t.call('GET','/api/v1/compute',as(owner));assert.equal(form.status,200);assert.match(form.text,/Compute pools/);
  // FIX round 2: non-USD report costs are visible in the operator HTML, not hidden behind the USD column.
  const now=Date.now();
  await t.db.query("INSERT INTO run_sessions (id,owner,kind,state,width,height,ttl_s,idle_s,request_digest,machine,started_at,created_at,updated_at) VALUES ('ses_eurapi',$1,'browser','ended',1024,700,900,300,'d','bot-eur',$2,$2,$2)",[`user:${owner}`,now-1800000]);
  await t.db.query(`INSERT INTO run_compute_rentals (id,pool,provider,remote_id,machine,state,month,currency,hourly_micros,reserved_micros,spent_micros,quote,created_at,deadline,released_at) VALUES ('rent_eurapi','browser','e2b','rem','bot-eur','released','2026-12','EUR',1000000,0,900000,'{}',$1,$2,$2)`,[now-3600000,now]);
  await t.db.query("INSERT INTO run_compute_charges (rental,month,amount_micros) VALUES ('rent_eurapi','2026-12',900000)");
  const form2=await t.call('GET','/api/v1/compute',as(owner));assert.equal(form2.status,200);
  assert.match(form2.text,/other currencies/, 'report section names other currencies');
  assert.match(form2.text,/EUR 0\.\d{4}/, 'the EUR amount is rendered in the report: ' + (form2.text.match(/other currencies[\s\S]{0,300}/)||['<none>'])[0]);
  const json2=await t.call('GET','/api/v1/compute?format=json',as(owner));assert.equal(json2.status,200);assert.ok(json2.json.pools, 'legacy JSON still answers from status');
  const reportUrl='/api/v1/compute/users/report';
  const dateLimit=8640000000000000;
  for(const [from,to] of [[dateLimit+1,dateLimit+2],[-dateLimit-2,-dateLimit-1],[now-0.5,now]]){
   const invalid=await t.call('GET',`${reportUrl}?from=${from}&to=${to}`,as(owner));
   assert.equal(invalid.status,422,invalid.text);
   assert.equal(invalid.json.code,'run.compute.report_range');
  }
  const malformed=['from=&to=1','from=%20%20&to=1','from=-1&to=','from=-1&to=%20%20','to=1','from=-1','from=0&from=0&to=1'];
  const bad=await Promise.all(malformed.map(query=>t.call('GET',`${reportUrl}?${query}`,as(owner))));
  assert.deepEqual(bad.map(r=>[r.status,r.json.code]),malformed.map(()=>[422,'run.compute.report_range']));
  // Fractions that Number() would round to a whole value (near zero, near 1, at both date limits) are not
  // integers: each is a 422, never a rounded bound. So are other non-decimal spellings of a whole number.
  const tiny='0.'+'0'.repeat(400)+'1';
  const fractional=[`from=${tiny}&to=1`,`from=-${tiny}&to=1`,'from=1e-400&to=1','from=0&to=0.99999999999999999',
   `from=${dateLimit-1}&to=${dateLimit}.4`,`from=${dateLimit-1}&to=${dateLimit-1}.9`,
   `from=-${dateLimit}.4&to=${-dateLimit+1}`,`from=-${dateLimit-1}.9&to=${-dateLimit+1}`,
   'from=0&to=1.0','from=0&to=1e3','from=0&to=0x10','from=%2B0&to=1'];
  const rounded=await Promise.all(fractional.map(query=>t.call('GET',`${reportUrl}?${query}`,as(owner))));
  assert.deepEqual(rounded.map((r,i)=>[fractional[i].slice(0,40),r.status,r.json.code]),fractional.map(q=>[q.slice(0,40),422,'run.compute.report_range']));
  const epoch=await t.call('GET',`${reportUrl}?from=%200%20&to=1`,as(owner));
  assert.equal(epoch.status,200,epoch.text);
  assert.equal(epoch.json.from,'1970-01-01T00:00:00.000Z');
  const low=await t.call('GET',`${reportUrl}?from=${-dateLimit}&to=${-dateLimit+1}`,as(owner));
  assert.equal(low.status,200,low.text);
  assert.equal(low.json.from,new Date(-dateLimit).toISOString());
  const bounded=await t.call('GET',`${reportUrl}?from=${dateLimit-1}&to=${dateLimit}`,as(owner));
  assert.equal(bounded.status,200,bounded.text);
  assert.equal(bounded.json.to,new Date(dateLimit).toISOString());
  // FIX round 2: snapshot restore keeps the captured placement strategy under this boot's real pool.
  const sesId='ses_01J8Z4M2Q0R7T9YV3K6N8P1W2B7';
  await t.db.query(`INSERT INTO run_sessions (id,owner,kind,state,width,height,ttl_s,idle_s,request_digest,compute_pool,compute_strategy,created_at,updated_at) VALUES ($1,$2,'browser','ended',1024,700,900,300,'d','browser','cheapest',1,1)`,[sesId,`user:${owner}`]);
  const snapRow=await t.app.locals.sessions.get(sesId);
  const snap=await t.app.locals.sessions.takeSnapshot(snapRow);
  const restored=await t.app.locals.sessions.restoreSnapshot(snapRow,snap.id);
  assert.equal(restored.row.compute_strategy,'cheapest','strategy survives snapshot + restore, not the pool default');
  const start=await t.call('POST','/api/v1/sessions?pool=browser&strategy=own',{...as(owner),body:{kind:'browser'}});
  assert.equal(start.status,201,start.text);await t.app.locals.sessions.tick();
  const s=await t.call('GET',`/api/v1/sessions/${start.json.id}?explain=1`,as(owner));
  assert.equal(s.json.compute.selected,machine);assert.equal(s.json.compute.strategy,'own');assert.equal(s.json.compute.hourly,0);
  assert.equal((await t.call('GET',`/api/v1/sessions/${start.json.id}?explain=1`,as(stranger))).status,404);
  assert.equal((await t.call('POST','/api/v1/compute/pools/browser/strategy',{...as(owner),body:{strategy:'cheapest'},headers:{origin:'https://evil.example'}})).status,403);
  console.log('operator auth, CSRF, session strategy and owner-only cost explanation: passed');
 } finally {await t.close();}
})().catch(e=>{console.error(e);process.exit(1);});
