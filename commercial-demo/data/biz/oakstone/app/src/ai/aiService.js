'use strict';
/**
 * Liberty AI orchestration: retrieve -> (confidence gate) -> generate -> cite -> log.
 *
 * Anti-hallucination is enforced HERE, not left to the model:
 *   - no active documents                -> say the KB is empty
 *   - retrieval confidence below floor    -> "couldn't find a clear Oak & Stone standard…"
 *   - live-data questions (financials,     -> explain that source isn't connected in
 *     schedule, current product cost)         Phase 1 (never invent a number)
 * Only when retrieval is strong enough do we ask the provider to generate, and the
 * answer is always paired with the Oak & Stone sources it was grounded in.
 */
const geo = require('../geo');
const crypto = require('crypto');
const config = require('../config');
const store = require('./store');
const knowledge = require('./knowledgeService');
const retrieval = require('./retrievalService');
const provider = require('./aiProvider');
const promptService = require('./promptService');
const registry = require('./tools');        // registers all Liberty AI tools
const memory = require('./chatMemory');     // lets the assistant recall earlier chats
const logger = require('../logger');

const NO_STANDARD = "I couldn't find a clear Oak & Stone standard for that in the current Flooring Consultant Manual. " +
  "Check with a manager before proceeding.";

// Kept for compatibility (no longer used to deflect — tools now answer live data).
function detectLiveIntent() { return null; }

function answerId() { return 'ans_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex'); }

function dedupeCitations(cites) {
  const seen = {}, out = [];
  (cites || []).forEach(function (c) {
    if (!c) return;
    const key = (c.type === 'web') ? 'web|' + c.url
      : c.documentId + '|' + c.section + '|' + (c.subsection || '') + '|' + c.pageNumber;
    if (seen[key]) return; seen[key] = 1; out.push(c);
  });
  return out;
}

// ---------------------------------------------------------------------------
// Agentic tool loop: Claude decides which Oak & Stone tools to call; the backend
// executes them (validated, read-only, deterministic) and returns results until
// Claude produces a final answer. Knowledge questions run through knowledge_search
// (RAG + citations); operational questions through the data tools.
// ---------------------------------------------------------------------------
const MAX_TOOL_ITERS = 6;

