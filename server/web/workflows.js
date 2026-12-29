'use strict';

/**
 * /workflows: the public catalogue of the agent workflows Run lists (plan new 337, Q18). Every card is built from the
 * plays Run lists (server/plays: GET /api/v1/plays answers the same agents.play@1 documents), at the version it runs:
 * the race, and each creation workflow that passed review (server/plays/create.js), whose card also shows its form,
 * model, tools and destination from its agents.blueprint@1.
 * A listed play is not a promise that it runs here: each card reads this deployment's own state (the job loop, the
 * dispatcher that sends its class to a machine, the race matchmaker) and says whether it runs now, what it needs,
 * and offers a start call only when one would run, shaped so this deployment accepts it. The price is not Run's to
 * state: the seconds are metered by the machine's link and charged by OpenVibe.Billing, so the card says how it is
 * billed and that the amount is not given here, never a provider's rental quote standing in for it.
 *
 *   renderWorkflows({ config, dispatch })   the whole document
 *   catalogue(base, { config, dispatch })   the cards' data, one per listed play
 *   availability({ config, dispatch })      { runs, reasons, pairing } for the race
 */
const shell = require('openvibe-shared/shell');
const showcase = require('openvibe-shared/showcase');
const appIcon = require('openvibe-shared/app-icon');
const ovServe = require('openvibe-shared/serve');
const home = require('./home');
const plays = require('../plays/race');
const listedPlays = require('../plays').plays;
const create = require('../plays/create');
const starts = require('../plays/start');
const blueprints = require('openvibe-sdk/agents/blueprint');
const races = require('../races/service');
const matchmaker = require('../races/matchmaker');

const TITLE = 'Workflows you can run';
const DESCRIPTION = 'The agent workflows OpenVibe.Run lists: what each does, whether it runs here now and what it needs, '
    + 'how it is billed, the API call that starts it, and its versioned play document.';

const minutes = (ms) => {
    const m = ms / 60000;
    return Number.isInteger(m) ? `${m} minute${m === 1 ? '' : 's'}` : `${Math.round(ms / 1000)} seconds`;
};

/**
 * Whether this deployment can run a race now, read from its own state, never assumed. `runs` needs the job loop on
 * (RUN_JOBS) and a dispatcher that can send a linux job to a machine (Bot, which needs Run's Network client); without
 * either a race is accepted and its sides wait queued until they expire. `pairing` is whether `matchmaker: true`
 * can pick the entrants (RUN_RACE_ENTRANTS); without it a caller must name them.
 */
function availability({ config, dispatch } = {}) {
    const reasons = [];
    if (!config || !config.jobs || !config.jobs.enabled) reasons.push('the job loop is off on this deployment');
    const places = dispatch && typeof dispatch.places === 'function' ? dispatch.places(plays.MACHINE_CLASS) : false;
    if (!places) reasons.push(`no dispatcher can send a ${plays.MACHINE_CLASS} job to a machine here`);
    let pairing = true;
    try { matchmaker.pair({ entrants: (config && config.races && config.races.entrants) || [], random: () => 0 }); } catch { pairing = false; }
    return { runs: reasons.length === 0, reasons, pairing };
}

const SAMPLE_PROMPT = 'Write a haiku about rain';

