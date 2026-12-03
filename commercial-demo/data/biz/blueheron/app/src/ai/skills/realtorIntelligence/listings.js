'use strict';
/**
 * Realtor Intelligence — ACTIVE LISTINGS, compared against Blue Heron's service area.
 *
 * Listings are DYNAMIC, so they are kept only briefly (config.intel.listingsTtlMs,
 * 24 hours by default) and always reported with when they were checked.
 *
 * Where the listings come from is a swappable PROVIDER (config.listings.provider):
 *   'web'  — best effort from official/public pages. NOT an MLS feed: it can miss
 *            listings, so every count from it is "approximately / at least".
 *   'none' — never looks listings up.
 * A licensed listing-data source is added by writing one more provider below with
 * the same return shape; nothing else in the skill changes.
 *
 * Provider contract:
 *   fetch(subject, hints) -> { ok, listings: [{ address, sourceUrl }], statedCount: { value, sourceUrl } | null,
 *                              sources: [{ url, title }] }  |  { ok: false, reason, message }
 */
const config = require('../../../config');
const web = require('../../research/webResearch');
const intel = require('../../research/intelStore');
const serviceArea = require('../../../serviceArea/serviceArea');
const date = require('../../tools/dateService');
const profile = require('./profile');

const SKILL = profile.SKILL;
const SECTION = 'listings';
const MAX_LISTINGS = 40;

function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return ''; } }

// "123 Main St, Wilmington, NC 28401" -> { city: 'Durham', state: 'NC', zip: '28105' }
function parseAddress(s) {
  s = String(s == null ? '' : s).trim();
  const zip = (s.match(/\b(\d{5})(?:-\d{4})?\s*$/) || [])[1] || '';
  const m = s.match(/,\s*([^,]+?),?\s+([A-Za-z]{2})\.?\s*(?:\d{5}(?:-\d{4})?)?\s*$/);
  return { city: m ? m[1].trim() : '', state: m ? m[2].toUpperCase() : '', zip: zip };
}

// ---- providers ------------------------------------------------------------
const PROVIDERS = {
  none: {
    label: 'no listing source connected',
    fetch: function () { return Promise.resolve({ ok: false, reason: 'no_listing_source', message: 'No listing data source is connected to Liberty AI.' }); },
  },

  web: {
    label: 'public web pages (best effort — not an MLS feed)',
    fetch: async function (subject, hints) {
      const context = subject.context.slice();
      if (hints.officialWebsite) context.push('Their official website / profile: ' + hints.officialWebsite);
      if (hints.brokerage && !subject.agency) context.push('Brokerage found earlier: ' + hints.brokerage);
      const r = await web.research({
        task: 'Find the homes this real estate agent CURRENTLY has listed for sale (active listings where they are the listing agent).',
        subject: subject.name + ' — real estate agent' + ((subject.agency || hints.brokerage) ? ' with ' + (subject.agency || hints.brokerage) : '') + ' in or near ' + (subject.city || (config.research.homeCity + ', ' + config.research.homeRegion)),
        context: context,
        maxSearches: 4,
        fields: [
          { key: 'active_listing', multi: true, maxChars: 160, description: 'ONE currently active for-sale listing where this agent is the listing agent, written as the full address: "123 Main St, City, ST 12345". One per entry.' },
          { key: 'stated_active_count', maxChars: 12, description: 'The number of active listings — ONLY if a page explicitly states a count for this agent (e.g. "7 active listings"). Digits only.' },
        ],
        rules: [
          'Only listings a page shows as active / for sale right now. Do NOT include sold, pending, under-contract, closed or rental listings.',
          'Prefer the agent\'s own website and their brokerage profile page. Use a large listing site only if it clearly shows this agent\'s active listings.',
          'If you can only find sold history, or cannot tell which listings are active, report no listings. Never estimate a count.',
        ],
      });
      if (!r.ok) return { ok: false, reason: r.error, message: r.message };
      if (r.matchConfidence === 'low' || r.matchConfidence === 'none') return { ok: true, listings: [], statedCount: null, sources: [] };
      const stated = (r.facts.stated_active_count || [])[0];
      const n = stated ? parseInt(String(stated.value).replace(/\D/g, ''), 10) : NaN;
      return {
        ok: true,
        listings: (r.facts.active_listing || []).slice(0, MAX_LISTINGS).map(function (f) { return { address: f.value, sourceUrl: f.sourceUrl }; }),
        statedCount: (stated && !isNaN(n) && n >= 0 && n < 1000) ? { value: n, sourceUrl: stated.sourceUrl } : null,
        sources: r.sources,
      };
    },
  },
};