async function chatAgentic(id, message, history, ctx, conversationId, images, contextImages) {
  const system = promptService.agentSystem(ctx);
  const tools = registry.anthropicTools(ctx);
  let messages = provider._buildClaudeMessages(message, message, history); // history + current question
  // Attach any uploaded image(s) to the final user turn so the model can SEE them.
  if (images && images.length) {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') {
        const txt = (typeof messages[i].content === 'string') ? messages[i].content : message;
        const blocks = [{ type: 'text', text: txt || 'Please read this image and intake it.' }];
        images.forEach(function (im) { if (im && im.data) blocks.push({ type: 'image', source: { type: 'base64', media_type: im.media_type || 'image/jpeg', data: im.data } }); });
        messages[i] = { role: 'user', content: blocks };
        break;
      }
    }
  }
  // Screenshot(s) shared earlier in this same chat: show them again so follow-ups ("what should I say back?") still have them.
  if (contextImages && contextImages.length && !(images && images.length)) {
    for (let i = messages.length - 1; i >= 0; i--) {
      if (messages[i].role === 'user') {
        const txt = (typeof messages[i].content === 'string') ? messages[i].content : message;
        const blocks = [{ type: 'text', text: '(Screenshot' + (contextImages.length > 1 ? 's' : '') + ' the employee shared earlier in this chat, attached again for reference.)' }];
        contextImages.forEach(function (im) { if (im && im.data) blocks.push({ type: 'image', source: { type: 'base64', media_type: im.media_type || 'image/jpeg', data: im.data } }); });
        blocks.push({ type: 'text', text: txt });
        messages[i] = { role: 'user', content: blocks };
        break;
      }
    }
  }
  const citations = [];
  const toolsUsed = [];

  const textOf = function (bl) { return (bl || []).filter(function (b) { return b.type === 'text'; }).map(function (b) { return b.text; }).join('').trim(); };
  for (let iter = 0; iter < MAX_TOOL_ITERS; iter++) {
    const resp = await provider.callMessages({ system: system, tools: tools, messages: messages, maxTokens: 4096, retry: true });
    const blocks = (resp && resp.content) || [];
    const toolUses = blocks.filter(function (b) { return b.type === 'tool_use' && b.input && typeof b.input === 'object'; });
    if (!toolUses.length || (resp && resp.stop_reason === 'max_tokens' && !textOf(blocks))) {
      let text = textOf(blocks);
      if (!text) {
        // The model ended its turn without writing an answer (it happens after tool results, or when it runs out of room
        // mid-step). Ask once more, plainly, for the answer from what it already found — never leave the person with nothing.
        logger.warn('ai empty answer — asking again', { stop: resp && resp.stop_reason, tools: toolsUsed.map(function (t) { return t.tool; }) });
        const again = messages.slice();
        const nudge = { type: 'text', text: 'Please write your answer to my question now, from what you have found so far. If you could not find everything, say what you did find and what is missing.' };
        const last = again[again.length - 1];
        if (last && last.role === 'user') again[again.length - 1] = { role: 'user', content: (Array.isArray(last.content) ? last.content : [{ type: 'text', text: String(last.content || '') }]).concat([nudge]) };
        else again.push({ role: 'user', content: [nudge] });
        try {
          const fin = await provider.callMessages({ system: system, messages: again, maxTokens: 4096, retry: true });
          text = textOf(fin && fin.content);
        } catch (e) { logger.warn('ai empty answer retry failed', { reason: (e && (e.friendly || e.message)) || String(e) }); }
      }
      return { answer: text || 'I couldn’t finish that answer. Please ask again, or narrow it down a little (for example the brand or a price range).', citations: dedupeCitations(citations), toolsUsed: toolsUsed };
    }
    messages.push({ role: 'assistant', content: blocks });
    const results = [];
    for (let k = 0; k < toolUses.length; k++) {
      const tu = toolUses[k];
      const r = await registry.exec(tu.name, tu.input, ctx);
      toolsUsed.push({ tool: tu.name, source: r.source });
      if (r.citations) r.citations.forEach(function (c) { citations.push(c); });
      results.push({ type: 'tool_result', tool_use_id: tu.id, content: (typeof r.content === 'string') ? r.content : JSON.stringify(r.content), is_error: !!r.isError });
    }
    messages.push({ role: 'user', content: results });
  }
  // Too many rounds — ask for a final answer with the data gathered, no more tools.
  const fin = await provider.callMessages({ system: system + '\n\nStop calling tools now and give your best answer from what you already have.', messages: messages, maxTokens: 1024, retry: true });
  const text = ((fin && fin.content) || []).filter(function (b) { return b.type === 'text'; }).map(function (b) { return b.text; }).join('').trim();
  return { answer: text || 'I gathered some data but had trouble finalizing the answer. Please try rephrasing.', citations: dedupeCitations(citations), toolsUsed: toolsUsed };
}

function citationsFrom(chunks, usedIdx) {
  const idx = (usedIdx && usedIdx.length) ? usedIdx : chunks.map(function (_, i) { return i; }).slice(0, 3);
  const seen = new Set();
  const out = [];
  idx.forEach(function (i) {
    const c = chunks[i]; if (!c) return;
    const key = c.documentId + '|' + c.section + '|' + c.subsection + '|' + c.pageNumber;
    if (seen.has(key)) return; seen.add(key);
    out.push({
      documentId: c.documentId, documentTitle: c.documentTitle, documentVersion: c.documentVersion,
      section: c.section, subsection: c.subsection || null, pageNumber: c.pageNumber,
      excerpt: c.excerpt,
    });
  });
  return out;
}

function logQuestion(entry) {
  try { store.appendJSONL(store.paths.questionLog, entry); } catch (e) {}
}

/**
 * chat({ message, conversationId, userId, role, history }) -> response object
 * response: { answerId, answer, citations, confidence, status, provider, conversationId }
 */
