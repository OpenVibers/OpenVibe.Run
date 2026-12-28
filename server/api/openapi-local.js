'use strict';
/**
 * Routes Run serves before openvibe-contracts describes them: merged into GET /openapi.json (server/app.js) under the
 * contracts' own paths, which take over each one as soon as the contracts carry it. Remove an entry here once they do.
 */
const HOST = {
    type: 'object',
    additionalProperties: false,
    required: ['name', 'class', 'free', 'hour_nano', 'price'],
    properties: {
        name: { type: 'string', description: 'A name to show: your own machine\'s name, or "OpenVibe machine" / "Community computer".' },
        class: { enum: ['own', 'official', 'shared'] },
        machine: { type: 'string', pattern: '^dev_[0-9A-HJKMNP-TV-Z]{26}$', description: 'Your own machines only: the id POST /api/v1/sessions takes as `machine`.' },
        free: { type: 'boolean', description: 'Whether it has room for one more of this kind now.' },
        hour_nano: { type: 'string', pattern: '^[0-9]{1,18}$', description: 'The most an hour costs you there, in whole nano-USD: the unit of POST /api/v1/sessions?approved_hour_nano=. On OpenVibe\'s machines it is today\'s price; the price you were locked at, if lower, or a free start while paying is not open to you yet, is what you are charged. "0" is free.' },
        price: { type: 'string', description: 'The same price in words, e.g. "up to $0.10 an hour" or "free".' },
    },
};

const PATHS = {
    '/api/v1/me/desk-hosts': {
        get: {
            operationId: 'get_api_v1_me_desk_hosts',
            summary: 'The machines that would lend you a desk now, and what an hour costs you on each.',
            description: 'Read before a start: the hosts a new session of this kind from you would go to now, by the same rules as POST '
                + '/api/v1/sessions (your own machines lending that kind, official hosts, community hosts only if you chose them), each with '
                + 'its hour price, and whether a priced start can be paid now. Your own sign-in, or a first-party service holding '
                + 'run.session.create and naming you in X-OV-Subject; a service naming nobody gets 403. Reading holds and changes nothing, '
                + 'at Billing neither: it reads the public price book, never your own price (whose first read sets your price-lock day).',
            tags: ['run.session'],
            'x-openvibe-capabilities': ['run.session.create'],
            security: [{ openvibeToken: ['run.session.create'] }],
            parameters: [{ name: 'kind', in: 'query', required: false, schema: { enum: ['browser', 'desktop'], default: 'browser' } }],
            responses: {
                200: {
                    description: 'The hosts and whether paying is open.',
                    content: { 'application/json': { schema: {
                        type: 'object', additionalProperties: false, required: ['kind', 'hosts', 'payments'],
                        properties: {
                            kind: { enum: ['browser', 'desktop'] },
                            hosts: { type: 'array', items: HOST },
                            payments: { type: 'object', additionalProperties: false, required: ['open', 'detail'], properties: {
                                open: { type: 'boolean', description: 'Whether Billing takes the hold of a start on a machine that charges now: false while it is frozen or could not be read.' },
                                detail: { type: ['string', 'null'], description: 'Why not, as Run would say it; null when open.' },
                            } },
                        },
                    } } },
                },
                401: { description: 'Not signed in.' },
                403: { description: 'A service naming nobody, or without run.session.create.' },
                422: { description: 'kind is not browser or desktop.' },
                503: { description: 'Bot, which knows the machines, did not answer one of its two lists (this kind and the other, which a name check needs). Try again.' },
            },
        },
    },
};

module.exports = { PATHS };
