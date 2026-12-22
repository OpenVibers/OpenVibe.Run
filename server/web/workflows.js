'use strict';

/**
 * /workflows: the public catalogue of the agent workflows Run actually runs (plan new 337, Q18). Every card is built
 * from the plays Run lists (server/plays: GET /api/v1/plays answers the same agents.play@1 documents), so a workflow
 * appears here only when Run can run it, at the version it runs. Each card says how it is priced (from the numbers the
 * race service enforces, never an estimate), the API call that starts it with the token and capability it needs, and
 * the versioned play document itself.
 *
 *   renderWorkflows({ config })   the whole document
 *   catalogue()                   the cards' data, one per listed play
 */
const shell = require('openvibe-shared/shell');
const showcase = require('openvibe-shared/showcase');
const appIcon = require('openvibe-shared/app-icon');
const ovServe = require('openvibe-shared/serve');
const home = require('./home');
const plays = require('../plays/race');
const races = require('../races/service');

const esc = showcase.esc;
const TITLE = 'Workflows you can run';
const DESCRIPTION = 'The agent workflows OpenVibe.Run runs today: what each does, how it is priced, the API call that starts it, '
    + 'and its versioned play document.';

const minutes = (ms) => {
    const m = ms / 60000;
    return Number.isInteger(m) ? `${m} minute${m === 1 ? '' : 's'}` : `${Math.round(ms / 1000)} seconds`;
};

/** What Run knows about running each play it lists: how it is priced and the call that starts it. */
const RUNS = {
    [plays.PLAY_ID]: (base) => ({
        price: `Each side runs on a ${plays.MACHINE_CLASS} machine and is billed for the seconds it runs, measured by the `
            + `machine's link. A race runs at most the wall time you give it (${minutes(races.DEFAULT_LIMITS.wall_ms)} in all `
            + 'if you give none), shared evenly by its sides, so more sides never cost more time.',
        offers: `${base}/api/v1/compute/offers?kind=${plays.MACHINE_CLASS}`,
        start: {
            route: 'POST /api/v1/races',
            who: 'An OpenVibe service, for one person: a service token with run.job.submit, naming the person and their '
                + 'project. Only that person sees the race and picks the winner.',
            code: `curl -X POST ${base}/api/v1/races \\
  -H "Authorization: Bearer $SERVICE_TOKEN" \\
  -H "X-OV-Subject: $PERSON_ID" -H "X-OV-Project: $PROJECT_ID" \\
  -H "Content-Type: application/json" \\
  -d '{"prompt":"Write a haiku about rain","kind":"chat","matchmaker":true,
       "budget":{"wall_ms":${races.DEFAULT_LIMITS.wall_ms}}}'`,
        },
    }),
};

/** catalogue(base) → [{ play, price, offers, start }]: one card per play Run lists and knows how to start. */
function catalogue(base) {
    return plays.plays().filter((p) => RUNS[p.id]).map((play) => ({ play, ...RUNS[play.id](base) }));
}

function roleText(play) {
    const n = play.roles.length;
    const blind = play.blind ? ', and none sees another\'s work until the end' : '';
    return `${n > 1 ? `Up to ${n}` : 'One'}: ${play.roles.map((r) => r.name || r.id).join(', ')}${blind}.`;
}

function phaseText(play) {
    return (play.phases || []).map((ph) => `${ph.name || ph.id}: ${ph.roles.length > 1 && ph.parallel ? 'all at once' : 'in turn'}`).join('; ')
        + '.';
}

const STOPS = { person: 'When a person picks the best answer. Then the names are shown.' };

function card({ play, price, offers, start }, base) {
    const listCode = `curl ${base}/api/v1/plays -H "Authorization: Bearer $PROJECT_TOKEN"`;
    return showcase.features({
        id: play.id,
        title: play.name,
        lede: `${play.summary} Version ${play.version}.`,
        items: [
            { title: 'Who works on it', text: roleText(play) },
            { title: 'How it runs', text: phaseText(play) },
            { title: 'When it ends', text: STOPS[play.stop.when] || `When the ${play.stop.when} says so.` },
            // The card opens the live hourly offers for the machine the sides run on: the price per hour right now.
            { title: 'Price', text: `${price} Open for the price per hour now.`, href: offers },
        ],
    }) + showcase.code({
        title: `Start a ${play.name.toLowerCase()} with the API`,
        lede: `${start.route}. ${start.who}`,
        samples: [
            { label: 'Start it (curl)', lang: 'bash', code: start.code },
            { label: 'List the plays (curl)', lang: 'bash', code: listCode },
        ],
    }) + showcase.code({
        title: `The ${play.name.toLowerCase()} play, version ${play.version}`,
        lede: 'The same agents.play@1 document GET /api/v1/plays answers to a project token with run.job.list.',
        samples: [{ label: `${play.id} v${play.version} · agents.play@1`, lang: 'json', code: JSON.stringify(play, null, 2) }],
    });
}

function renderWorkflows({ config }) {
    const base = String(config.baseUrl);
    const links = home.NAV_LINKS;
    const cards = catalogue(base);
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
            lede: 'Each one is a play: agents with set roles, steps and a stop rule. This list is read from what Run runs, '
                + 'so every workflow here works today, at the version shown.',
            actions: cards.map((c) => ({ label: c.play.name, href: `#${c.play.id}` })),
        })}${cards.map((c) => card(c, base)).join('')}</main>`,
    });
}

module.exports = { renderWorkflows, catalogue, TITLE, DESCRIPTION };