let lastAgentError = null;
async function chat(req) {
  let agentFailed = null;
  try { require('../../scripts/seed').ensure(); } catch (e) { /* optional */ }
  let message = String((req && req.message) || '').trim();
  const conversationId = (req && req.conversationId) || null;
  const userId = (req && req.userId) || null;
  const role = (req && req.role) || null;
  const history = (req && req.history) || [];
  // Whose earlier chats may be recalled: the employee when known, otherwise this device.
  const ownerKey = userId ? ('user:' + userId) : ((req && req.deviceId) ? ('device:' + String(req.deviceId).slice(0, 80)) : null);
  const images = Array.isArray(req && req.images) ? req.images.filter(function (im) { return im && im.data; }).slice(0, 6) : [];
  const contextImages = Array.isArray(req && req.contextImages) ? req.contextImages.filter(function (im) { return im && im.data; }).slice(0, 3) : [];
  const id = answerId();
  const base = { answerId: id, conversationId: conversationId, citations: [] };
  try { const U = require('../usage/usageStore'); if (message || images.length) U.recordAI({ kind: 'question', name: U.current().userId ? undefined : (userId ? String(userId) : undefined) }); } catch (e) { /* never block */ }

  // An image with no caption is still a valid intake request.
  if (!message && images.length) message = images.length > 1 ? 'Please read these photos/screenshots together and intake whatever client, realtor, appointment or lead information they contain.' : 'Please read this screenshot and intake whatever client, realtor, appointment or lead information it contains.';
  if (!message && !images.length) return Object.assign(base, { answer: 'Ask me about Oak & Stone procedures, your realtors, clients, the $100 Down program, quotes, or the calendar — or send a screenshot of an email/text to add a client and appointment.', confidence: 0, status: 'empty_question', provider: 'none' });

  // When the live LLM is available, let Claude use the Oak & Stone tools (knowledge + live data).
  if (provider.usingLive() && registry.list().length) {
    try {
      // GPS the browser attached to the photo(s): read from the photo itself, else the phone's location when it was uploaded.
      const locs = images.map(function (im) { return geo.cleanLoc(im.loc); }).filter(Boolean);
      const ctx = { role: role, isOwner: !!(req && req.isOwner), userId: userId, conversationId: conversationId, ownerKey: ownerKey, inputType: images.length ? 'image' : 'text', location: locs[0] || null };
      const out = await chatAgentic(id, message, history, ctx, conversationId, images, contextImages);
      logQuestion(Object.assign(baseLog(id, message, userId, conversationId, 'answered', 1, []), {
        tools: out.toolsUsed.map(function (t) { return t.tool; }),
        sources: Array.from(new Set(out.toolsUsed.map(function (t) { return t.source; }))),
      }));
      memory.record(ownerKey, conversationId, message, out.answer);
      return Object.assign(base, { answer: out.answer, citations: out.citations, confidence: 1, status: 'answered', provider: config.ai.provider });
    } catch (e) {
      logger.error('ai agentic loop failed — falling back to knowledge-only', { status: e && e.status, reason: (e && (e.friendly || e.message)) || String(e) });
      lastAgentError = { at: new Date().toISOString(), status: (e && e.status) || null, reason: String((e && (e.friendly || e.message)) || e).slice(0, 300) };
      agentFailed = lastAgentError;
      // fall through to the knowledge-only path below
    }
  }
  const resp = await chatKnowledgeOnly(id, message, history, role, userId, conversationId, base, agentFailed);
  if (resp && resp.answer && (resp.status === 'answered' || resp.status === 'partial')) memory.record(ownerKey, conversationId, message, resp.answer);
  return resp;
}

