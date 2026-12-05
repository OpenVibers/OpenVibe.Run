'use strict';
// Before a price and region are chosen for a sandbox provider, its dated prices still answer the public offers,
// quote-only with the reason; once chosen, only that row quotes, and it can be rented (12-05).
const assert=require('node:assert/strict');
const {createSandboxProviders}=require('../server/compute/sandbox-providers');
(async()=>{
 const now=()=>Date.parse('2026-12-05T15:00:00Z');
 const book=[{id:'daytona-us-2x4',provider:'daytona',region:'us',kind:'cpu',cpu:2,ram_mb:4096,hourly:.1656,expires_at:Date.parse('2026-12-12T00:00:00Z')},
  {id:'daytona-eu-2x4',provider:'daytona',region:'eu',kind:'cpu',cpu:2,ram_mb:4096,hourly:.1656,expires_at:Date.parse('2026-12-12T00:00:00Z')},
  {id:'daytona-old',provider:'daytona',region:'us',kind:'cpu',cpu:2,ram_mb:4096,hourly:.1,expires_at:Date.parse('2026-11-01T00:00:00Z')}];
 const config={providers:{daytona:{}}};
 const ps=createSandboxProviders({config,now,prices:async()=>book});
 const open=await ps.daytona.quote();
 assert.deepEqual(open.map(q=>q.id),['daytona-us-2x4','daytona-eu-2x4'],'every current row, never an expired one');
 assert.ok(open.every(q=>q.provisionable===false && /choose its price/.test(q.reason)));
 config.providers.daytona={price_id:'daytona-eu-2x4',region:'eu'};
 const chosen=await ps.daytona.quote();
 assert.deepEqual(chosen.map(q=>[q.id,q.provisionable]),[['daytona-eu-2x4',true]]);
 assert.deepEqual(await ps.daytona.quote({gpu_mb:1}),[]);
 console.log('sandbox quotes: quote-only before a price is chosen, the chosen row after: passed');
})().catch(e=>{console.error(e);process.exit(1);});
