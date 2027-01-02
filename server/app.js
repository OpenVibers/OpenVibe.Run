'use strict';

/**
 * OpenVibe.Run — the job API (plan T14, ADR-034). Express app factory; server/index.js listens, tests
 * build their own instance. Run serves no page: every route is a machine route.
 *
 *   GET  /api/health, /api/ready, /release.json    liveness, truthful readiness, the release manifest
 *   GET  /metrics                                  direct loopback callers only (never proxied)
 *   /api/v1/*                                      the job API (api/v1.js: one capability per route)
 *
 * createApp({ config, db, valkey, keys, outbox, stream, tickets, events, dispatch, now, fetchImpl, log })
 * — everything injectable. `db` is an openvibe-sdk/db handle with the schema migrated. Nothing starts at
 * module load: the events relay, the key refresher and the stream heartbeat are started by server/index.js
 * (the heartbeat lives on each stream's own response).
 */
const path = require('path');
const express = require('express');
const helmet = require('helmet');
const cookieParser = require('cookie-parser');
const rateLimit = require('express-rate-limit');
const { http } = require('openvibe-contracts');
const { isLoopbackDirect } = require('openvibe-shared/metrics');
const { loadConfig } = require('./config');
const { openDb } = require('./db');
const { createKeyProvider, createUserAuth, createFillAuth, createProjectMembership, createFillNotifier } = require('./network');
const { createRunOutbox } = require('./events/outbox');
const { createStreamTickets } = require('./jobs/ticket');
const { createJobStream } = require('./jobs/stream');
const { createRunEvents } = require('./jobs/events');
const { createDispatcher } = require('./dispatch');
const { createApiAuth } = require('./api/auth');
const { v1Router } = require('./api/v1');
const { sessionsRouter, fillApprovalRouter } = require('./api/sessions');
const { createDeskClient } = require('./sessions/desks');
const { createSessions } = require('./sessions/service');
const { inputError } = require('./util');
const { createRunReadiness, registerRunGauges } = require('./observability');
const { createChecks } = require('./checks');
const { createDrain } = require('./drain');

const VERSION = require('../package.json').version;
// A create request may carry 512 KiB of args (run.job-create-request@1) on top of its inputs and limits,
// so the JSON body cap is above that and args are checked against their own limit (413 run.args_too_large).
const JSON_LIMIT = '768kb';


