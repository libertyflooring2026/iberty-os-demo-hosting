'use strict';
/**
 * Registers every Liberty AI tool with the registry. Adding a new module's
 * tools is a one-line change here — the chat loop never needs editing.
 */
const registry = require('./registry');

[
  './knowledgeTools',
  './realtorTools',
  './sellerSolutionsTools',
  './clientTools',
  './quoteJobTools',
  './calendarTools',
  './sampleTools',
  './serviceAreaTools',
  './driveTimeTools',
  './chatMemoryTools',
  './productTools',
  './outreachTools',
  './writeTools',
].forEach(function (m) {
  try { registry.register(require(m).tools); }
  catch (e) { require('../../logger').warn('tool module failed to load', { module: m, msg: e && e.message }); }
});

// Liberty AI Skills (web research, licensed data, …) plug in here — see ../skills.
try { require('../skills').registerAll(registry); }
catch (e) { require('../../logger').warn('skills failed to load', { msg: e && e.message }); }

module.exports = registry;
