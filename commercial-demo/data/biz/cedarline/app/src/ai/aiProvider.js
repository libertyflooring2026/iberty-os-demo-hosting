'use strict';
/**
 * LLM provider abstraction — generateAnswer() hides which model is used so the
 * provider can change later without touching the rest of Liberty AI.
 *
 *   AI_PROVIDER = anthropic (default)         live generative answers
 *   AI_MOCK     = true (default)              grounded EXTRACTIVE answers built from
 *                                             REAL retrieved chunks — no credentials,
 *                                             no fabrication, still cites sources.
 *
 * A live LLM is used only when AI_MOCK=false AND an API key is present.
 * The mock is NOT a bank of canned replies: it synthesizes from whatever retrieval
 * returned for THIS question, so the full pipeline is genuinely exercised offline.
 */
const config = require('../config');
const prompt = require('./promptService');
const logger = require('../logger');
const { tokenize } = require('./retrievalService');

function usingLive() { return config.aiLive; }

// --------------------------------------------------------------------------
// Extractive (mock) generation — grounded in retrieved chunks only.
// --------------------------------------------------------------------------
function splitSentences(text) {
  return text.replace(/\s*\n\s*/g, ' ').split(/(?<=[.!?:])\s+(?=[A-Z0-9“"($])/).map(function (s) { return s.trim(); })
    .filter(function (s) { return s.length > 2; });
}

function extractiveAnswer(question, chunks) {
  const qset = new Set(tokenize(question));
  const scored = [];
  chunks.forEach(function (c, ci) {
    splitSentences(c.text).forEach(function (sent, si) {
      const toks = tokenize(sent);
      if (!toks.length) return;
      let overlap = 0; toks.forEach(function (t) { if (qset.has(t)) overlap++; });
      // prefer sentences that match the question and sit in higher-ranked chunks
      const rankBoost = 1 / (1 + ci * 0.5);
      const score = overlap * rankBoost + (/[:\-]$/.test(sent) ? 0.1 : 0);
      if (overlap > 0) scored.push({ sent: sent, score: score, ci: ci, si: si });
    });
  });
  scored.sort(function (a, b) { return b.score - a.score; });
  // de-duplicate identical/near-identical sentences that appear in multiple chunks
  const seenNorm = new Set();
  const dedup = [];
  scored.forEach(function (p) {
    const norm = p.sent.toLowerCase().replace(/[^a-z0-9 ]/g, '').replace(/\s+/g, ' ').trim();
    if (seenNorm.has(norm)) return; seenNorm.add(norm);
    dedup.push(p);
  });
  const picked = dedup.slice(0, 6).sort(function (a, b) { return a.ci - b.ci || a.si - b.si; });
  const usedIdx = Array.from(new Set(picked.map(function (p) { return p.ci; })));

  if (!picked.length) {
    // nothing specific matched even though chunks came back — fall back to the top chunk lead
    const lead = chunks[0] ? splitSentences(chunks[0].text).slice(0, 3).join(' ') : '';
    return { answer: lead, usedChunkIdx: lead ? [0] : [] };
  }
  let body = picked.map(function (p) { return p.sent; }).join(' ');
  // tidy: collapse duplicate spaces
  body = body.replace(/\s{2,}/g, ' ').trim();
  return { answer: body, usedChunkIdx: usedIdx };
}

// --------------------------------------------------------------------------
// Anthropic (live) generation
// --------------------------------------------------------------------------
// Build a clean, strictly-alternating message list that ends in our (context-augmented)
// user turn. The frontend includes the just-sent question as the LAST history entry, so
// we drop a trailing user turn equal to the current question, bound the history, and
// merge any consecutive same-role turns — the Anthropic API requires alternating roles
// starting with user, and rejects two user turns in a row with a 400.
var HISTORY_MAX_MESSAGES = 60, HISTORY_MAX_PER_MESSAGE = 6000, HISTORY_MAX_CHARS = 60000;
function buildClaudeMessages(question, userContent, history) {
  var prior = (history || [])
    .map(function (h) { return { role: h && h.role, content: String(h && h.content == null ? '' : h.content) }; })
    .filter(function (h) { return (h.role === 'user' || h.role === 'assistant') && h.content.trim(); });
  if (prior.length && prior[prior.length - 1].role === 'user' &&
      prior[prior.length - 1].content.trim() === String(question || '').trim()) {
    prior.pop(); // frontend already appended the current question
  }
  // Keep the WHOLE conversation so earlier details (a name given five messages ago) are not lost.
  // Bounded only for very long threads: the most recent messages win, oldest are dropped first.
  prior = prior.slice(-HISTORY_MAX_MESSAGES).map(function (h) { return { role: h.role, content: h.content.slice(0, HISTORY_MAX_PER_MESSAGE) }; });
  var total = 0, keepFrom = prior.length;
  for (var i = prior.length - 1; i >= 0; i--) { total += prior[i].content.length; if (total > HISTORY_MAX_CHARS) break; keepFrom = i; }
  prior = prior.slice(keepFrom);
  var turns = [];
  // The API wants the thread to start with the employee. If it starts with the assistant (e.g. the employee's first
  // message was only a screenshot, which carries no text), keep the assistant's turn behind a stand-in instead of
  // dropping it - dropping it left the model with no memory of the screenshot it had just read.
  if (prior.length && prior[0].role === 'assistant') prior.unshift({ role: 'user', content: '(The employee started this chat by sending a screenshot or attachment with no text.)' });
  prior.forEach(function (h) {
    if (turns.length === 0 && h.role !== 'user') return;             // must start with user
    if (turns.length && turns[turns.length - 1].role === h.role) {   // merge consecutive same-role
      turns[turns.length - 1].content += '\n\n' + h.content;
    } else turns.push({ role: h.role, content: h.content });
  });
  if (turns.length && turns[turns.length - 1].role === 'user') {
    turns[turns.length - 1].content += '\n\n' + userContent;         // avoid user+user
    return turns;
  }
  return turns.concat([{ role: 'user', content: userContent }]);
}

async function anthropicAnswer(question, chunks, history) {
  const msg = prompt.buildMessages(question, chunks);
  const messages = buildClaudeMessages(question, msg.userContent, history);

  const ctrl = new AbortController();
  const to = setTimeout(function () { ctrl.abort(); }, config.ai.timeoutMs);
  const started = Date.now();
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      signal: ctrl.signal,
      headers: {
        'content-type': 'application/json',
        'x-api-key': config.ai.apiKey,
        'anthropic-version': config.ai.anthropicVersion,
      },
      body: JSON.stringify(Object.assign({
        model: config.ai.model,
        max_tokens: config.ai.maxTokens,
        system: msg.system,
        messages: messages,
      },
      // Newer Claude models (e.g. Sonnet 5.5) deprecated `temperature` and reject it.
      // Only send it when explicitly opted in (AI_SEND_TEMPERATURE=true), for older
      // models or other providers.
      (/^(1|true|yes|on)$/i.test(process.env.AI_SEND_TEMPERATURE || '') ? { temperature: config.ai.temperature } : {}))),
    });
    const j = await res.json();
    const latencyMs = Date.now() - started;
    if (!res.ok) {
      const e = new Error('ai_http_' + res.status);
      e.status = res.status;
      e.friendly = (j && j.error && j.error.message) || ('HTTP ' + res.status);
      throw e;
    }
    const answer = (j.content || []).map(function (b) { return b.text || ''; }).join('').trim();
    // which [S#] tags the model actually cited
    const used = [];
    (answer.match(/\[S(\d+)\]/g) || []).forEach(function (t) { const n = parseInt(t.slice(2), 10) - 1; if (used.indexOf(n) < 0) used.push(n); });
    try { require('../usage/usageStore').recordAI({ kind: 'claude', in: j.usage && j.usage.input_tokens, out: j.usage && j.usage.output_tokens, model: config.ai.model, ms: latencyMs }); } catch (e) { /* never block an answer */ }
    logger.info('ai live generation ok', {
      model: config.ai.model, latencyMs: latencyMs,
      inTokens: j.usage && j.usage.input_tokens, outTokens: j.usage && j.usage.output_tokens,
    });
    return {
      answer: answer.replace(/\s*\[S\d+\]/g, '').trim(),
      usedChunkIdx: used.length ? used : chunks.map(function (_, i) { return i; }).slice(0, 3),
      latencyMs: latencyMs,
    };
  } finally { clearTimeout(to); }
}

