'use strict';
/**
 * Knowledge Base tool — the existing RAG retrieval, exposed as a tool.
 * Policy/manual questions still go through retrieval + the confidence gate, and
 * citations are preserved exactly as before.
 */
const config = require('../../config');
const knowledge = require('../knowledgeService');
const retrieval = require('../retrievalService');

function citationsFrom(chunks) {
  const seen = {}, out = [];
  chunks.forEach(function (c) {
    const key = c.documentId + '|' + c.section + '|' + (c.subsection || '') + '|' + c.pageNumber;
    if (seen[key]) return; seen[key] = 1;
    out.push({
      documentId: c.documentId, documentTitle: c.documentTitle, documentVersion: c.documentVersion,
      section: c.section, subsection: c.subsection || null, pageNumber: c.pageNumber, excerpt: c.excerpt,
    });
  });
  return out;
}

async function knowledgeSearch(input, ctx) {
  const q = String(input.query || '').trim();
  if (!q) return { isError: true, content: { error: 'missing_query', message: 'A search query is required.' } };
  // Say WHICH problem it is — no active manual, not allowed to read it, or the search itself failing — never one for another.
  if (!knowledge.activeDocuments(null).length) {
    return { content: { found: false, status: 'no_active_document', note: 'No Oak & Stone knowledge documents are active yet. An owner can upload the manual under Settings → Liberty AI → Knowledge Base.' } };
  }
  if (!knowledge.activeDocuments(ctx.role).length) {
    return { content: { found: false, status: 'access_denied', note: 'The manual is active, but this person’s sign-in role (' + (ctx.role || 'none') + ') is not allowed to read it. Tell them to ask Dana; do not answer policy questions from memory.' } };
  }
  let r;
  try { r = await retrieval.retrieve(q, { role: ctx.role, topK: config.ai.topK }); }
  catch (e) { return { isError: true, content: { found: false, status: 'retrieval_failed', note: 'The manual search failed on the server (' + (e && e.message ? e.message : 'error') + '). Say the manual could not be searched right now; do not answer from memory.' } }; }
  if (!r.chunks.length || r.confidence < config.ai.minConfidence) {
    return { content: { found: false, status: 'no_match', note: "The manual was searched and has no clear Oak & Stone standard for that. Say the manual does not address it; suggest checking with a manager before proceeding." } };
  }
  const excerpts = r.chunks.map(function (c, i) {
    return { tag: '[S' + (i + 1) + ']', location: [c.documentTitle, c.headingPath || c.section, 'Page ' + c.pageNumber].filter(Boolean).join(' · '), text: c.text };
  });
  return {
    content: { found: true, status: 'found', instruction: 'Answer using ONLY these Oak & Stone excerpts and cite them with their [S#] tags (they include the page). If they do not EXPLICITLY answer the question, say plainly that the manual does not specifically address it, then share what it does say that is related. Never present general industry practice or your own knowledge as Oak & Stone policy, and never invent a rule, number or page.', excerpts: excerpts },
    citations: citationsFrom(r.chunks),
  };
}

exports.tools = [{
  name: 'knowledge_search',
  source: 'LIBERTY KNOWLEDGE BASE',
  description: 'Search the Oak & Stone company knowledge base (the Flooring Consultant Operating Manual and any SOPs/policies) for how Oak & Stone does something — policies, procedures, standards, training, scripts. Use for "what does our manual say…", waste policy, follow-up policy, how to handle objections, moisture readings, etc. Returns authorized manual excerpts to answer from. Not for live operational data like realtor lists, client balances or schedules.',
  input_schema: { type: 'object', properties: { query: { type: 'string', description: 'What to look up in the manual/policies.' } }, required: ['query'] },
  handler: knowledgeSearch,
}];