/** A direct call from this host (a service on loopback), not one relayed by nginx or Cloudflare. */
function internalCaller(req) {
    const addr = String((req.socket && req.socket.remoteAddress) || '');
    if (!['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(addr)) return false;
    return !req.headers['x-forwarded-for'] && !req.headers['x-real-ip'] && !req.headers['cf-connecting-ip'] && !req.headers.forwarded;
}

/**
 * What /api/health says about a drain: `draining` while the flag file is there, `drained` once no admission is
 * still settling as well (the moment an update may start), and how many are.
 */
const drainHealth = (d) => ({ draining: d.draining, drained: d.drained, admissions_pending: d.pending });

function createApp(opts = {}) {
    const config = opts.config || loadConfig();
    const db = opts.db || openDb(config);
    const valkey = opts.valkey || null;
    const fetchImpl = opts.fetchImpl || globalThis.fetch;
    const log = opts.log || console;
    const now = opts.now || (() => Date.now());
    const keys = opts.keys || createKeyProvider(config, { fetchImpl, log });
    const userAuth = createUserAuth(config, keys);
    const fillAuth = createFillAuth(config, keys);
    const outbox = opts.outbox || createRunOutbox({ db, config, fetchImpl: opts.eventsFetch, now, log });
    const events = opts.events || createRunEvents({ outbox, now, log, config });
    const stream = opts.stream || createJobStream({ config, now, log });
    const tickets = opts.tickets || createStreamTickets({ config, now, log });
    // The dispatcher bridge to Bot (plan T14 step 6, server/dispatch/index.js): placement from the Fabric
    // offers and the job loop that sends, mirrors and cancels. It is off without OV_OAUTH_CLIENT_SECRET —
    // Run cannot mint the Bot token — and nothing runs until server/index.js calls its start().
    // Whose machines run a person's work (12-13): official only until they choose community machines too. One instance
    // for the API, the sessions and the job placement, so a change is seen at once everywhere.
    // Contributor terms offer only the person's own machines, read afresh from the list the job placer reads, offline
    // ones included (the dispatcher is made below; it is asked only when a save is checked).
    const placementChoices = require('./placement-choices').createPlacementChoices({ db, now,
        ownedMachines: () => (typeof dispatch.ownedOffers === 'function' ? dispatch.ownedOffers({ maxAgeMs: 0, withDown: true }) : []) });
    // The input store of jobs' big inputs (server/jobs/input-refs.js; openvibe-sdk/job-inputs once it is pinned).
    // Absent: refs pass through unchecked and the store's own lifetime removes the bytes.
    const inputs = opts.inputs || null;
    const dispatch = opts.dispatch || createDispatcher({ config, db, store: require('./jobs/store'), events, stream, log, now, fetchImpl, choices: placementChoices, inputs });
    const membership = opts.membership || createProjectMembership(config, { fetchImpl, now });
    const fillNotifier = opts.fillNotifier || createFillNotifier(config, { fetchImpl, now });
    const apiAuth = createApiAuth({ config, keys, userAuth, membership, log });
    // Drain before an update (server/drain.js): one gate for every producer of new work (the job, session and race
    // routes and the checks tick), so an update starts only once nothing new is being written.
    const drain = opts.drain || createDrain({ file: config.drain && config.drain.file });
    // The Arena's race (compare-arena-ecosystem.md §3): one parent, one child job per side, the names after
    // a Bench judgement. A test injects its own bench recorder; production talks to OpenVibe.Bench.
    const bench = opts.bench || require('./races/bench').createBenchRecorder({ config, fetchImpl, now, log });
    const races = opts.races || require('./races/service').createRaces({
        config, db, jobs: require('./jobs/store'), events, stream, bench, now, log, drain,
    });
    // Creation workflow starts (plan new 337): one Writer run from a filled-in form, off unless RUN_WORKFLOW_STARTS.
    // A start is new work, so it passes the same drain gate as the job, session and race routes.
    const starts = require('./plays/start').createWorkflowStarts({ config, db, jobs: require('./jobs/store'), events, stream, now, log, drain });
    // A person's own creation workflows (plan new 337): reviewed like OpenVibe's, kept for them when they pass. Off
    // unless RUN_WORKFLOW_SUBMISSIONS is on.
    const submissions = require('./plays/submissions').createWorkflowSubmissions({ config, db, now });
    // The checks scheduler (server/checks/): the GitHub App's owner page, the webhook and the agreement
    // query. It owns no module-level state and starts nothing here; server/index.js starts its tick with
    // the other background jobs. Without RUN_SECRETS_KEY the page says so and the webhook answers 503.
    const checks = opts.checks || createChecks({ config, db, jobsStore: require('./jobs/store'), events, now, fetchImpl, log, userAuth, drain, sso: opts.checksSso || null });
    // Run sessions (contracts 0.223.0): browser desks Bot leases per session; the tick starts in server/index.js.
    const desks = opts.desks || createDeskClient({ config, fetchImpl, now });
    const broker = opts.broker || require('./compute/broker').createBroker({ config, db, desks, now, fetchImpl, log, choices: placementChoices, ...(opts.computeAdapters ? { adapters: opts.computeAdapters } : {}),
        nodeOffers: opts.nodeOffers || (typeof dispatch.nodeOffers === 'function' ? () => dispatch.nodeOffers() : null),
        ownedOffers: opts.ownedOffers || (typeof dispatch.ownedOffers === 'function' ? () => dispatch.ownedOffers() : null) });
    // A desktop on OpenVibe's machines: held and settled at Billing (RUN_DESKTOP_BILLING, off by default).
    const desktopBilling = opts.desktopBilling || require('./sessions/billing').createDesktopBilling({ config, db, fetchImpl, now, log });
    const sessions = opts.sessions || createSessions({ config, db, desks, outbox, now, log, broker, notifyFill: fillNotifier.notify, choices: placementChoices, billing: desktopBilling, drain });
    broker.attachSessions(async (id) => { const row = await sessions.get(id); if (row) await sessions.finish(row, 'ttl', 'compute rental budget exhausted'); });
    broker.attachJobs(async (machine) => {
        const jobs = require('./jobs/store');
        for (const row of await db.many("SELECT * FROM run_jobs WHERE node_id=$1 AND state IN ('placed','running')", [machine])) {
            const result = await jobs.cancel(db, row.id, row.project_id, now());
            if (result.row) await dispatch.cancel(result.row);
        }
    });
    const release = require('openvibe-shared/release').createRelease({ service: 'run', root: path.join(__dirname, '..') });

    const app = express();
    const settingsRouter = express.Router();
    app.use('/internal/config', express.json({limit:'128kb'}));
    app.use(settingsRouter);
    let settingsPromise;
    app.locals.initComputeSettings = () => settingsPromise ||= require('./compute/settings')
        .createSettings({db,config,keys,broker,env:opts.env || process.env,log})
        .then(settings => { settings.mount(settingsRouter); return settings; });
    // GET /openapi.json (SEO-3): this service's public API as OpenAPI 3.1, generated from the contracts
    // (openvibe-contracts); the operations they mark internal-only are left out.
    app.get('/openapi.json', (_req, res) => {
        const doc = require('openvibe-contracts').openapi.document('run');
        if (!doc) return res.status(404).type('text/plain').send('No API document.');
        const METHODS = new Set(['get', 'put', 'post', 'delete', 'patch', 'head', 'options']);
        const paths = {};
        for (const [p, item] of Object.entries(doc.paths || {})) {
            const kept = {};
            for (const [k, op] of Object.entries(item || {})) {
                if (!METHODS.has(k)) { kept[k] = op; continue; }
                const vis = [].concat((op && op['x-openvibe-visibility']) || []);
                if (vis.length && vis.every((v) => v === 'internal')) continue;
                kept[k] = op;
            }
            if (Object.keys(kept).some((k) => METHODS.has(k))) paths[p] = kept;
        }
        // Routes the contracts do not describe yet (server/api/openapi-local.js); the contracts' own entry wins once it exists.
        res.set('Cache-Control', 'public, max-age=3600').set('Access-Control-Allow-Origin', '*').json({ ...doc, paths: { ...require('./api/openapi-local').PATHS, ...paths } });
    });
    app.disable('x-powered-by');
    app.set('trust proxy', config.trustProxy);
    // Run answers JSON and server-sent events only: no page, no form, no script — so helmet's defaults
    // carry everything that matters here and there is no CSP to widen.
    app.use(helmet({ contentSecurityPolicy: false }));

    const registry = opts.registry || require('openvibe-shared/metrics').createRegistry();
    const gauges = registerRunGauges(registry, { db, stream, now, log });
    app.get('/metrics', (req, res, next) => (isLoopbackDirect(req) ? gauges.refresh().then(() => next(), () => next()) : next()));
    const metrics = require('openvibe-shared/metrics').instrument(app, { service: 'run', release: release.release, registry });
    app.use(require('openvibe-sdk/service').telemetryMiddleware);   // request telemetry: a no-op until server/index.js calls telemetry.init()

    app.use(http.middleware());
    app.use(cookieParser());
    app.use('/auth', require('./web-sso').webSso({ config, fetchImpl, log }));
    // The checks App's owner page and its webhook. The webhook reads the raw bytes GitHub signed, so it
    // mounts its own body parser here, before /api/v1's JSON parser and the catch-all.
    app.use('/admin/checks', checks.admin);
    app.post('/webhooks/github', express.raw({ type: '*/*', limit: '10mb' }), (req, res, next) => Promise.resolve(checks.webhook(req, res)).catch(next));
    app.get('/api/v1/checks/agreement', (req, res, next) => Promise.resolve(checks.agreement(req, res)).catch(next));

    // Liveness: the process answers. What it can and cannot do is /api/ready's job, and the counts are
    // /metrics' and /api/ready's — this route says nothing it cannot back with a value it just read.
    app.get('/api/health', (req, res, next) => outbox.status().then((queuedEvents) => res.json({
        ok: true, service: 'run', version: VERSION, ...drainHealth(drain.status()), streams: stream.status().streams, events: queuedEvents, dispatcher: dispatch.status(),
    }), next));
    const readiness = createRunReadiness({ db, valkey, keys, config, outbox, stream, dispatch, release: release.release, fetchImpl });
    app.get('/api/ready', readiness.handler);
    release.mount(app, { registry: metrics.registry });

    app.use('/api/v1',
        // A per-address cap on the API (the per-project quotas are the project caps on a job's limits); a
        // refusal is an RFC 9457 problem like every other answer here, never a plain-text 429.
        rateLimit({
            windowMs: 60_000, max: 240, standardHeaders: true, legacyHeaders: false,
            // OpenVibe's own services on this host call Run directly on loopback (Codes at 127.0.0.1:4920), all from one
            // address: they shared these 240 a minute, and a person's coding task was refused "rate_limited" while other
            // services were busy (12-11). A direct loopback call (no proxy header; nginx always sets one) is not counted
            // here: it is a signed service, held to the per-project caps like every caller.
            skip: (req) => internalCaller(req),
            handler: (req, res) => http.sendProblem(res, 429, 'run.rate_limited', { detail: 'too many requests from this address; retry shortly', ctx: req.ov }),
        }),
        express.json({ limit: JSON_LIMIT }),
        (req, res, next) => { res.setHeader('Cache-Control', 'no-store'); next(); },
        fillApprovalRouter({ sessions, verifyFillToken: fillAuth.verify }),
        apiAuth.middleware,
        require('./compute/routes').computeRouter({ broker, config }),
        require('./api/placement').placementRouter({ choices: placementChoices }),
        sessionsRouter({
            sessions,
            grantOwnerOnly: Boolean(config.sessions && config.sessions.grantOwnerOnly),
            deletion: config.sessions.deletionEnabled ? require('./sessions/deletion').createDeletion({ db, sessions, now, events, stream, outbox }) : null,
        }),
        require('./api/races').racesRouter({ races, apiAuth }),
        require('./api/workflows').workflowsRouter({ starts, apiAuth }),
        require('./api/workflow-submissions').workflowSubmissionsRouter({ submissions, apiAuth }),
        v1Router({ config, db, apiAuth, stream, tickets, events, dispatch, inputs, now, log, drain }));

    // ── The public site (openvibe.run): the front page, the legal pages and the Frame's shared assets. ──
    const home = require('./web/home');
    const appIcon = require('openvibe-shared/app-icon');
    app.use('/shared', require('openvibe-shared/serve').handler());
    // IndexNow (openvibe-shared/indexnow): on only with INDEXNOW_KEY, which also mounts GET /<key>.txt. A malformed
    // key (8–128 alphanumerics) turns it off instead of stopping the service.
    const discovery = require('./web/discovery');
    let indexnow = opts.indexnow;
    if (!indexnow) {
        const { createIndexNow } = require('openvibe-shared/indexnow');
        try { indexnow = createIndexNow({ host: config.baseUrl, key: config.indexnow.key, fetch: fetchImpl }); }
        catch (err) { log.warn(`[Run] IndexNow disabled: ${err.message}`); indexnow = createIndexNow({ host: config.baseUrl, key: '' }); }
    }
    if (indexnow.enabled) app.use(indexnow.keyFile);
    // The public page names its Markdown twin in a Link header (the twin is served by the agent layer below); a
    // request that asks for the twin itself (?format=markdown, Accept: text/markdown) falls through to it.
    const agentLinks = (path) => require('openvibe-shared/agent-layer').linkHeaderTags(`${config.baseUrl}${path}`, `${config.baseUrl}/llms.txt`).header;
    const wantsTwin = (req) => req.query.format === 'markdown' || req.accepts(['html', 'text/markdown']) === 'text/markdown';
    app.get('/', (req, res, next) => {
        res.vary('Accept');
        if (wantsTwin(req)) return next();
        res.setHeader('Content-Security-Policy', home.HOME_CSP);
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.setHeader('Link', agentLinks('/'));
        res.type('html').send(home.renderHome({ config }));
    });
    // What shipped on this site: the shared update log, as on every OpenVibe site.
    app.get('/updates', (req, res, next) => {
        res.vary('Accept');
        if (wantsTwin(req)) return next();
        res.setHeader('Content-Security-Policy', home.HOME_CSP);
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.setHeader('Link', agentLinks('/updates'));
        res.type('html').send(home.renderUpdates({ config }));
    });
    // The workflows Run runs (plan new 337): built from the plays it lists, each with whether this deployment can run
    // it now (the job loop, the dispatcher, the matchmaker), what it needs, and how it is billed.
    app.get('/workflows', (req, res, next) => {
        res.vary('Accept');
        if (wantsTwin(req)) return next();
        res.setHeader('Content-Security-Policy', home.HOME_CSP);
        res.setHeader('Cache-Control', 'public, max-age=300');
        res.setHeader('Link', agentLinks('/workflows'));
        res.type('html').send(require('./web/workflows').renderWorkflows({ config, dispatch }));
    });
    { const legal = require('openvibe-shared/legal');
      // Shared's legal template starts the navbar without links, so /terms and /privacy showed its fallback
      // (Home, My Account, Themes) instead of Run's own pages. Add Run's list to that init call.
      const navLinks = JSON.stringify(home.NAV_LINKS);
      // And Run's session: the template reads only the Network's ov_token, so a person signed in here saw Sign in
      // (UI note #1367); with these the navbar asks openvibe.run, as on every other page.
      const navSession = JSON.stringify(home.NAV_SESSION).slice(1, -1);
      app.get(legal.PATHS, (req, res, next) => {
          res.vary('Accept');
          if (wantsTwin(req)) return next('route');
          res.setHeader('Content-Security-Policy', home.HOME_CSP);
          const send = res.send.bind(res);
          res.send = (body) => send(String(body).replace('try{OpenVibeNavbar.init({service:', `try{OpenVibeNavbar.init({links:${navLinks},${navSession},service:`));
          next();
      }, legal.handler({
          id: 'run', service: 'run', host: 'openvibe.run', name: home.SITE_NAME,
          // A job runner, not a media store: 'hosting' said Run "stores media for other OpenVibe sites" (12-16, UI note #1271).
          profile: 'service',
          what: 'OpenVibe.Run runs jobs on your own machine or on a node that can: one API and a project token. It places each job, streams its output and meters it per second.',
          makes: ['the jobs you send', 'their output and logs', 'the projects and tokens you create', 'the machines you connect'],
      })); }
    // The agent layer (openvibe-shared/agent-layer): /.well-known/agent.json, and the Markdown twins of the home
    // and the update log. Mounted after the page routes, so a browser keeps this site's own page (which names the
    // twin) and only a twin request reaches this renderer; before the fallback, so an unknown .md is a 404.
    require('openvibe-shared/agent-layer').mount(app, {
        descriptor: require('./agent-descriptor'),
        render: require('./agent-pages').createAgentPages({ config, dispatch }).renderPublicPage,
    });
    app.get('/llms.txt', (req, res) => res.type('text/plain').set('Cache-Control', 'public, max-age=3600').send(discovery.llmsTxt(config)));
    app.get('/llms-full.txt', (req, res) => res.type('text/plain').set('Cache-Control', 'public, max-age=3600').send(discovery.llmsFull(config)));
    app.get('/robots.txt', (req, res) => res.type('text/plain').send(['# Content signals: you may use this site\'s content for search, AI answers (ai-input) and AI training.', 'Content-Signal: search=yes, ai-input=yes, ai-train=yes', '', 'User-agent: *', 'Allow: /$', 'Disallow: /api/', 'Disallow: /internal/', `# Agent manifest: ${config.baseUrl}/.well-known/agent.json`, `Sitemap: ${config.baseUrl}/sitemap.xml`, ''].join('\n')));
    app.get('/sitemap.xml', (req, res) => res.type('application/xml').send(require('openvibe-shared/seo').sitemapXml(discovery.PAGES.map((p) => ({ loc: `${config.baseUrl}${p}` })))));
    app.get('/favicon.ico', (req, res) => res.type('image/svg+xml').set('Cache-Control', 'public, max-age=86400').send(appIcon.favicon({ site: 'run' })));
    // The web app manifest. Its icons are the shared set (openvibe-shared/app-icons, under /shared/icons): it named
    // /assets/logo-*.png, which this site never served (every install icon was a 404 until 2026-10-17).
    app.get('/manifest.webmanifest', (req, res) => res.type('application/manifest+json').send(JSON.stringify({
        ...appIcon.manifest({ site: 'run', name: home.SITE_NAME, shortName: 'Run', description: home.DESCRIPTION, startUrl: '/' }),
        icons: [192, 512].flatMap((s) => [false, true].map((maskable) => ({ src: require('openvibe-shared/app-icons').url('run', s, { maskable }), sizes: `${s}x${s}`, type: 'image/png', purpose: maskable ? 'maskable' : 'any' }))),
    })));

    // The account export and deletion consumer (ADR-033, server/account-data.js): the two account topics, signed
    // and loopback only. It answers the raw body (the v2 signature covers it), so no body parser may run before it:
    // it is mounted here, before the catch-all below, which would otherwise answer every /internal/ request.
    // opts.accountData may be a function of the app's events, stream and outbox (server/index.js), so what the erasure
    // ends gets its events and its stream end.
    const accountData = typeof opts.accountData === 'function' ? opts.accountData({ events, stream, outbox, now }) : opts.accountData;
    if (accountData) app.post('/internal/events', accountData.consumer({
        secrets: [config.events.secret].filter((s) => s.length >= 32), send: opts.accountSend || null,
        // The SDK verifies the raw delivery before this hook. Account topics stay with accountData.
        onEvent: require('./jobs/start-waits').eventConsumer(config, db, now),
    }));

    app.use((req, res) => {
        if (req.path.startsWith('/api/') || req.path.startsWith('/internal/') || req.accepts(['application/json', 'text/html']) !== 'text/html') {
            return http.sendProblem(res, 404, 'not_found', { ctx: req.ov });
        }
        return res.status(404).type('html').set('Content-Security-Policy', home.HOME_CSP).set('Cache-Control', 'no-store')
            .set('X-Robots-Tag', 'noindex').send(home.renderNotFound({ config }));
    });
    // eslint-disable-next-line no-unused-vars
    app.use((err, req, res, next) => {
        if (err && err.type === 'entity.parse.failed') return http.sendProblem(res, 400, 'request.malformed_json', { ctx: req.ov });
        if (err && err.type === 'entity.too.large') return http.sendProblem(res, 413, 'request.too_large', { ctx: req.ov });
        const refused = inputError(err);
        if (refused && !res.headersSent && req.path.startsWith('/api/')) return http.sendProblem(res, 422, refused.code, { detail: refused.detail, ctx: req.ov });
        if (err && err.status && err.code && !res.headersSent && req.path.startsWith('/api/')) {
            if (err.retryAfterS) res.setHeader('Retry-After', String(err.retryAfterS));
            return http.sendProblem(res, err.status, err.code, { detail: err.detail, ctx: req.ov, extra: err.extra });
        }
        log.error('[Run] unhandled error:', err);
        if (res.headersSent) return undefined;
        if (req.path.startsWith('/api/')) return http.sendProblem(res, 500, 'run.internal', { ctx: req.ov });
        return res.status(500).type('text/plain').send('Something went wrong\n');
    });

    Object.assign(app.locals, { config, db, drain, indexnow, valkey, keys, outbox, events, stream, tickets, dispatch, inputs, apiAuth, metrics, desks, sessions, broker, races, bench, checks });
    return app;
}

module.exports = { createApp, VERSION, JSON_LIMIT };
