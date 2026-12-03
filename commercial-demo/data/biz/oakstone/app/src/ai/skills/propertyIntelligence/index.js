'use strict';
/**
 * LIBERTY AI SKILL — Property Intelligence
 *
 * A client's home from its public listing (Zillow first): year built, size, stories, foundation, the floors the
 * listing shows, whether it is for sale — and Oak & Stone's flooring recommendations for the flooring the client wants.
 * The app's client file shows this as a card (POST /api/ai/property/flooring-recs); Liberty AI can use it in chat.
 *
 * READ-ONLY. Never edits a Oak & Stone record.
 */
const config = require('../../../config');
const web = require('../../research/webResearch');
const intel = require('../../research/intelStore');
const home = require('./home');

const SRC = 'PROPERTY INTELLIGENCE (PUBLIC LISTING)';

async function tool(input) {
  input = input || {};
  const r = await home.flooringRecs({ address: input.address, wanted: input.wanted, refresh: !!input.refresh });
  if (!r.ok) return { isError: true, content: { error: r.error, message: r.message } };
  const citations = ((r.home && r.home.sources) || []).map(function (s) { let host = ''; try { host = new URL(s.url).hostname.replace(/^www\./, ''); } catch (e) { /* ignore */ } return { type: 'web', url: s.url, title: s.title || host, host: host }; });
  return {
    content: Object.assign({}, r, {
      guidance: 'Answer ONLY from home and recs. Home facts come from the public listing — name it ("per the Zillow listing"). If home.found is false, say no listing was matched and give the recommendations as general ones. '
        + (r.needWanted ? 'The client has no flooring chosen yet: ask what they want (Carpet, LVP, LVT, Laminate, Hardwood, Tile, Refinish, Runners & rugs, or Not sure) and call again with it. ' : '')
        + 'Never give prices.',
    }),
    citations: citations,
  };
}

module.exports = {
  id: 'property_intelligence',
  name: 'Property Intelligence',
  description: 'Looks up a client\'s home from its public listing (Zillow first) and recommends flooring for what the client wants.',

  tools: [
    { name: 'property_flooring_intelligence', source: SRC,
      description: 'Public facts about a client\'s HOME from its real estate listing (Zillow first): the Zillow link, year built, size, stories, foundation, the floors it has now, whether it is for sale — plus Oak & Stone\'s flooring recommendations for the kinds of flooring the client wants. Use for "look up this house", "what floors does the house have", "what should I recommend for <client>", "is the house for sale". Saved per address; the first lookup can take up to a minute.',
      input_schema: { type: 'object', properties: {
        address: { type: 'string', description: 'The home\'s full street address (from the client record).' },
        wanted: { type: 'array', items: { type: 'string', enum: home.TYPES }, description: 'The flooring the client wants (from the client record\'s "flooring they want", or what the user says).' },
        refresh: { type: 'boolean', description: 'true only when the user asks to re-check the listing.' },
      }, required: ['address'] },
      handler: tool },
  ],

  promptGuidance: function () {
    return [
      '  • For a client\'s house (its listing, Zillow link, age, floors, for-sale status) or "what should I recommend for this',
      '    client", call property_flooring_intelligence with the client\'s property address and the flooring they want.',
      '  • Home facts are from the public listing — say so. If the home is for sale, mention the Seller\'s Solutions Program.',
    ];
  },

  status: function () {
    const av = web.available(), b = intel.budget();
    return { ready: av.ok, notes: [av.ok ? 'Home lookups use ' + config.research.webSearchTool + '.' : av.message, 'Web lookups today: ' + b.lookups + ' of ' + b.max + '.'] };
  },
};