/** The start call this deployment accepts: the matchmaker when it can pair, else the caller's own entrants. */
function startSample(base, { pairing }) {
    const wall = races.DEFAULT_LIMITS.wall_ms;
    const headers = `  -H "Authorization: Bearer $SERVICE_TOKEN" \\
  -H "X-OV-Subject: $PERSON_ID" -H "X-OV-Project: $PROJECT_ID" \\
  -H "Content-Type: application/json"`;
    if (pairing) {
        const body = { prompt: SAMPLE_PROMPT, kind: 'chat', matchmaker: true, budget: { wall_ms: wall } };
        return { body, code: `curl -X POST ${base}/api/v1/races \\\n${headers} \\\n  -d '${JSON.stringify(body)}'` };
    }
    // No matchmaker here: the caller names two entrants (bench.entrant@1 ids) of different model families.
    const body = { prompt: SAMPLE_PROMPT, kind: 'chat', entrants: ['$ENTRANT_A', '$ENTRANT_B'], budget: { wall_ms: wall } };
    return {
        body,
        code: `jq -n --arg a "$ENTRANT_A" --arg b "$ENTRANT_B" \\
  '{prompt: "${SAMPLE_PROMPT}", kind: "chat", entrants: [$a, $b], budget: {wall_ms: ${wall}}}' |
curl -X POST ${base}/api/v1/races \\\n${headers} \\\n  --data-binary @-`,
    };
}

/** What Run knows about running each play it lists: its state here, what it needs, how it is billed, how to start it. */
const RUNS = {
    [plays.PLAY_ID]: (base, state) => ({
        state,
        status: state.runs
            ? `Can run on this deployment now: its job loop is on and it can send a ${plays.MACHINE_CLASS} job to a machine.`
            : `Not available on this deployment now: ${state.reasons.join('; ')}. A race started here would wait queued and expire without running.`,
        needs: [
            'An OpenVibe service acting for one person: a service token with run.job.submit, naming the person and their project. Only that person sees the race and picks the winner.',
            `A ${plays.MACHINE_CLASS} machine online for each side; until one is, a side waits queued and then expires unplaced.`,
            state.pairing
                ? 'Entrants: ask for matchmaker: true, or name 2 to 4 bench.entrant ids yourself.'
                : 'Entrants: the matchmaker is not set up here, so name 2 to 4 bench.entrant ids yourself, of different model families.',
        ],
        price: `Each side runs on a ${plays.MACHINE_CLASS} machine and is billed for the seconds it runs, measured by the `
            + 'machine\'s link and charged by OpenVibe.Billing. Run does not set that rate and cannot state it, so no amount '
            + `or currency is given here. A race runs at most the wall time you give it `
            + `(${minutes(races.DEFAULT_LIMITS.wall_ms)} in all if you give none), shared evenly by its sides, so more sides `
            + 'never run longer.',
        start: state.runs ? { route: 'POST /api/v1/races', ...startSample(base, state) } : null,
    }),
};

const RUNGS = { machine: 'your own machine', plan: 'your plan', key: 'your own key', allowance: 'the free allowance', credits: 'credits' };
const INPUT_WORDS = { text: 'words', number: 'a number', boolean: 'yes or no', url: 'an https link' };

/** A creation workflow's start call: its form as jq arguments (a choice at its default), sent as the route accepts it. */
function creationSample(base, { play, blueprint }) {
    const vars = blueprint.inputs.filter((i) => i.type !== 'choice').map((i) => `--arg ${i.id} "$${i.id.toUpperCase()}"`).join(' ');
    const fields = blueprint.inputs.map((i) => `${i.id}: ${i.type === 'choice' ? JSON.stringify(i.default || i.choices[0]) : `$${i.id}`}`);
    return {
        route: `POST /api/v1/workflows/${play.id}/runs`,
        code: [
            `jq -n ${vars} \\`,
            `  '{inputs: {${fields.join(', ')}}}' |`,
            `curl -X POST ${base}/api/v1/workflows/${play.id}/runs \\`,
            '  -H "Authorization: Bearer $SERVICE_TOKEN" \\',
            '  -H "X-OV-Subject: $PERSON_ID" -H "X-OV-Project: $PROJECT_ID" \\',
            '  -H "Idempotency-Key: $ONE_KEY_PER_START" -H "Content-Type: application/json" \\',
            '  --data-binary @-',
        ].join('\n'),
    };
}

/**
 * A creation workflow's card: its form, model, tools and destination, read from its blueprint. The start call shows
 * only when this deployment starts workflows (RUN_WORKFLOW_STARTS) and can send the Writer's linux job to a machine.
 */
