'use strict';
// What openvibe.run tells an agent about itself (openvibe-shared/agent-layer): /.well-known/agent.json.
// Run serves the API and OpenAPI document; OpenVibe.Services publishes its human API reference.
module.exports = {
    id: 'run',
    name: 'OpenVibe.Run',
    purpose: 'Run jobs on your own machine or on a node that can: one API and a project token; Run places the job, streams its output and meters it per second.',
    home: 'https://openvibe.run',
    site: 'openvibe.run',
    api: '/api/v1',
    openapi: '/openapi.json',
    docs: 'https://openvibe.services/docs/api/run',
    policy: {
        auth: ['none', 'Network service token (Bearer, per project)'],
    },
};
