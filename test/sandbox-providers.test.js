'use strict';
const assert=require('node:assert/strict');
const {createSandboxProviders,createPriceReader}=require('../server/compute/sandbox-providers');
(async()=>{
 const now=Date.UTC(2026,10,11), config={providers:{}}, calls=[];
 for(const name of ['baseten','daytona','e2b','fly']) config.providers[name]={key:'fake-key',project:'app',price_id:name,region:'us'};
 const prices=async()=>Object.keys(config.providers).map(provider=>({id:provider,provider,region:'us',hourly:.1,ram_mb:4096,cpu:2,expires_at:now+60000}));
 let deleted=false;
 const adapters=createSandboxProviders({config,now:()=>now,prices,fetchImpl:async(url,opts)=>{
  calls.push({url,...opts}); return {ok:!deleted,status:deleted?404:200,json:async()=>({id:'remote',name:'remote',sandboxID:'remote',state:'running',cpuCount:2,memoryMB:4096})};
 }});
 for(const [name,a] of Object.entries(adapters)) {
  deleted=false; const [q]=await a.quote(); assert.ok(q);assert.equal(q.quoted_at,new Date(now).toISOString());assert.deepEqual(await a.quote({gpu_mb:1}),[]);
  assert.deepEqual(await a.provision(q,{label:'ov-test',image:'prepared',runtime_ms:120000}),{id:'remote'});
  const request=calls.at(-1);assert.equal(request.redirect,'error');assert.ok(!request.body.includes('fake-key'));
  if(name==='baseten')assert.equal(JSON.parse(request.body).lifecycle.expiration_policies[0].value,'120s');
  if(name==='daytona'){assert.equal(JSON.parse(request.body).ttlMinutes,2);assert.equal(JSON.parse(request.body).cpu,2);assert.equal(JSON.parse(request.body).memory,4);}
  if(name==='e2b')assert.equal(JSON.parse(request.body).timeout,120);
  assert.equal((await a.health('remote')).deleted,false);
  await a.release('remote'); deleted=true; assert.equal((await a.health('remote')).deleted,true);
  config.providers[name].region='elsewhere';assert.deepEqual(await a.quote(),[]);
 }
 // An E2B template shaped differently from the priced row must not vanish silently: the quote names both shapes
 // as not provisionable (with the price's own date), and provision refuses with both shapes in the message.
 const tplConfig={providers:{e2b:{key:'fake-key',project:'app',price_id:'e2b-us-2x4',region:'provider-default',image:'tpl-small'}}};
 const tplPrices=async()=>[{id:'e2b-us-2x4',provider:'e2b',region:'provider-default',hourly:.1656,ram_mb:4096,cpu:2,expires_at:now+60000,checked_at:'2026-12-12T00:00:00Z',source:'https://e2b.dev/pricing'}];
 const tplFetch=async(url)=>({ok:true,status:200,json:async()=>url.includes('/templates/')?{cpuCount:2,memoryMB:2048}:{sandboxID:'remote'}});
 const tplRun=createSandboxProviders({config:tplConfig,now:()=>now,prices:tplPrices,fetchImpl:tplFetch});
 const mismatched=await tplRun.e2b.quote();
 assert.equal(mismatched.length,1,'the priced shape is still quoted, marked unprovisionable');
 assert.equal(mismatched[0].provisionable,false);
 assert.match(mismatched[0].reason,/template is 2 CPU \/ 2048 MB/);
 assert.match(mismatched[0].reason,/priced shape is 2 CPU \/ 4096 MB/);
 assert.equal(mismatched[0].checked_at,'2026-12-12T00:00:00Z','the price date travels with the quote');
 assert.equal(mismatched[0].quoted_at,new Date(now).toISOString(),'quoted_at is when the quote was made, checked_at when its source was read');
 await assert.rejects(tplRun.e2b.provision(mismatched[0],{label:'ov-test',image:'tpl-small',runtime_ms:60000}),(e)=>{assert.equal(e.code,'template_refusal');assert.match(e.message,/2048 MB.*4096 MB|4096 MB.*2048 MB/);return true;});
 // Deleted or malformed templates say so plainly, in quote and provision alike, never with undefined dimensions.
 for(const tpl of [{deleted:true},{cpuCount:'two',memoryMB:4096},{cpuCount:2}]) {
  const badRun=createSandboxProviders({config:tplConfig,now:()=>now,prices:tplPrices,fetchImpl:async(url)=>({ok:true,status:200,json:async()=>url.includes('/templates/')?tpl:{sandboxID:'remote'}})});
  const bad=await badRun.e2b.quote();
  assert.equal(bad.length,1);assert.equal(bad[0].provisionable,false);
  assert.match(bad[0].reason,/template dimensions unavailable/);
  assert.ok(!bad[0].reason.includes('tpl-small'),'the public quote reason never names the configured template');
  assert.equal(bad[0].quoted_at,new Date(now).toISOString());
  assert.equal(bad[0].checked_at,'2026-12-12T00:00:00Z');
  await assert.rejects(badRun.e2b.provision(bad[0],{label:'ov-test',image:'tpl-small',runtime_ms:60000}),(e)=>{assert.equal(e.code,'template_refusal');assert.match(e.message,/template dimensions unavailable/);return true;});
 }
 // A failed template lookup (a body that is not JSON, an HTTP 503, a timeout) keeps the dated quote, unavailable and
 // without the template id, and refuses provision before any purchase request is sent (coded, so the hold is freed).
 const timeoutError=()=>Object.assign(new Error('The operation was aborted due to timeout'),{name:'TimeoutError'});
 for(const fail of ['badjson','503','timeout']) {
  const sent=[];
  const failRun=createSandboxProviders({config:tplConfig,now:()=>now,prices:tplPrices,fetchImpl:async(url,opts)=>{
   sent.push({url,method:opts.method});
   if(!url.includes('/templates/'))return {ok:true,status:200,json:async()=>({sandboxID:'remote'})};
   if(fail==='timeout')throw timeoutError();
   if(fail==='503')return {ok:false,status:503,json:async()=>({})};
   return {ok:true,status:200,json:async()=>{throw new SyntaxError('Unexpected token < in JSON');}};
  }});
  const kept=await failRun.e2b.quote();
  assert.equal(kept.length,1,fail+': the dated quote is kept, not dropped');
  assert.equal(kept[0].provisionable,false);
  assert.match(kept[0].reason,/template dimensions unavailable \(template lookup failed\)/);
  assert.ok(!kept[0].reason.includes('tpl-small'),fail+': the public quote reason never names the configured template');
  assert.equal(kept[0].checked_at,'2026-12-12T00:00:00Z');
  assert.equal(kept[0].quoted_at,new Date(now).toISOString());
  await assert.rejects(failRun.e2b.provision({...kept[0],provisionable:true},{label:'ov-test',image:'tpl-small',runtime_ms:60000}),(e)=>{assert.equal(e.code,'template_refusal',fail);assert.match(e.message,/template lookup failed/);return true;});
  assert.ok(!sent.some(c=>c.method==='POST'),fail+': no purchase request is sent');
 }
 // A failed purchase request itself is ambiguous: not coded as a refusal, so the broker keeps its hold.
 const postRun=createSandboxProviders({config:tplConfig,now:()=>now,prices:tplPrices,fetchImpl:async(url)=>url.includes('/templates/')?{ok:true,status:200,json:async()=>({cpuCount:2,memoryMB:4096})}:{ok:false,status:503,json:async()=>({})}});
 const [okQuote]=await postRun.e2b.quote();
 assert.equal(okQuote.provisionable,true);
 await assert.rejects(postRun.e2b.provision(okQuote,{label:'ov-test',image:'tpl-small',runtime_ms:60000}),(e)=>{assert.notEqual(e.code,'template_refusal');return true;});
 let attempts=0;
 const read=createPriceReader({now:()=>now,fetchImpl:async()=>{attempts++;throw Error('offline');}});
 assert.deepEqual(await read(),[]);assert.equal(attempts,1);
 console.log('four sandbox adapters: lifecycle, bounded timeouts, GPU/region refusal, credential isolation and price outage passed');
})().catch(e=>{console.error(e);process.exitCode=1;});
