'use strict';
const express=require('express');
const {STRATEGIES}=require('openvibe-sdk/compute');
const esc=s=>String(s ?? '').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
function computeRouter({broker,config}) {
 const r=express.Router();
 const wrap=fn=>(req,res,next)=>Promise.resolve(fn(req,res)).catch(next);
 // Public: the hourly routes for a kind of machine, cheapest first (openvibe-sdk/run run.compute.offers). Prices are
 // public facts; no machine id, owner or rental leaves here. Before the operator guard below.
 const KINDS=['linux','browser','code','function','desktop','gpu'];
 r.options('/compute/offers',(req,res)=>res.set({'Access-Control-Allow-Origin':'*','Access-Control-Allow-Methods':'GET','Access-Control-Max-Age':'86400'}).sendStatus(204));
 r.get('/compute/offers',wrap(async(req,res)=>{
  res.set({'Access-Control-Allow-Origin':'*','Cache-Control':config.dispatch?.contributorTerms?'no-store':'public, max-age=60'});
  const kind=String(req.query.kind || 'linux');
  if(!KINDS.includes(kind))return res.status(400).json({error:{code:'run.compute.kind',message:`kind is one of ${KINDS.join(', ')}`}});
  const num=(v)=>v==null || v===''?null:Number(v);
  const ram=num(req.query.ram_mb),max=num(req.query.max_hourly);
  if((ram!=null && !(ram>0 && ram<=4194304)) || (max!=null && !(max>0 && max<1e4)))return res.status(400).json({error:{code:'run.invalid_request',message:'ram_mb and max_hourly are positive numbers'}});
  res.json(await broker.offers({kind,ram_mb:ram || 0,max_hourly:max,region:String(req.query.region || '').slice(0,80)}));
 }));
 r.use('/compute',(req,res,next)=>{
  if(req.principal?.kind!=='user' || ![...(config.compute?.operators || []),config.compute?.owner].includes(req.principal.subject))return res.status(403).json({error:'operator access required'});
  if(req.method!=='GET' && req.get('origin')!==config.baseUrl)return res.status(403).json({error:'same-origin write required'});
  next();
 });
 r.get('/compute',wrap(async(req,res)=>{
  const s=await broker.status();
  // Legacy JSON answers from status alone; it must not wait on the (heavier) rental report (FIX round 2).
  if(req.query.format==='json')return res.json(s);
  const reportTo=Date.now(),reportFrom=reportTo-30*86400000;
  const report=await broker.userReport({from:reportFrom,to:reportTo}).catch(()=>null);
  const fmtCur = (obj) => Object.entries(obj || {}).filter(([, v]) => Number(v) !== 0)
    .map(([c, v]) => esc(c) + ' ' + (Number(v) / 1e6).toFixed(4)).join(', ');
  const reportSection = report
    ? '<table><tr><th>Person</th><th>Sessions</th><th>Desk hours</th><th>Rental cost (USD)</th><th>Rental cost (other currencies)</th></tr>'
      + (report.users.map((u) => '<tr><td>' + esc(u.owner) + '</td><td>' + esc(u.sessions) + '</td><td>' + esc(u.desk_hours) + '</td><td>' + esc(u.rental_cost_usd.toFixed(4)) + '</td><td>' + (fmtCur(u.rental_cost_by_currency) || '—') + '</td></tr>').join('') || '<tr><td colspan="5">No desk time in this window.</td></tr>')
      + '</table><p>Unattributed rental cost (idle machines): $' + (Number(report.totals.unattributed_rental_micros) / 1e6).toFixed(4)
      + (fmtCur(report.totals.unattributed_by_currency) ? '; other currencies: ' + fmtCur(report.totals.unattributed_by_currency) : '') + '</p>'
    : '<p>The report could not be built.</p>';
  if(req.query.format==='json')return res.json(s);
  const money=v=>(Number(v)/1e6).toFixed(4);
  const machines=[...s.machines.map(m=>({...m,machine:m.id,provider:s.rentals.find(r=>r.machine===m.id)?.provider || 'existing',hourly_micros:m.hourly==null?null:m.hourly*1e6})),...s.rentals.filter(r=>!s.machines.some(m=>m.id===r.machine)).map(r=>({...r,tier:(typeof r.quote==='string'?JSON.parse(r.quote):r.quote).tier}))];
  res.type('html').send(`<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>Compute pools · OpenVibe Run</title><style>:root{color-scheme:light dark;font:16px/1.6 system-ui}body{margin:0;background:light-dark(#f6f8fa,#101519);color:light-dark(#16232c,#e6edf2)}main{max-width:1100px;margin:auto;padding:24px}h1{font-size:2rem;line-height:1.2}h2{margin-top:2rem}section{padding:20px;margin:16px 0;border:1px solid #70809060;border-radius:12px}button,select{font:inherit;min-height:44px;padding:8px 12px;border-radius:6px;border:1px solid #70809080}form{display:flex;flex-wrap:wrap;gap:12px;margin:16px 0}a{color:light-dark(#075a85,#87d6ff)}table{display:block;overflow-x:auto;border-collapse:collapse;max-width:100%;text-align:left}th,td{padding:10px;border-bottom:1px solid #70809060;white-space:nowrap}ol{padding-left:24px}[role=alert]{overflow-wrap:anywhere}li{overflow-wrap:anywhere;margin:12px 0}@media(max-width:600px){main{padding:16px}h1{font-size:1.7rem}}</style><body><main><h1>Compute pools</h1><p>${s.dry_run?'Dry run — rentals disabled':'Live rentals within configured caps'} · ${s.enabled?'Reconciler enabled':'Reconciler disabled'}</p><h2>Pools</h2>${s.pools.map(p=>`<section><h3>${esc(p.id)}</h3><p>Strategy: ${esc(p.strategy)} · Warm minimum: ${esc(p.min_warm || 0)} · Queue target: ${esc(p.target_wait_ms ?? 30000)} ms</p><form method="post" action="/api/v1/compute/pools/${esc(p.id)}/strategy"><select name="strategy">${STRATEGIES.map(v=>`<option${v===p.strategy?' selected':''}>${v}</option>`).join('')}</select><button>Apply strategy</button></form><a href="/api/v1/compute/pools/${esc(p.id)}/quotes">Quotes and dry-run prices</a></section>`).join('')}<h2>Money</h2>${(s.failed_releases || []).map(f=>`<p role="alert">${esc(f.provider)} did not confirm it deleted rental ${esc(f.id)} after ${esc(f.attempts)} tries. Its cost stays held and no new ${esc(f.provider)} rental starts until it is gone: delete it at the provider.</p>`).join('')}${s.budgets.filter(b=>b.near_cap).map(b=>`<p role="alert">${esc(b.provider)} has committed at least 80% of its monthly cap.</p>`).join('')}<table><tr><th>Provider</th><th>Currency</th><th>Per hour</th><th>This month</th><th>Committed</th><th>Cap</th></tr>${s.budgets.map(b=>`<tr><td>${esc(b.provider)}</td><td>${esc(b.currency)}</td><td>${money(b.hourly_micros)}</td><td>${money(b.spent_micros)}</td><td>${money(b.committed_micros)}</td><td>${esc(b.cap)}</td></tr>`).join('')}</table><h2>Desk hours by person (last 30 days)</h2>${reportSection}<h2>Machines</h2>${(s.ambiguous || []).map(a=>`<p role="alert">Rental ${esc(a.rental)} is ${esc(a.reason)}. Rename or remove all but one in OpenVibe.Link. Until one is left it is not used, and it is deleted at its deadline.</p>`).join('')}<table><tr><th>Pool</th><th>Machine / rental</th><th>Tier / provider</th><th>State</th><th>Sessions</th><th>Per hour</th></tr>${machines.map(m=>`<tr><td>${esc(m.pool)}</td><td>${esc(m.machine || m.id)}</td><td>${esc(m.tier)} / ${esc(m.provider)}</td><td>${esc(m.state || m.health)}</td><td>${s.sessions.find(x=>x.machine && x.machine===m.machine)?.sessions || 0}</td><td>${m.hourly_micros==null?'unknown':money(m.hourly_micros)} ${esc(m.currency)}</td></tr>`).join('')}</table><h2>Last decisions and switches</h2><ol>${s.journal.map(j=>`<li>${esc(Number.isFinite(Number(j.at)) ? new Date(Number(j.at)).toISOString() : String(j.at))} ${esc(j.event)} ${esc(JSON.stringify(j.detail))}</li>`).join('')}</ol></main></body></html>`);
 }));
 r.get('/compute/pools/:pool/quotes',wrap(async(req,res)=>res.json({dry_run:true,providers:await broker.quotes(req.params.pool)})));
 r.get('/compute/users/report',wrap(async(req,res)=>res.json(await broker.userReport({from:req.query.from,to:req.query.to}))));
 r.post('/compute/pools/:pool/strategy',express.urlencoded({extended:false,limit:'2kb'}),wrap(async(req,res)=>{await broker.setStrategy(req.params.pool,req.body.strategy);res.redirect(303,'/api/v1/compute');}));
 r.post('/compute/rentals/:id/bind',wrap(async(req,res)=>{await broker.bind(req.params.id,String(req.body.machine || ''));res.json({ok:true});}));
 return r;
}
module.exports={computeRouter};
