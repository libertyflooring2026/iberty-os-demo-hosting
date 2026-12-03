'use strict';
/**
 * Embeddings provider abstraction (OPTIONAL).
 *
 * Phase 1 retrieval works with NO embeddings at all — lexical BM25 + synonym
 * expansion + heading boosting (see retrievalService). When an embeddings
 * provider + key is configured, retrieval additionally blends vector cosine
 * similarity for better semantic recall.
 *
 *   EMBEDDINGS_PROVIDER = none (default) | openai | voyage
 *   EMBEDDINGS_MODEL    = e.g. text-embedding-3-small  /  voyage-3-lite
 *   EMBEDDINGS_API_KEY  = SECRET (server-side only)
 *
 * No key => enabled() is false and nothing external is ever called.
 */
const config = require('../config');

function enabled() {
  const p = config.ai.embeddingsProvider;
  return p && p !== 'none' && !!config.ai.embeddingsApiKey && !!config.ai.embeddingsModel;
}

function httpJSON(url, headers, body) {
  const opt = { method: 'POST', headers: Object.assign({ 'Content-Type': 'application/json' }, headers) };
  const ctrl = new AbortController();
  const to = setTimeout(function () { ctrl.abort(); }, config.ai.embeddingsTimeoutMs);
  opt.signal = ctrl.signal;
  opt.body = JSON.stringify(body);
  return fetch(url, opt).then(function (r) {
    return r.json().then(function (j) { if (!r.ok) throw new Error('embeddings_http_' + r.status); return j; });
  }).finally(function () { clearTimeout(to); });
}

/** Embed an array of strings -> array of number[] (or throws). */
async function embed(texts) {
  if (!enabled()) throw new Error('embeddings_disabled');
  const provider = config.ai.embeddingsProvider;
  if (provider === 'openai') {
    const j = await httpJSON('https://api.openai.com/v1/embeddings',
      { Authorization: 'Bearer ' + config.ai.embeddingsApiKey },
      { model: config.ai.embeddingsModel, input: texts });
    return j.data.map(function (d) { return d.embedding; });
  }
  if (provider === 'voyage') {
    const j = await httpJSON('https://api.voyageai.com/v1/embeddings',
      { Authorization: 'Bearer ' + config.ai.embeddingsApiKey },
      { model: config.ai.embeddingsModel, input: texts });
    return j.data.map(function (d) { return d.embedding; });
  }
  throw new Error('unknown_embeddings_provider');
}

function cosine(a, b) {
  let dot = 0, na = 0, nb = 0;
  for (let i = 0; i < a.length; i++) { dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i]; }
  return (na && nb) ? dot / (Math.sqrt(na) * Math.sqrt(nb)) : 0;
}

module.exports = { enabled: enabled, embed: embed, cosine: cosine, provider: function () { return config.ai.embeddingsProvider; } };
