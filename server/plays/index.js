'use strict';

/**
 * The plays Run lists (GET /api/v1/plays and /workflows): the race, then each creation workflow that passes review
 * (server/plays/create.js).
 */
const race = require('./race');
const create = require('./create');

const plays = () => [...race.plays(), ...create.listed().map((w) => w.play)];

module.exports = { plays };