/**
 * generateAnswer(question, chunks, history) -> { answer, usedChunkIdx, provider }
 * `chunks` are the retrieved, grounded sources. Never called when retrieval was empty.
 */
async function generateAnswer(question, chunks, history) {
  if (usingLive()) {
    try {
      const r = await anthropicAnswer(question, chunks, history);
      return { answer: r.answer, usedChunkIdx: r.usedChunkIdx, provider: config.ai.provider, latencyMs: r.latencyMs };
    } catch (e) {
      // Log WHY (status + the API's own message), then fall back to extractive so an
      // outage never leaves employees without an answer.
      logger.error('ai live generation FAILED — falling back to extractive', {
        status: e && e.status, reason: (e && (e.friendly || e.message)) || String(e),
      });
      const r = extractiveAnswer(question, chunks);
      return { answer: r.answer, usedChunkIdx: r.usedChunkIdx, provider: 'extractive_fallback', degraded: true };
    }
  }
  const r = extractiveAnswer(question, chunks);
  return { answer: r.answer, usedChunkIdx: r.usedChunkIdx, provider: 'extractive_mock' };
}

// --------------------------------------------------------------------------
// Generic Messages call (supports tool use). Used by the agentic tool loop.
// Returns the full Anthropic response (content blocks, stop_reason, usage).
// --------------------------------------------------------------------------
// One quiet retry for the hiccups that clear on their own (Anthropic busy / rate limit / network / timeout).
async function callMessages(opts) {
  try { return await callMessagesOnce(opts); }
  catch (e) {
    if (!(opts && opts.retry)) throw e;          // only callers that ask for it (the chat loop)
    const st = e && e.status;
    const transient = !st ? true : (st === 429 || st === 408 || st === 409 || st >= 500);
    if (!transient) throw e;
    await new Promise(function (r) { setTimeout(r, 1500); });
    return callMessagesOnce(opts);
  }
}
async function callMessagesOnce(opts) {
  opts = opts || {};
  const ctrl = new AbortController();
  // opts.timeoutMs / opts.model / opts.toolChoice are optional overrides used by
  // skills (e.g. web research needs a longer timeout than a normal chat turn).
  const to = setTimeout(function () { ctrl.abort(); }, opts.timeoutMs || config.ai.timeoutMs);
  try {
    const body = {
      model: opts.model || config.ai.model,
      max_tokens: opts.maxTokens || config.ai.maxTokens,
      system: opts.system,
      messages: opts.messages || [],
    };
    if (opts.tools && opts.tools.length) body.tools = opts.tools;
    if (opts.toolChoice) body.tool_choice = opts.toolChoice;
    if (opts.extra && typeof opts.extra === 'object') Object.assign(body, opts.extra); // model-specific fields a caller opts into
    if (/^(1|true|yes|on)$/i.test(process.env.AI_SEND_TEMPERATURE || '')) body.temperature = config.ai.temperature;
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal: ctrl.signal,
      headers: { 'content-type': 'application/json', 'x-api-key': config.ai.apiKey, 'anthropic-version': config.ai.anthropicVersion },
      body: JSON.stringify(body),
    });
    const j = await res.json();
    if (!res.ok) { const e = new Error('ai_http_' + res.status); e.status = res.status; e.friendly = (j && j.error && j.error.message) || ('HTTP ' + res.status); throw e; }
    try { require('../usage/usageStore').recordAI({ kind: 'claude', in: j.usage && j.usage.input_tokens, out: j.usage && j.usage.output_tokens, model: body.model }); } catch (e) { /* never block an answer */ }
    return j;
  } finally { clearTimeout(to); }
}

module.exports = { generateAnswer: generateAnswer, usingLive: usingLive, callMessages: callMessages, _extractiveAnswer: extractiveAnswer, _buildClaudeMessages: buildClaudeMessages };