function creationRun(workflow, base, state, config) {
    const { blueprint, destination } = workflow;
    const { role } = starts.writerOf(workflow);
    const b = blueprint.brain;
    const notes = new Map(blueprint.hands.tools.map((t) => [t.tool, t.note]));
    const tools = blueprints.asks(blueprint, { describe: (tool) => notes.get(tool) })
        .filter((a) => a.part === 'hands').map((a) => `${a.words[0].toUpperCase()}${a.words.slice(1)}.`);
    const said = (t) => `${t[0].toLowerCase()}${t.slice(1)}`.replace(/\.$/, '');
    const fields = blueprint.inputs.map((i) => `${i.label}${i.required ? '' : ' (optional)'}: `
        + `${i.type === 'choice' ? `one of ${i.choices.join(', ')}${i.default ? `; ${i.default} if you leave it` : ''}` : i.help ? said(i.help) : INPUT_WORDS[i.type] || i.type}.`);
    const on = starts.open(config);
    const status = !on ? 'Not open to start yet: starting workflows is off on this deployment.'
        : state.runs ? `Can start on this deployment now: your form starts the ${role.name.toLowerCase()}'s run on a ${plays.MACHINE_CLASS} machine.`
            : `Not available on this deployment now: ${state.reasons.join('; ')}. A run started here would wait queued and expire without running.`;
    return {
        status,
        needs: [`An OpenVibe service acting for one person: a service token with run.job.submit, naming the person and their project. ${destination.needs}`],
        extra: [
            { title: 'What you fill in', text: fields.join(' ') },
            { title: 'Model', text: `${b.pick === 'exact' ? b.model : `The cheapest ${b.size ? `${b.size}-size ` : ''}model that can do it`}; a model you pick yourself always wins.` },
            { title: 'Tools', text: tools.join(' ') },
            { title: 'Where it goes', text: `${destination.name}. ${destination.lands}` },
            { title: 'How it got listed', text: 'It passed the review every workflow passes before Run lists it, whoever wrote it: a form, a model, '
                + 'a check by a model of another family against a written bar, and a tool that asks you before it writes to your site.' },
        ],
        price: `Each step is billed for the model it uses, on the first of these it may use: ${(b.rungs || []).map((r) => RUNGS[r]).join(', ')}. `
            + 'Run does not set those rates, so no amount is given here. Its blueprint sets the most one run may spend '
            + '(rules.budget in the document below).',
        start: on && state.runs ? creationSample(base, workflow) : null,
        blueprint,
    };
}

/** catalogue(base, { config, dispatch }) → [{ play, state, status, needs, price, start }]: one card per listed play. */
function catalogue(base, deps = {}) {
    const state = availability(deps);
    const made = new Map(create.listed().map((w) => [w.play.id, w]));
    return listedPlays().filter((p) => RUNS[p.id] || made.has(p.id))
        .map((play) => ({ play, ...(RUNS[play.id] ? RUNS[play.id](base, state) : creationRun(made.get(play.id), base, state, deps.config)) }));
}

function roleText(play) {
    const n = play.roles.length;
    const blind = play.blind ? ', and none sees another\'s work until the end' : '';
    return `${n > 1 ? (play.blind ? `Up to ${n}` : `${n} roles`) : 'One'}: ${play.roles.map((r) => r.name || r.id).join(', ')}${blind}.`;
}

const roleName = (play, id) => `the ${((play.roles.find((r) => r.id === id) || {}).name || id).toLowerCase()}`;

function phaseText(play) {
    return (play.phases || []).map((ph) => `${ph.name || ph.id}: ${ph.roles.length > 1 && ph.parallel ? 'all at once' : ph.roles.length === 1 ? roleName(play, ph.roles[0]) : 'in turn'}`).join('; ')
        + '.';
}