// Original single-shot RAG path. Used when the live LLM/tools aren't available,
// or as a safety fallback. Unchanged behavior: retrieve -> confidence gate -> generate.
async function chatKnowledgeOnly(id, message, history, role, userId, conversationId, base, agentFailed) {
  const prov = provider.usingLive() ? config.ai.provider : 'extractive_mock';
  if (agentFailed && !knowledge.activeDocuments(role).length) {
    // The real problem is that Claude could not be reached — do not blame the manual.
    const resp = Object.assign(base, { answer: 'Liberty AI could not finish that just now (' + agentFailed.reason + '). Please try again in a moment.', confidence: 0, status: 'error', provider: prov });
    return resp;
  }
  if (knowledge.activeDocuments(null).length && !knowledge.activeDocuments(role).length) {
    const resp = Object.assign(base, { answer: 'The Flooring Consultant Manual is active, but your sign-in role (' + role + ') is not allowed to read it. Ask Dana to check the manual’s access list under Settings → Liberty AI → Knowledge Base.', confidence: 0, status: 'access_denied', provider: prov });
    logQuestion(baseLog(id, message, userId, conversationId, resp.status, 0, []));
    return resp;
  }
  if (!knowledge.activeDocuments(role).length) {
    const resp = Object.assign(base, { answer: 'No Oak & Stone knowledge documents are active yet. An owner/admin can upload the Flooring Consultant Manual under Settings → Liberty AI → Knowledge Base.', confidence: 0, status: 'no_active_documents', provider: prov });
    logQuestion(baseLog(id, message, userId, conversationId, resp.status, 0, []));
    return resp;
  }
  const r = await retrieval.retrieve(message, { role: role, topK: config.ai.topK });
  if (!r.chunks.length || r.confidence < config.ai.minConfidence) {
    const resp = Object.assign(base, { answer: NO_STANDARD, confidence: r.confidence || 0, status: 'low_confidence', provider: prov });
    logQuestion(baseLog(id, message, userId, conversationId, 'low_confidence', r.confidence || 0, r.chunks));
    return resp;
  }
  const gen = await provider.generateAnswer(message, r.chunks, history);
  const citations = citationsFrom(r.chunks, gen.usedChunkIdx);
  const status = (r.confidence < (config.ai.minConfidence * 2.2)) ? 'partial' : 'answered';
  const resp = Object.assign(base, {
    answer: gen.answer,
    citations: citations,
    confidence: r.confidence,
    status: status,
    provider: gen.provider,
    degraded: !!gen.degraded,
  });
  logQuestion(baseLog(id, message, userId, conversationId, status, r.confidence, r.chunks));
  return resp;
}

function baseLog(id, message, userId, conversationId, status, confidence, chunks) {
  return {
    answerId: id,
    ts: new Date().toISOString(),
    userId: userId || null,
    conversationId: conversationId || null,
    question: message,                 // internal log only — never exposed publicly
    status: status,
    confidence: Number((confidence || 0).toFixed(4)),
    documentsRetrieved: Array.from(new Set((chunks || []).map(function (c) { return c.documentId; }))),
    sectionsRetrieved: (chunks || []).slice(0, 6).map(function (c) { return { section: c.section, subsection: c.subsection || null, page: c.pageNumber }; }),
  };
}

function feedback(req) {
  const rec = {
    ts: new Date().toISOString(),
    answerId: (req && req.answerId) || null,
    feedback: (req && req.feedback) === 'helpful' ? 'helpful' : 'not_helpful',
    userId: (req && req.userId) || null,
    comment: (req && req.comment) ? String(req.comment).slice(0, 500) : null,
  };
  try { store.appendJSONL(store.paths.feedbackLog, rec); } catch (e) {}
  return { ok: true };
}

/** Admin report: frequent low-confidence / unanswered questions = SOP gaps. */
function unansweredReport(limit) {
  const rows = store.readJSONL(store.paths.questionLog, limit || 5000);
  const buckets = {};
  rows.forEach(function (r) {
    if (r.status === 'answered') return; // only gaps
    const key = normalizeQ(r.question);
    if (!buckets[key]) buckets[key] = { sample: r.question, count: 0, statuses: {}, lastTs: r.ts };
    buckets[key].count++;
    buckets[key].statuses[r.status] = (buckets[key].statuses[r.status] || 0) + 1;
    if (r.ts > buckets[key].lastTs) buckets[key].lastTs = r.ts;
  });
  return Object.keys(buckets).map(function (k) { return buckets[k]; })
    .sort(function (a, b) { return b.count - a.count; });
}
function normalizeQ(q) { return String(q || '').toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim().slice(0, 80); }

module.exports = { chat: chat, feedback: feedback, unansweredReport: unansweredReport, detectLiveIntent: detectLiveIntent, lastAgentError: function () { return lastAgentError; } };
