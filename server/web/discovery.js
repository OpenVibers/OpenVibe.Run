'use strict';
/**
 * What openvibe.run tells crawlers about itself: /llms.txt and /llms-full.txt (openvibe-shared/seo) and the
 * IndexNow notifier. Only public pages and API references are listed — never a private job, stream or admin page.
 */
const seo = require('openvibe-shared/seo');
const home = require('./home');
const descriptor = require('../agent-descriptor');

const MAX_BYTES = 512 * 1024;
const REPO = 'https://github.com/OpenVibers/OpenVibe.Run';
const NODE_REPO = 'https://github.com/OpenVibers/OpenVibe.Link';

// The public pages, in the order the sitemap lists them.
const PAGES = ['/', '/workflows', '/updates', '/terms', '/privacy', '/dmca'];

function sections(base) {
    return {
        main: [
            { title: 'Pages', links: [
                { title: 'OpenVibe.Run', url: `${base}/`, note: 'what a job is, how it runs, and the API in brief' },
                { title: 'Workflows', url: `${base}/workflows`, note: 'the agent workflows Run lists, whether each runs here now and what it needs, how it is billed, the call that starts it and its play document' },
            ] },
            { title: 'For AI agents', links: [
                { title: 'Run API reference', url: descriptor.docs, html: true },
                { title: 'Run OpenAPI document', url: `${base}${descriptor.openapi}` },
                { title: 'Run agent descriptor', url: `${base}/.well-known/agent.json` },
            ] },
        ],
        optional: [
            { title: 'What shipped', url: `${base}/updates`, note: 'every change deployed, newest first' },
            { title: 'Terms', url: `${base}/terms`, html: true },
            { title: 'Privacy', url: `${base}/privacy`, html: true },
            { title: 'DMCA', url: `${base}/dmca`, html: true },
            { title: 'OpenVibe.Run on GitHub', url: REPO, note: 'the source and the README: the job API, its states and its capabilities' },
            { title: 'OpenVibe Link', url: NODE_REPO, note: 'pair your own machine to run jobs' },
        ],
    };
}

function commandLine(base) {
    return `## Command line

Public Run JSON and Markdown with curl and jq:

\`\`\`sh
curl -fsS "${base}/openapi.json" | jq '.paths | keys | length'
curl -fsS "${base}/.well-known/agent.json" | jq '{name, api, openapi}'
curl -fsS "${base}/index.md" | head -20
\`\`\``;
}

function llmsTxt(config) {
    const { main, optional } = sections(config.baseUrl);
    const llms = seo.llmsTxt({ name: home.SITE_NAME, summary: home.DESCRIPTION, markdown: true, base: config.baseUrl, sections: main, optional });
    return llms.includes('\n## Optional\n')
        ? llms.replace('\n## Optional\n', `\n${commandLine(config.baseUrl)}\n## Optional\n`)
        : `${llms}\n${commandLine(config.baseUrl)}`;
}

function llmsFull(config) {
    const page = home.renderHome({ config });
    const main = /<main id="main">([\s\S]*)<\/main>/.exec(page);
    return seo.llmsFull({
        site: home.SITE_NAME,
        summary: home.DESCRIPTION,
        base: config.baseUrl,
        maxBytes: MAX_BYTES,
        sections: [{ title: 'Pages', pages: [{ title: home.SITE_NAME, url: '/', html: main ? main[1] : '' }] }],
    });
}

/**
 * Tells search engines the public pages changed (once at boot; a deploy is what changes them). Sends only
 * when IndexNow is enabled, i.e. INDEXNOW_KEY is set; returns whether anything was queued. Never throws.
 */
function notify(indexnow, config) {
    try {
        if (!indexnow || !indexnow.enabled) return false;
        return indexnow.pingSoon([...PAGES, '/llms.txt', '/sitemap.xml'].map((p) => `${config.baseUrl}${p}`)) > 0;
    } catch (err) {
        console.warn('[IndexNow] notify failed:', err.message);
        return false;
    }
}

module.exports = { llmsTxt, llmsFull, notify, sections, commandLine, MAX_BYTES, PAGES };
