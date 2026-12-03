'use strict';
/**
 * Realtor Intelligence — public PROFILE and OFFICE information.
 * (brokerage, office, broker-in-charge, website, bio, service areas, languages…)
 *
 * Slow-changing facts: looked up once, then served from the intelligence store
 * until they are older than config.intel.profileTtlMs (30 days by default) or
 * the user asks for a refresh.
 */
const config = require('../../../config');
const web = require('../../research/webResearch');
const intel = require('../../research/intelStore');
const date = require('../../tools/dateService');
const subjects = require('./subject');

const SKILL = 'realtor';
const SECTION = 'profile';

// What we try to find. `label` is how Liberty AI names it to the user.
const FIELDS = [
  { key: 'official_website', label: 'Official website', description: 'The realtor\'s own official website or their official profile page on their brokerage\'s site (the URL).' },
  { key: 'brokerage_name', label: 'Brokerage', description: 'The real estate brokerage / firm they are affiliated with.' },
  { key: 'brokerage_website', label: 'Brokerage website', description: 'The brokerage\'s website (the URL).' },
  { key: 'office_name', label: 'Office', description: 'The specific office or branch they work from (e.g. "Ballantyne office").' },
  { key: 'office_address', label: 'Office address', description: 'Street address of that business office. Never a home address.' },
  { key: 'office_phone', label: 'Office phone', description: 'Main phone number of that office.' },
  { key: 'office_email', label: 'Office email', description: 'General email address of that office, if published.' },
  { key: 'broker_in_charge', label: 'Broker-in-Charge / Managing Broker', description: 'Name of the Broker-in-Charge, Managing Broker or office manager of that office, with their title. Only if a page states it.' },
  { key: 'team_name', label: 'Team', description: 'The team they belong to, if any.' },
  { key: 'service_area', label: 'Service areas', multi: true, description: 'A town, county or neighborhood they say they serve. One per entry.' },
  { key: 'years_in_business', label: 'Years in business', description: 'How long they have been in real estate, or the year they were first licensed — only if stated.' },
  { key: 'bio_summary', label: 'Professional background', maxChars: 600, description: 'A two-to-three sentence summary, in your own words, of their professional background.' },
  { key: 'specialization', label: 'Specializations', multi: true, description: 'An area of specialization or designation (e.g. luxury homes, relocation, first-time buyers, new construction). One per entry.' },
  { key: 'language', label: 'Languages', multi: true, description: 'A language they do business in, if stated. One per entry.' },
  { key: 'direct_phone', label: 'Direct business phone', description: 'Their published business phone number.' },
  { key: 'direct_email', label: 'Business email', description: 'Their published business email address.' },
  { key: 'profile_link', label: 'Public profiles', multi: true, description: 'URL of another public PROFESSIONAL profile (brokerage bio page, Realtor.com / Zillow agent profile, LinkedIn). One per entry.' },
];
const LABEL = {}; FIELDS.forEach(function (f) { LABEL[f.key] = f.label; });

function hostOf(u) { try { return new URL(u).hostname.replace(/^www\./, ''); } catch (e) { return ''; } }
function norm(s) { return String(s == null ? '' : s).trim().toLowerCase(); }
function digits(s) { return String(s == null ? '' : s).replace(/\D/g, '').replace(/^1(?=\d{10}$)/, ''); }

function findCached(subject) { return intel.getSection(SKILL, subject.key, SECTION); }

/** Look the profile up on the web and save it. Returns { section } or { failure }. */
async function fetchFresh(subject) {
  const r = await web.research({
    task: 'Find public business information about a real estate agent (Realtor) so a flooring company can prepare for a professional call or visit.',
    subject: subject.name + ' — real estate agent' + (subject.agency ? ' with ' + subject.agency : '') + ' in or near ' + (subject.city || (config.research.homeCity + ', ' + config.research.homeRegion)),
    context: subject.context,
    fields: FIELDS,
    rules: [
      'This must be a licensed real estate agent in the area given. Ignore people with the same name in other professions or far-away markets.',
      'Start with their own website and their brokerage\'s website before any other source.',
    ],
  });
  if (!r.ok) return { failure: { reason: r.error, message: r.message } };
  const matched = (r.matchConfidence === 'high' || r.matchConfidence === 'medium') && Object.keys(r.facts).length > 0;
  const section = intel.putSection(SKILL, subject.key, SECTION, {
    status: matched ? 'ok' : 'not_found',
    data: { facts: matched ? r.facts : {}, matchConfidence: r.matchConfidence, matchNotes: r.matchNotes, otherCandidates: r.otherCandidates },
    sources: matched ? r.sources : [],
  }, { name: subject.name, agency: subject.agency || null });
  return { section: section };
}

/** Get the profile, from the store when fresh enough, otherwise from the web. */
async function get(subject, opts) {
  opts = opts || {};
  const cached = findCached(subject);
  const ttl = (cached && cached.status === 'not_found') ? config.intel.notFoundTtlMs : config.intel.profileTtlMs;
  if (cached && !opts.refresh && intel.isFresh(cached, ttl)) return { section: cached, fromCache: true };
  const fresh = await fetchFresh(subject);
  if (fresh.section) return { section: fresh.section, fromCache: false };
  // Lookup failed: fall back to the older saved copy if there is one, clearly flagged.
  if (cached && cached.status === 'ok') return { section: cached, fromCache: true, stale: true, failure: fresh.failure };
  return { section: null, failure: fresh.failure };
}

