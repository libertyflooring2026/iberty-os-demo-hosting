'use strict';
/**
 * LIBERTY AI SKILL — Realtor Intelligence
 *
 * Given a Realtor's name, gathers useful PUBLIC BUSINESS information about them:
 * brokerage, office, broker-in-charge, website, background, service areas,
 * languages, and (best effort) active listings compared with Oak & Stone's service area.
 *
 * Source priority: 1) Oak & Stone's own realtor list  2) the realtor's official site
 * 3) the brokerage site  4) other reputable public sources.
 *
 * READ-ONLY. This skill never edits a Oak & Stone record. When it notices something
 * that would improve a record it returns a SUGGESTION; the change itself only
 * happens through the existing propose → approve → commit tools.
 */
const config = require('../../../config');
const web = require('../../research/webResearch');
const intel = require('../../research/intelStore');
const serviceArea = require('../../../serviceArea/serviceArea');
const subjects = require('./subject');
const profile = require('./profile');
const listings = require('./listings');

function askWhich(matches) {
  return { content: { multiple: true, message: 'Several realtors in Oak & Stone\'s list match that name — ask which one (the agency usually settles it), then call again with the agency.', matches: matches } };
}
function needName() { return { isError: true, content: { error: 'missing_name', message: 'A realtor name is required.' } }; }

async function profileTool(input) {
  const subject = subjects.resolve(input);
  if (subject.multiple) return askWhich(subject.multiple);
  if (subject.none) return needName();
  const res = await profile.get(subject, { refresh: !!input.refresh });
  return profile.present(subject, res);
}

async function listingsTool(input) {
  const subject = subjects.resolve(input);
  if (subject.multiple) return askWhich(subject.multiple);
  if (subject.none) return needName();
  const res = await listings.get(subject, { refresh: !!input.refresh });
  return listings.present(subject, res);
}

const SRC = 'REALTOR INTELLIGENCE (PUBLIC WEB)';
const WHO = {
  name: { type: 'string', description: 'The realtor\'s name.' },
  agency: { type: 'string', description: 'Their brokerage, if known — helps pick the right person.' },
  city: { type: 'string', description: 'Their city, if known.' },
  refresh: { type: 'boolean', description: 'true = ignore the saved lookup and search the web again. Only when the user asks to refresh/re-check, or after they give a brokerage or city to fix a wrong or missing match.' },
};

module.exports = {
  id: 'realtor_intelligence',
  name: 'Realtor Intelligence',
  description: 'Looks up public business information about a Realtor: brokerage, office, broker-in-charge, website, background and (best effort) active listings.',

  tools: [
    { name: 'realtor_intelligence', source: SRC,
      description: 'Public BUSINESS background on a realtor, gathered from their official website, their brokerage\'s website and other reputable public pages: official website, brokerage, office name/address/phone/email, Broker-in-Charge or Managing Broker, team, service areas, years in business, professional background, specializations, languages and public profile links. Use for "tell me about <realtor>", "what office does she work from", "who is her broker / the broker in charge at <realtor>\'s office", "how long has he been in business", "give me background before I call her", or when planning something with their office (e.g. a lunch and learn). Works for realtors in Oak & Stone\'s list and for names that are not in it yet. Results are saved and reused, so repeat questions are instant; the first lookup for a realtor can take up to a minute. Does NOT return Oak & Stone\'s own call/follow-up history — use realtor_get for that.',
      input_schema: { type: 'object', properties: WHO, required: ['name'] },
      handler: profileTool },
    { name: 'realtor_listings_intelligence', source: SRC,
      description: 'A realtor\'s CURRENT active listings as shown on public web pages, with how many fall inside Oak & Stone\'s service area when the service area is defined. Use for "does she have many listings", "how many listings does <realtor> have", "how many are in our service area". This is best effort from public pages, not an MLS feed — it returns "could not determine" rather than a guess. Also returns the yard signs Oak & Stone has seen for that realtor.',
      input_schema: { type: 'object', properties: WHO, required: ['name'] },
      handler: listingsTool },
  ],

  promptGuidance: function () {
    return [
      '  • For a realtor\'s public background, office, brokerage, Broker-in-Charge, website, experience or languages, call',
      '    realtor_intelligence. For their active listings call realtor_listings_intelligence. For Oak & Stone\'s own history with',
      '    them (calls, follow-ups, referrals) call realtor_get. "Tell me about <realtor>" or "background before I call" usually needs',
      '    BOTH realtor_get and realtor_intelligence.',
      '  • "Her", "his office", "that realtor" refer to the realtor already being discussed — pass that name.',
      '  • Report only what the tool returned. Say where it came from ("per her Summit Realty Group page") and, when it is a saved',
      '    lookup more than a week old, when it was last checked. If something was not found, say so — never fill it in from memory.',
      '  • Listing numbers from public pages are approximate. Say "at least" or "approximately", and if the tool could not',
      '    determine them, say that. Never invent a count.',
      '  • This skill is READ-ONLY. If the tool suggests a record update (e.g. a missing agency or phone), you may offer it,',
      '    but only save through realtor_propose_update followed by the user\'s explicit approval and commit_action.',
      '  • Professional information only. Do not share or look for a realtor\'s home address, family or other personal details.',
    ];
  },

  status: function () {
    const notes = [];
    const av = web.available();
    if (!av.ok) notes.push(av.message);
    else notes.push('Web research uses ' + config.research.webSearchTool + ' (must be enabled in the Claude Console).');
    const b = intel.budget();
    notes.push('Web lookups today: ' + b.lookups + ' of ' + b.max + '.');
    notes.push('Listing source: ' + listings.providerLabel() + '.');
    notes.push(serviceArea.isConfigured() ? 'Service area: ' + serviceArea.describe() : 'Service area is not defined yet — listings cannot be split into inside/outside.');
    return { ready: av.ok, notes: notes };
  },
};