const STOPS = {
    person: 'When a person picks the best answer. Then the names are shown.',
    done: 'When the last step ends.',
    passes: 'When the checks pass.',
};
const checkText = (play) => (play.checks || []).map((c) => `${roleName(play, c.by)} checks ${roleName(play, c.of)} against this bar: ${c.bar ? `${c.bar[0].toLowerCase()}${c.bar.slice(1)}` : 'none given'}`)
    .map((t) => `${t[0].toUpperCase()}${t.slice(1)}`).join(' ');

function card({ play, status, needs, price, start, extra = [], blueprint = null }, base) {
    const listCode = `curl ${base}/api/v1/plays -H "Authorization: Bearer $PROJECT_TOKEN"`;
    return showcase.features({
        id: play.id,
        title: play.name,
        lede: `${play.summary} Version ${play.version}.`,
        items: [
            { title: 'Here now', text: status },
            { title: 'What it needs', text: needs.join(' ') },
            ...extra,
            { title: 'Who works on it', text: roleText(play) },
            { title: 'How it runs', text: phaseText(play) },
            ...((play.checks || []).length ? [{ title: 'Who checks it', text: checkText(play) }] : []),
            { title: 'When it ends', text: STOPS[play.stop.when] || `When the ${play.stop.when} says so.` },
            { title: 'How it is billed', text: price },
        ],
    }) + (start ? showcase.code({
        title: `Start a ${play.name.toLowerCase()} with the API`,
        lede: `${start.route}. ${needs[0]}`,
        samples: [{ label: 'Start it (curl)', lang: 'bash', code: start.code }],
    }) : '') + showcase.code({
        title: `The ${play.name.toLowerCase()} play, version ${play.version}`,
        lede: 'The same agents.play@1 document GET /api/v1/plays answers to a project token with run.job.list'
            + (blueprint ? ', and the agents.blueprint@1 one of its roles runs.' : '.'),
        samples: [
            { label: 'List the plays (curl)', lang: 'bash', code: listCode },
            { label: `${play.id} v${play.version} · agents.play@1`, lang: 'json', code: JSON.stringify(play, null, 2) },
            ...(blueprint ? [{ label: `${blueprints.ref(blueprint)} · agents.blueprint@1`, lang: 'json', code: JSON.stringify(blueprint, null, 2) }] : []),
        ],
    });
}

function renderWorkflows({ config, dispatch = null }) {
    const base = String(config.baseUrl);
    const links = home.NAV_LINKS;
    const cards = catalogue(base, { config, dispatch });
    return shell.page({
        name: home.SITE_NAME, service: 'run', lang: 'en',
        title: `${TITLE} · ${home.SITE_NAME}`,
        siteName: home.SITE_NAME, description: DESCRIPTION, summary: DESCRIPTION,
        canonical: `${base}/workflows`, robots: 'index, follow',
        agentLayer: true, llms: `${base}/llms.txt`,
        navbar: { service: 'run', apiBase: 'https://openvibe.network', ...home.NAV_SESSION, links, history: { type: 'page', title: home.SITE_NAME } },
        footer: home.FOOTER, home: '/', navLinks: links,
        head: [appIcon.headTags({ site: 'run' }), '<link rel="manifest" href="/manifest.webmanifest">',
            `<link rel="apple-touch-icon" href="${require('openvibe-shared/app-icons').url('run', 192)}">`,
            `<link rel="stylesheet" href="${ovServe.url(showcase.STYLESHEET)}">`].join('\n'),
        body: `<div id="navbar-mount"></div>\n<main id="main">${showcase.hero({
            title: 'Workflows', accent: 'you can run', visual: false,
            lede: 'Each one is a play: agents with set roles, steps and a stop rule, at the version Run lists. Each card says '
                + 'whether it runs on this deployment now, what it needs and how it is billed.',
            actions: cards.map((c) => ({ label: c.play.name, href: `#${c.play.id}` })),
        })}${cards.map((c) => card(c, base)).join('')}</main>`,
    });
}

module.exports = { renderWorkflows, catalogue, availability, TITLE, DESCRIPTION };