function provider() { return PROVIDERS[config.listings.provider] || PROVIDERS.none; }

async function get(subject, opts) {
  opts = opts || {};
  const cached = intel.getSection(SKILL, subject.key, SECTION);
  if (cached && !opts.refresh && intel.isFresh(cached, config.intel.listingsTtlMs)) return { section: cached, fromCache: true };
  // Reuse what the profile lookup already learned (no extra web call).
  const prof = profile._findCached(subject);
  const pf = (prof && prof.status === 'ok' && prof.data && prof.data.facts) || {};
  const hints = { officialWebsite: pf.official_website && pf.official_website[0].value, brokerage: pf.brokerage_name && pf.brokerage_name[0].value };
  const r = await provider().fetch(subject, hints);
  if (!r.ok) return { section: null, failure: { reason: r.reason, message: r.message } };
  const found = r.listings.length > 0 || !!r.statedCount;
  const section = intel.putSection(SKILL, subject.key, SECTION, {
    status: found ? 'ok' : 'not_found',
    data: { listings: r.listings, statedCount: r.statedCount, provider: config.listings.provider },
    sources: r.sources || [],
  }, { name: subject.name, agency: subject.agency || null });
  return { section: section, fromCache: false };
}

function observedByLiberty(liberty) {
  const l = (liberty && liberty.listings) || [];
  return { count: l.length, streets: l.slice(0, 15).map(function (x) { return { street: x.street, seen: date.toYMD(x.observedAt) }; }) };
}

function present(subject, res) {
  const area = serviceArea.get();
  const areaReady = serviceArea.isConfigured(area);
  const base = {
    realtor: subject.name,
    inLibertyDatabase: !!subject.liberty,
    yardSignsLibertyHasSeen: observedByLiberty(subject.liberty),
    listingSource: provider().label,
    serviceAreaDefined: areaReady,
  };
  const NEVER = 'Never invent or estimate a number of listings.';
  if (!res.section) {
    return { content: Object.assign(base, {
      activeListingsKnown: false, reason: res.failure && res.failure.reason,
      message: (res.failure && res.failure.message) || 'Active listings could not be looked up.',
      guidance: 'Tell the user you cannot determine this realtor\'s active listings right now, and why. You may mention the yard signs Blue Heron has seen — those are sightings, not a listing count. ' + NEVER,
    }) };
  }
  const s = res.section, d = s.data || {};
  const checked = { lastChecked: date.niceDate(date.toYMD(s.fetchedAt)), fromSavedLookup: !!res.fromCache };
  if (s.status !== 'ok') {
    return { content: Object.assign(base, checked, {
      activeListingsKnown: false,
      guidance: 'Public pages did not show this realtor\'s active listings clearly enough to count. Say you could not determine it confidently. You may mention the yard signs Blue Heron has seen — those are sightings, not a listing count. ' + NEVER,
    }) };
  }

  let inside = 0, outside = 0, unknown = 0;
  const rows = (d.listings || []).map(function (l) {
    const where = parseAddress(l.address);
    const inArea = areaReady ? serviceArea.contains(where, area) : null;
    if (inArea === true) inside++; else if (inArea === false) outside++; else unknown++;
    return { address: l.address, inServiceArea: inArea, source: hostOf(l.sourceUrl) };
  });
  const content = Object.assign(base, checked, {
    activeListingsKnown: true,
    listingsFound: rows.length,
    countStatedOnAPage: d.statedCount ? { count: d.statedCount.value, source: hostOf(d.statedCount.sourceUrl) } : null,
    listings: rows,
    serviceArea: areaReady
      ? { summary: serviceArea.describe(area), inside: inside, outside: outside, couldNotTell: unknown }
      : { note: 'Blue Heron\'s service area has not been defined yet, so listings cannot be split into inside / outside the service area. Say that if asked.' },
    guidance: 'These come from public web pages, NOT an MLS feed, so listings can be missing. Say "at least" or "approximately", name the source, and say when it was checked. '
      + 'If countStatedOnAPage and listingsFound differ, report both and which page stated the count. '
      + (areaReady ? 'For "inside our service area" use serviceArea.inside; mention couldNotTell if it is not zero. ' : '')
      + NEVER,
  });
  const citations = (s.sources || []).map(function (src) { return { type: 'web', url: src.url, title: src.title || hostOf(src.url), host: hostOf(src.url) }; });
  return { content: content, citations: citations };
}

module.exports = { get: get, present: present, providerLabel: function () { return provider().label; }, _parseAddress: parseAddress };
