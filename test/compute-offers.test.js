'use strict';
// Hourly compute, offered (12-05, the owner: TierHive in rotation with shared nodes and our own servers, "the
// automatic most cost effective routes for your agent, bot, browser, vps"): GET /api/v1/compute/offers is public and
// ranks our own and shared nodes first (free to us), then each pool's providers' live quotes, cheapest first; each
// route says whether it can run now and why not; no machine id or owner leaves; providers are asked at most every
// five minutes.
const assert=require('node:assert/strict');
const {boot}=require('./helpers/app');
const {ids}=require('openvibe-contracts');
(async()=>{
 const owner=ids.newId('user');
 const ours=ids.newId('device'), person=ids.newId('device');
 const desks={enabled:true,note:'stub',hosts:async()=>[
  {machine_id:ours,trust:'first-party',online:true,free:3,max_browser_desks:4,free_ram_mb:6000},
  {machine_id:person,trust:'user-owned',online:true,free:2,max_browser_desks:2}],lease:async()=>({ok:true}),get:async()=>({ok:true})};
 let asked=0;
 const q=(provider,id,region,hourly,ram_mb,extra={})=>({provider,id,region,hourly,currency:'USD',ram_mb,gpu_mb:0,billing_seconds:3600,tier:'partner',...extra});
 const computeAdapters={
  tierhive:{quote:async()=>{asked++;return [q('tierhive','1:2048','London, UK',0.002344,2048,{disk_gb:25,network:'nat-ipv4',provisionable:false,reason:'TierHive\'s public API is not open yet'}),q('tierhive','1:128','London, UK',0.000136,128)];}},
  hetzner:{quote:async()=>[q('hetzner','cx22','fsn1',0.006,4096,{currency:'EUR',tier:'dedicated'})]},
  vast:{quote:async()=>{throw new Error('vast: key required');}},
 };
 const fabric=[
  {offer_id:'desk:a',kind:'node',node_id:'dev_a',provider:'self',region:'home',trust:'community',capabilities:['worker:browser'],health:{status:'up'},pricing:{model:'per-second',marginal_usd_per_unit:0,unit:'desk-second'}},
  {offer_id:'node:th',kind:'node',node_id:'dev_th',provider:'tierhive',region:'London, UK',trust:'partner',capabilities:['worker:linux','worker:code'],health:{status:'up'},pricing:{model:'per-second',marginal_usd_per_unit:0.002344/3600,unit:'second'}},
  {offer_id:'node:mine',kind:'node',node_id:'dev_mine',provider:'self',region:'home',trust:'user-owned',capabilities:['worker:linux'],health:{status:'up'},pricing:{marginal_usd_per_unit:0,unit:'second'}},
  {offer_id:'node:down',kind:'node',node_id:'dev_down',provider:'self',region:'eu',trust:'first-party',capabilities:['worker:linux'],health:{status:'down'},pricing:{marginal_usd_per_unit:0,unit:'second'}}];
 const t=await boot({appOpts:{desks,computeAdapters,nodeOffers:async()=>fabric},env:{RUN_COMPUTE_OWNER:owner,RUN_COMPUTE_OPERATORS:owner,
  RUN_COMPUTE_POOLS:JSON.stringify({vps:{kind:'linux',strategy:'automatic',currency:'USD',providers:['tierhive','hetzner','vast']}}),
  RUN_COMPUTE_INVENTORY:JSON.stringify({[ours]:{pool:'vps',ram_mb:8192,region:'us-west',hourly:0}})}});
 try {
  const r=await t.call('GET','/api/v1/compute/offers?kind=linux&ram_mb=1024');
  assert.equal(r.status,200,r.text);
  assert.equal(r.headers.get('access-control-allow-origin'),'*');
  const o=r.json;
  assert.equal(o.routes[0].route,'node','our own node first');
  assert.equal(o.routes[0].hourly,0);
  assert.equal(o.selected.route,'node','it can run now, so it is the pick');
  assert.ok(!JSON.stringify(o).includes(ours) && !JSON.stringify(o).includes(person),'no machine id leaves');
  assert.ok(!o.routes.some(x=>x.tier==='own'),'a person\'s own machine is never offered');
  const prov=o.routes.filter(x=>x.route==='provider');
  assert.deepEqual(prov.map(x=>x.provider),['tierhive','hetzner'],'cheapest first; the 128 MB shape is under the asked RAM');
  assert.equal(prov[0].available,false);assert.match(prov[0].reason,/not open yet/);
  assert.equal(prov[1].hourly_usd,0.00648,'EUR ranked in dollars, its own currency kept');assert.match(prov[1].reason,/key/);
  assert.equal(o.cheapest_quote.provider,'tierhive');
  assert.deepEqual(o.errors,[{provider:'vast',error:'needs a key'}]);
  // Cached: a second read inside five minutes asks no provider.
  await t.call('GET','/api/v1/compute/offers?kind=linux');assert.equal(asked,1);
  // A ceiling and an unknown kind.
  const cheap=(await t.call('GET','/api/v1/compute/offers?kind=linux&max_hourly=0.003')).json;
  assert.ok(cheap.routes.filter(x=>x.route==='provider').every(x=>x.hourly_usd<=0.003));
  // With no RAM asked, a plan too small for the kind is never offered (a 128 MB box for linux: the floor is 256 MB).
  assert.equal(cheap.ram_floor_mb,256);
  assert.ok(!cheap.routes.some(x=>x.route==='provider' && x.ram_mb<256),'no 128 MB plan for a linux job');
  assert.equal((await t.call('GET','/api/v1/compute/offers?kind=mainframe')).status,400);
  assert.equal((await t.call('GET','/api/v1/compute/offers?kind=linux&ram_mb=-5')).status,400);
  const none=(await t.call('GET','/api/v1/compute/offers?kind=gpu')).json;
  assert.equal(none.selected,null);assert.match(none.reason,/no pool offers this kind/);
  // The Fabric's public nodes join: a TierHive VPS enrolled as a Link node runs linux at its own rate; a person's own
  // machine and a node that is down never appear; a community browser desk is a browser route.
  const lin=(await t.call('GET','/api/v1/compute/offers?kind=linux')).json;
  const fab=lin.routes.filter(x=>x.source==='fabric');
  assert.deepEqual(fab.map(x=>[x.tier,x.region,x.hourly]),[['partner','London, UK',0.002344]]);
  const br=(await t.call('GET','/api/v1/compute/offers?kind=browser')).json;
  assert.ok(br.routes.some(x=>x.source==='fabric' && x.tier==='community' && x.hourly===0));
  assert.ok(!JSON.stringify(lin).includes('dev_'),'no node id leaves');
  // The operator pages stay operator-only.
  assert.equal((await t.call('GET','/api/v1/compute?format=json')).status,403);
  console.log('compute offers: public, own nodes first, live quotes cheapest first, cached, nothing private: passed');
 } finally {await t.close();}
 // Pooled keep-alive sockets to the stub Network outlive close() and hold the process open (~15 s under
 // load measured); the work is done and flushed, so exit explicitly like checks.test.js's done() (MU-T1).
 process.exit(0);
})().catch(e=>{console.error(e);process.exit(1);});
