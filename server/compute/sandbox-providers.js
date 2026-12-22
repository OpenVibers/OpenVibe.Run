'use strict';
const { NAMES } = require('./settings');
// Public prices come from Exchange. No caller-supplied URL or credential reaches a provider.
function templateDims(template) {
    // A deleted template answers {deleted:true}, a malformed one may carry strings or nothing; only positive
    // finite numbers are dimensions a quote or a refusal may name. Anything else is unavailable, said plainly.
    const cpu = template && template.cpuCount, mb = template && template.memoryMB;
    return Number.isFinite(cpu) && Number.isFinite(mb) && cpu > 0 && mb > 0 ? { cpu, mb } : null;
}
function createSandboxProviders({ config, fetchImpl = globalThis.fetch, now = Date.now, prices }) {
    return Object.fromEntries(NAMES.map(name => {
        const pc = () => config.providers[name] || {};
        const base = () => ({ baseten: 'https://api.baseten.co/v1/sandboxes/instances', daytona: 'https://app.daytona.io/api/sandbox',
            e2b: 'https://api.e2b.app/sandboxes', fly: `https://api.machines.dev/v1/apps/${encodeURIComponent(pc().project)}/machines` })[name];
        async function call(method, suffix = '', body, resource = 'sandboxes', timeoutMs = 30000) {
            if (!pc().key) throw new Error('provider key missing');
            const headers = { 'content-type': 'application/json', ...(name === 'e2b' ? { 'X-API-Key': pc().key } : { authorization: `Bearer ${pc().key}` }) };
            if (name === 'baseten' && pc().project) headers['X-Team-Id'] = pc().project;
            const response = await fetchImpl((name === 'e2b' && resource === 'templates' ? 'https://api.e2b.app/templates' : base()) + suffix, { method, headers, redirect: 'error', signal: AbortSignal.timeout(timeoutMs), ...(body ? { body: JSON.stringify(body) } : {}) });
            if (method === 'GET' && response.status === 404) return { deleted: true };
            if (method === 'DELETE' && response.status === 404) return {};
            if (!response.ok) throw new Error(`provider ${method} failed (${response.status})`);
            return response.status === 204 ? {} : response.json();
        }
        return [name, {
            // The machine pairs at boot with the join code Run passes as its environment (plan S12, 12-13).
            joins: true,
            async quote({ gpu_mb = 0 } = {}) {
                if (gpu_mb > 0) return []; // These four adapters provision CPU shapes only.
                const usable = (p) => p.provider === name && p.expires_at > now() && p.hourly > 0 && Number.isFinite(p.hourly) && p.ram_mb >= 1024 && p.cpu >= 1;
                // Before a price and region are chosen in Run's settings, the provider's dated prices still answer the
                // public offers (GET /api/v1/compute/offers), quote-only and saying why; renting needs the choice.
                // quoted_at is when this quote was made; the price's checked_at (spread from its source row) is
                // when that source was read. The two clocks travel separately and are never conflated.
                if (!pc().price_id) return (await prices()).filter(usable).map(p => ({ ...p, tier: 'partner', billing_seconds: 1, gpu_mb: 0,
                    quoted_at: new Date(now()).toISOString(),
                    provisionable: false, reason: 'choose its price and region in Run\'s settings to rent it' }));
                const quotes = (await prices()).filter(p => usable(p) && p.id === pc().price_id && p.region === pc().region)
                    .map(p => ({ ...p, tier: 'partner', billing_seconds: 1, provisionable: true, gpu_mb: 0, quoted_at: new Date(now()).toISOString() }));
                if (name === 'e2b' && pc().key && pc().image) {
                    // A template shaped differently from the priced row is quoted as unprovisionable, naming both
                    // shapes, never dropped silently or rented at the wrong shape. The rate covers the priced
                    // shape's resources only, read on the price's checked_at (II.14). A lookup that fails (an HTTP
                    // error, a body that is not JSON, a timeout) keeps the dated quote too, unavailable and saying
                    // so without the template id. Its 8 s bound, after the 5 s price read, stays inside the broker's 15 s quote race.
                    let template, failed = false;
                    try { template = await call('GET', '/' + encodeURIComponent(pc().image), undefined, 'templates', 8000); }
                    catch { failed = true; }
                    const dims = failed ? null : templateDims(template);
                    const why = failed ? 'template lookup failed' : 'deleted or malformed template';
                    return quotes.map(q => !dims ? { ...q, provisionable: false,
                            reason: `e2b template dimensions unavailable (${why}), priced shape is ${q.cpu} CPU / ${q.ram_mb} MB` }
                        : dims.cpu === q.cpu && dims.mb === q.ram_mb ? q
                        : { ...q, provisionable: false,
                            reason: `e2b template is ${dims.cpu} CPU / ${dims.mb} MB, priced shape is ${q.cpu} CPU / ${q.ram_mb} MB` });
                }
                // A Baseten machine cannot take the join code yet: its environment field is not confirmed, and a rental that
                // cannot join is money for nothing. Quote only until it is (12-13).
                if (name === 'baseten') return quotes.map(q => ({ ...q, provisionable: false, reason: 'its machines cannot take a join code yet' }));
                return quotes;
            },
            async provision(q, { label, image, runtime_ms = 3600000, env = null }) {
                const seconds = Math.ceil(runtime_ms / 1000);
                let body;
                if (name === 'baseten') body = { name: label, image, memory: q.ram_mb, cpu: q.cpu, region: q.region,
                    lifecycle: { expiration_policies: [{ action: 'DELETE', type: 'TTL_MAX_AGE', value: `${seconds}s` }] } };
                if (name === 'daytona') body = { name: label, snapshot: image, target: q.region, public: false,
                    ttlMinutes: Math.ceil(seconds / 60), autoStopInterval: Math.ceil(seconds / 60), autoDeleteInterval: 0, cpu: q.cpu, memory: q.ram_mb / 1024, disk: q.disk_gb || 5 };
                if (name === 'e2b') {
                    // Pre-send refusals (nothing bought yet): coded so the broker releases the budget hold
                    // instead of stranding it as an unknown outcome. That covers a failed lookup too (an HTTP
                    // error, a body that is not JSON, a timeout): the purchase request below is never sent. The
                    // template id stays in this operator-facing error only, never in a public quote reason.
                    const refuse = (message) => { const e = new Error(message); e.code = 'template_refusal'; return e; };
                    let template;
                    try { template = await call('GET', '/' + encodeURIComponent(image), undefined, 'templates'); }
                    catch (err) { throw refuse(`e2b template lookup failed for ${image} (${String(err && err.message || err).slice(0, 80)}); nothing sent`); }
                    const dims = templateDims(template);
                    if (!dims) throw refuse(`e2b template dimensions unavailable for ${image} (deleted or malformed template)`);
                    if (dims.cpu !== q.cpu || dims.mb !== q.ram_mb)
                        throw refuse(`e2b template is ${dims.cpu} CPU / ${dims.mb} MB, quoted shape is ${q.cpu} CPU / ${q.ram_mb} MB`);
                }
                if (name === 'e2b') body = { templateID: image, timeout: seconds, cpuCount: q.cpu, autoPause: false, metadata: { name: label } };
                if (name === 'fly') body = { name: label, region: q.region, config: { image, auto_destroy: true,
                    restart: { policy: 'no' }, guest: { cpu_kind: 'shared', cpus: q.cpu, memory_mb: q.ram_mb }, metadata: { rental: label } } };
                // The join code as the machine's environment, each provider's own field (12-13).
                if (env && name === 'daytona') body.env = env;
                if (env && name === 'e2b') body.envVars = env;
                if (env && name === 'fly') body.config.env = env;
                const r = await call('POST', '', body);
                return { id: name === 'baseten' ? r.name : name === 'e2b' ? r.sandboxID : r.id };
            },
            async release(id) { await call('DELETE', '/' + encodeURIComponent(id) + (name === 'fly' ? '?force=true' : '')); },
            async health(id) {
                const r = await call('GET', '/' + encodeURIComponent(id));
                return { deleted: r.deleted === true || (name === 'baseten' && r.status === 'TERMINATED') || (name === 'fly' && r.state === 'destroyed'), state: r.state || r.status };
            },
        }];
    }));
}
function createPriceReader({ fetchImpl = globalThis.fetch, now = Date.now }) {
    let cached = [], until = 0;
    return async () => {
        if (now() < until) return cached;
        try {
            const r = await fetchImpl('https://openvibe.exchange/api/compute/prices', { redirect: 'error', signal: AbortSignal.timeout(5000) });
            if (!r.ok) return [];
            const data = await r.json();
            cached = Array.isArray(data.prices) ? data.prices : []; until = now() + 60000;
            return cached;
        } catch { return []; }
    };
}
module.exports = { createSandboxProviders, createPriceReader };
