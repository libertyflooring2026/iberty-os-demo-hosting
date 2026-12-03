'use strict';
/**
 * Where the receivables ledger reads the facts it does not own:
 *   payments  — Payrilla card/ACH payments and payments the team records by hand (checks, cash, wires), keyed by their id
 *   jobs / quotes / clients — the shared records the app syncs (sync_*.json)
 *   downClients — the $100 Down list (closing date of the home sale)
 * The ledger never writes to any of these. Tests replace them with set().
 */
let custom = null;

function defaults() {
  return {
    payments: function () { try { return require('../payrilla').all(); } catch (e) { return []; } },
    jobs: function () { try { return require('../data/syncStore').liveRecords('jobs'); } catch (e) { return []; } },
    quotes: function () { try { return require('../data/syncStore').liveRecords('quotes'); } catch (e) { return []; } },
    clients: function () { try { return require('../data/syncStore').liveRecords('clients'); } catch (e) { return []; } },
    downClients: function () { try { return require('../downClients/downClientStore').list({}).clients; } catch (e) { return []; } },
    signedSnapshot: function (token) { try { return token ? require('../quoteShare').signedOptions(token) : null; } catch (e) { return null; } },
  };
}

/** One consistent read of everything, indexed by id. */
function snapshot() {
  const s = Object.assign(defaults(), custom || {});
  const idx = function (arr, k) { const o = {}; (Array.isArray(arr) ? arr : []).forEach(function (r) { if (r && r[k] != null) o[String(r[k])] = r; }); return o; };
  const down = {};
  const downUnlinked = [];
  // one entry can hold several jobs (a client who bought more than one job on the program): each job finds the entry
  (s.downClients() || []).forEach(function (d) {
    const ids = d ? (Array.isArray(d.jobIds) && d.jobIds.length ? d.jobIds : (d.jobId ? [d.jobId] : [])) : [];
    if (ids.length) ids.forEach(function (j) { down[String(j)] = d; }); else if (d) downUnlinked.push(d);
  });
  return {
    payments: idx(s.payments(), 'id'),
    jobs: idx(s.jobs(), 'jobId'),
    quotes: idx(s.quotes(), 'quoteId'),
    clients: idx(s.clients(), 'clientId'),
    downByJob: down,
    downUnlinked: downUnlinked,   // on the $100 Down list but not linked to a job: shown as not verified, never in verified AR
    signedSnapshot: s.signedSnapshot,
  };
}

function set(overrides) { custom = overrides || null; }

/** Calendar events (read only when needed: e.g. which installs were marked complete). */
function events() {
  if (custom && typeof custom.events === 'function') return custom.events() || [];
  try { return require('../data/syncStore').liveRecords('events'); } catch (e) { return []; }
}

module.exports = { snapshot, set, events };
