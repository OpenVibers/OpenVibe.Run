'use strict';
// M6-1: the home title leads with the searched words and carries the brand
// suffix (mirroring the hero), the one DESCRIPTION serves every snippet
// variant, and the JSON-LD carries the WebSite entity beside the FAQPage.
delete process.env.NODE_USE_ENV_PROXY;
process.env.NO_PROXY = '127.0.0.1,localhost';
const assert = require('assert');
const { renderHome, renderUpdates, DESCRIPTION } = require('../server/web/home');

const decode = (s) => s.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'");
const titleOf = (html) => decode((html.match(/<title>([^<]*)<\/title>/) || [])[1] || '');
const metaOf = (html, name) => decode((html.match(new RegExp(`<meta (?:name|property)="${name}" content="([^"]*)"`)) || [])[1] || '');
const config = { baseUrl: 'https://openvibe.run' };

const home = renderHome({ config });
assert.strictEqual(titleOf(home), 'Run jobs on your own machine · OpenVibe.Run', 'home title is searched-words first with the brand suffix');
assert.ok(titleOf(home).length <= 60, `home title too long (${titleOf(home).length})`);
assert.strictEqual(metaOf(home, 'og:title'), titleOf(home), 'og:title matches');
assert.strictEqual(metaOf(home, 'twitter:title'), titleOf(home), 'twitter:title matches');
assert.strictEqual(metaOf(home, 'description'), DESCRIPTION, 'meta description is the shared DESCRIPTION');
assert.strictEqual(metaOf(home, 'og:description'), DESCRIPTION, 'og:description matches');
assert.strictEqual(metaOf(home, 'twitter:description'), DESCRIPTION, 'twitter:description matches');
assert.ok(DESCRIPTION.length <= 160, `description too long (${DESCRIPTION.length})`);
const ld = [...home.matchAll(/<script type="application\/ld\+json">(.*?)<\/script>/gs)].map((m) => m[1]);
assert.ok(ld.some((s) => s.includes('"WebSite"') && s.includes(DESCRIPTION)), 'JSON-LD carries WebSite with the shared description');

const updates = renderUpdates({ config });
assert.strictEqual(titleOf(updates), 'What shipped on OpenVibe.Run', 'updates title unchanged');
assert.ok(metaOf(updates, 'description').length <= 160, 'updates description fits 160');

console.log('seo-titles: ok');
