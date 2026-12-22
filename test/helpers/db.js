'use strict';
/**
 * A migrated database for one test run: the SDK's createTestDb (openvibe-sdk/testing).
 *
 *   store 'pglite' (the default): real PostgreSQL in-process. The first test file migrates and saves the result; every
 *     later one loads that snapshot, so a file no longer runs every migration again.
 *   store 'pg' (RUN_TEST_STORE=pg for every file): the production-shaped containers (openvibe-sdk scripts/test-services.sh up),
 *     with roles and a schema of the run's own.
 */
const { createTestDb, pgAvailable } = require('openvibe-sdk/testing');
const { MIGRATIONS } = require('../../server/db');

const testDb = ({ store = process.env.RUN_TEST_STORE || 'pglite', max = 4 } = {}) =>
    createTestDb({ migrations: MIGRATIONS, service: 'run', store, max });

module.exports = { testDb, pgAvailable };