// Things the public profile shows that Oak & Stone's own record is missing or disagrees
// with. SUGGESTIONS ONLY — nothing is changed here.
function suggestUpdates(liberty, facts) {
  if (!liberty) return [];
  const out = [];
  function first(k) { return (facts[k] && facts[k][0]) || null; }
  const brokerage = first('brokerage_name');
  if (brokerage) {
    const cur = norm(liberty.agency), found = norm(brokerage.value);
    if (!cur) out.push({ field: 'agency', current: null, suggested: brokerage.value, source: hostOf(brokerage.sourceUrl), why: 'Oak & Stone has no agency on file.' });
    else if (cur.indexOf(found) < 0 && found.indexOf(cur) < 0) out.push({ field: 'agency', current: liberty.agency, suggested: brokerage.value, source: hostOf(brokerage.sourceUrl), why: 'The public profile shows a different brokerage than Oak & Stone has on file — they may have moved.' });
  }
  const phone = first('direct_phone');
  if (phone && !digits(liberty.phone) && digits(phone.value).length >= 10) out.push({ field: 'phone', current: null, suggested: phone.value, source: hostOf(phone.sourceUrl), why: 'Oak & Stone has no phone on file.' });
  const email = first('direct_email');
  if (email && !norm(liberty.email) && /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email.value)) out.push({ field: 'email', current: null, suggested: email.value, source: hostOf(email.sourceUrl), why: 'Oak & Stone has no email on file.' });
  return out;
}

function ageDays(section) { const ms = intel.ageMs(section); return isFinite(ms) ? Math.floor(ms / 86400000) : null; }

/** Shape the result for Liberty AI (and build the web source links). */
function present(subject, res) {
  const base = {
    realtor: subject.name,
    inLibertyDatabase: !!subject.liberty,
    libertyRecord: subjects.libertySummary(subject.liberty),
  };
  if (!res.section) {
    return { content: Object.assign(base, {
      publicInfoFound: false, lookupFailed: true, reason: res.failure && res.failure.reason,
      message: (res.failure && res.failure.message) || 'The web lookup did not work.',
      guidance: 'Tell the user plainly that you could not look up public information right now and why. Share what Oak & Stone\'s own record has. Do not fill in anything from memory.',
    }) };
  }
  const s = res.section, d = s.data || {}, facts = d.facts || {};
  const checked = { lastChecked: date.niceDate(date.toYMD(s.fetchedAt)), daysSinceChecked: ageDays(s), fromSavedLookup: !!res.fromCache };

  if (s.status !== 'ok') {
    return { content: Object.assign(base, checked, {
      publicInfoFound: false,
      matchConfidence: d.matchConfidence || 'none',
      possibleMatches: d.otherCandidates || [],
      guidance: (d.otherCandidates && d.otherCandidates.length)
        ? 'More than one person could match. possibleMatches are UNVERIFIED leads, not facts — do NOT pick one or describe any of them. List them briefly and ask the user which brokerage or city is right, then look again with that agency/city and refresh=true.'
        : 'No public business information could be confidently matched to this realtor. Say so plainly. Offer to try again if the user can give the brokerage or city (then call again with refresh=true).',
    }) };
  }

  const list = [], found = {};
  FIELDS.forEach(function (f) {
    (facts[f.key] || []).forEach(function (x) { found[f.key] = 1; list.push({ item: f.label, value: x.value, source: hostOf(x.sourceUrl) }); });
  });
  const content = Object.assign(base, checked, {
    publicInfoFound: true,
    matchConfidence: d.matchConfidence,
    publicInfo: list,
    notFound: FIELDS.filter(function (f) { return !found[f.key]; }).map(function (f) { return f.label; }),
    suggestedRecordUpdates: suggestUpdates(subject.liberty, facts),
    licenseLookup: { label: 'NC Real Estate Commission public license lookup (to confirm license and firm details by hand)', url: 'https://license.ncrec.gov/ncrec/oecgi3.exe/O4W_LIC_SEARCH_NEW' },
    guidance: 'Answer ONLY from publicInfo and libertyRecord. Name the source naturally (e.g. "per her Summit Realty Group page"). Anything in notFound was not found — say so if asked, never guess. '
      + (res.stale ? 'A fresh lookup just failed (' + ((res.failure && res.failure.message) || 'unknown reason') + '), so this is the older saved copy — mention that. ' : '')
      + 'If suggestedRecordUpdates is not empty you may OFFER the update, but change nothing unless the user says yes — then use realtor_propose_update and the normal confirm step.'
      + (subject.liberty ? '' : ' This realtor is not in Oak & Stone\'s Realtor Outreach list; you may offer to add them (realtor_propose_create), but only if the user wants that.'),
  });
  if (res.stale) content.fromOlderSavedCopy = true;
  const citations = (s.sources || []).map(function (src) { return { type: 'web', url: src.url, title: src.title || hostOf(src.url), host: hostOf(src.url) }; });
  return { content: content, citations: citations };
}

module.exports = { get: get, present: present, FIELDS: FIELDS, SKILL: SKILL, _findCached: findCached, _suggestUpdates: suggestUpdates };
