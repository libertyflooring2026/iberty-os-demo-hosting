'use strict';
/**
 * Hybrid retrieval over ACTIVE knowledge documents.
 *
 *   lexical BM25  +  synonym/alias query expansion  +  heading-field boosting
 *   ( + optional vector cosine when an embeddings provider is configured )
 *
 * Only chunks from ACTIVE documents (optionally filtered by the caller's role)
 * are searched. Returns the top-K chunks with scores and a normalized
 * retrieval `confidence` the caller uses to decide whether to answer at all.
 *
 * An in-memory index is built lazily per active document and cached; it is
 * invalidated whenever the active set changes (see invalidate()).
 */
const store = require('./store');
const knowledge = require('./knowledgeService');
const config = require('../config');
const embeddings = require('./embeddingProvider');

// ---- tokenization ----------------------------------------------------------
const STOP = new Set(('a an the of to for in on at by is are be was were do does did how what when where ' +
  'who why which this that these those i you we they it as or and if then with your our my me not no do we us ' +
  'should can could would will shall may might must about into over under out up down more most very can\'t').split(/\s+/));

function stem(w) {
  return w.replace(/'s$/, '').replace(/(ies)$/, 'y').replace(/(sses)$/, 'ss')
          .replace(/(ing|edly|ed|ly|es|s)$/, function (m) { return w.length > 4 + m.length ? '' : m; });
}
function tokenize(text) {
  return (text.toLowerCase().match(/[a-z0-9][a-z0-9\-]*/g) || [])
    .filter(function (w) { return w.length > 1 && !STOP.has(w); })
    .map(stem);
}

// ---- synonym / alias expansion (SOP vocabulary) ----------------------------
// Maps a stemmed term -> extra stemmed terms, so "complain" also searches
// "service recovery / escalation", "seam" also matches "transition", etc.
const SYN = {};
(function buildSyn() {
  const pairs = [
    ['complaint', 'complain upset unhappy angry service recovery escalation resolve resolution issue problem'],
    ['upset', 'complaint complain concern frustrated service recovery'],
    ['seam', 'seam transition t-seam tseam t seam placement'],
    ['waste', 'waste overage factor factors cut extra'],
    ['photo', 'photo photograph picture image document documentation'],
    ['subfloor', 'subfloor substrate floor prep preparation slab moisture flatness'],
    ['measure', 'measure measuring measurement dimension sketch'],
    ['followup', 'follow-up followup follow proposal reach out contact'],
    ['proposal', 'proposal quote estimate bid follow-up'],
    ['expensive', 'expensive price pricing cost value cheaper competitor why higher'],
    ['price', 'price pricing cost value expensive discount'],
    ['respond', 'respond response reply answer message communication time'],
    ['message', 'message text email call phone communication respond response'],
    ['complaint', 'complaint escalation service recovery'],
    ['lead', 'lead intake qualify qualification prospect inquiry'],
    ['qualify', 'qualify qualification lead intake information collect'],
    ['consultation', 'consultation in-home appointment visit prepare preparation'],
    ['install', 'install installation installer crew jobsite'],
    ['unforeseen', 'unforeseen unexpected condition conditions change order surprise discover'],
    ['damage', 'damage damaged pre-existing existing condition'],
    ['warranty', 'warranty guarantee claim defect'],
    ['decision', 'decision filter choose judgment principle'],
    ['stair', 'stair stairs step steps nose nosing'],
    ['deposit', 'deposit payment collect agreement sign'],
    ['review', 'review rating reputation google feedback'],
  ];
  pairs.forEach(function (p) {
    const key = stem(p[0]);
    const vals = tokenize(p[1]);
    SYN[key] = (SYN[key] || []).concat(vals);
  });
})();

function expand(terms) {
  const out = terms.slice();
  const seen = new Set(terms);
  terms.forEach(function (t) {
    (SYN[t] || []).forEach(function (s) { if (!seen.has(s)) { seen.add(s); out.push(s); } });
  });
  return out;
}

// ---- per-document index (cached) -------------------------------------------
const _index = {}; // documentId -> { chunks, df, N, avgdl, headingDocs }
let _embedCache = {}; // chunkId -> vector (only when embeddings enabled)

function invalidate() { for (const k in _index) delete _index[k]; _embedCache = {}; }

function buildIndex(doc) {
  const chunks = store.readJSON(store.paths.chunksFor(doc.documentId), []);
  const df = Object.create(null);
  let totalLen = 0;
  const prepared = chunks.map(function (c) {
    const bodyTokens = tokenize(c.text);
    const headTokens = tokenize([c.section, c.subsection].filter(Boolean).join(' '));
    const tf = Object.create(null);
    bodyTokens.forEach(function (t) { tf[t] = (tf[t] || 0) + 1; });
    const headSet = new Set(headTokens);
    const seen = new Set();
    Object.keys(tf).forEach(function (t) { if (!seen.has(t)) { df[t] = (df[t] || 0) + 1; seen.add(t); } });
    headTokens.forEach(function (t) { if (!(t in tf)) { df[t] = (df[t] || 0) + 1; } });
    totalLen += bodyTokens.length;
    return { chunk: c, tf: tf, len: bodyTokens.length, head: headSet };
  });
  return { chunks: prepared, df: df, N: prepared.length || 1, avgdl: (totalLen / (prepared.length || 1)) || 1 };
}

function getIndex(doc) {
  if (!_index[doc.documentId]) _index[doc.documentId] = buildIndex(doc);
  return _index[doc.documentId];
}

// ---- BM25 ------------------------------------------------------------------
const K1 = 1.5, B = 0.75, HEAD_BONUS = 2.2;

function bm25ScoreDoc(prep, qTerms, origSet, idx) {
  let score = 0;
  const seenOrig = new Set();
  qTerms.forEach(function (t) {
    const f = prep.tf[t] || 0;
    const inHead = prep.head.has(t);
    if (!f && !inHead) return;
    const n = idx.df[t] || 0.5;
    const idf = Math.log(1 + (idx.N - n + 0.5) / (n + 0.5));
    if (f) {
      const denom = f + K1 * (1 - B + B * (prep.len / idx.avgdl));
      score += idf * (f * (K1 + 1)) / denom;
    }
    if (inHead) score += idf * HEAD_BONUS;              // term appears in the heading -> strong signal
    if (origSet.has(t)) seenOrig.add(t);                // track original (non-synonym) coverage
  });
  return { score: score, coverage: origSet.size ? seenOrig.size / origSet.size : 0 };
}

/**
 * retrieve(question, { role, topK }) -> Promise<{ chunks:[{...meta, score, excerpt}], confidence, matchedDocIds }>
 */
async function retrieve(question, opts) {
  opts = opts || {};
  const topK = opts.topK || config.ai.topK;
  const role = opts.role || null;

  const origTerms = tokenize(question);
  const origSet = new Set(origTerms);
  const qTerms = expand(origTerms);

  const docs = knowledge.activeDocuments(role);
  if (!docs.length) return { chunks: [], confidence: 0, matchedDocIds: [], reason: 'no_active_documents' };

  let scored = [];
  docs.forEach(function (doc) {
    const idx = getIndex(doc);
    idx.chunks.forEach(function (prep) {
      const r = bm25ScoreDoc(prep, qTerms, origSet, idx);
      if (r.score > 0) scored.push({ prep: prep, lexical: r.score, coverage: r.coverage });
    });
  });
  if (!scored.length) return { chunks: [], confidence: 0, matchedDocIds: [], reason: 'no_match' };

  // normalize lexical
  const maxLex = scored.reduce(function (m, s) { return Math.max(m, s.lexical); }, 0) || 1;
  scored.forEach(function (s) { s.lexNorm = s.lexical / maxLex; s.combined = s.lexNorm; });

  // optional vector blend
  if (embeddings.enabled()) {
    try {
      const pool = scored.sort(function (a, b) { return b.lexNorm - a.lexNorm; }).slice(0, Math.min(scored.length, Math.max(topK * 4, 24)));
      const need = pool.filter(function (s) { return !_embedCache[s.prep.chunk.chunkId]; });
      if (need.length) {
        const vecs = await embeddings.embed(need.map(function (s) { return s.prep.chunk.text.slice(0, 2000); }));
        need.forEach(function (s, i) { _embedCache[s.prep.chunk.chunkId] = vecs[i]; });
      }
      const qv = (await embeddings.embed([question]))[0];
      pool.forEach(function (s) {
        const v = _embedCache[s.prep.chunk.chunkId];
        s.vec = v ? embeddings.cosine(qv, v) : 0;
        s.combined = 0.5 * s.lexNorm + 0.5 * Math.max(0, s.vec);
      });
      scored = pool;
    } catch (e) { /* embeddings failed -> silently keep lexical-only */ }
  }

  scored.sort(function (a, b) { return b.combined - a.combined; });
  const top = scored.slice(0, topK);

  // confidence: blend of top combined score and ORIGINAL-term coverage of the best chunk
  const bestCombined = top[0].combined;
  const bestCoverage = Math.max.apply(null, top.map(function (s) { return s.coverage; }));
  const confidence = Math.max(0, Math.min(1, 0.55 * bestCombined + 0.45 * bestCoverage));

  const chunks = top.map(function (s) {
    const c = s.prep.chunk;
    return {
      chunkId: c.chunkId, documentId: c.documentId, docKey: c.docKey,
      documentTitle: c.documentTitle, documentVersion: c.documentVersion,
      section: c.section, subsection: c.subsection, headingPath: c.headingPath,
      pageNumber: c.pageNumber, pageStart: c.pageStart, pageEnd: c.pageEnd,
      text: c.text, score: Number(s.combined.toFixed(4)),
      excerpt: makeExcerpt(c.text, origTerms),
    };
  });
  const matchedDocIds = Array.from(new Set(chunks.map(function (c) { return c.documentId; })));
  return { chunks: chunks, confidence: Number(confidence.toFixed(4)), matchedDocIds: matchedDocIds };
}

function makeExcerpt(text, terms, max) {
  max = max || 320;
  const sentences = text.replace(/\n+/g, ' ').split(/(?<=[.!?])\s+/);
  let best = sentences[0] || text.slice(0, max), bestScore = -1;
  const tset = new Set(terms);
  sentences.forEach(function (s) {
    const toks = tokenize(s);
    let sc = 0; toks.forEach(function (t) { if (tset.has(t)) sc++; });
    if (sc > bestScore) { bestScore = sc; best = s; }
  });
  let ex = best.trim();
  if (ex.length > max) ex = ex.slice(0, max).replace(/\s+\S*$/, '') + '…';
  return ex;
}

/**
 * Can THIS person actually search the manual right now? Runs the same filters and index the AI search uses.
 *   state: ready | no_active_document | access_denied | retrieval_failed
 * The probe is a search built from the document's own first section, so it must find something if the index works.
 */
async function diagnose(role) {
  role = role || null;
  const active = knowledge.activeDocuments(null);
  const readable = knowledge.activeDocuments(role);
  const out = { role: role, state: 'ready', activeDocuments: active.length, readableDocuments: readable.length, documents: [], probe: null, message: '' };
  if (!active.length) { out.state = 'no_active_document'; out.message = 'No knowledge document is active.'; return out; }
  if (!readable.length) {
    out.state = 'access_denied';
    out.message = 'There is an active document, but the sign-in role "' + role + '" is not on its access list (' + active.map(function (d) { return (d.allowedRoles || []).join(', '); }).join(' / ') + ').';
    return out;
  }
  try {
    let probeText = '';
    readable.forEach(function (doc) {
      let idx = getIndex(doc);
      if (!idx.chunks.length && (doc.chunkCount || 0) > 0) { delete _index[doc.documentId]; idx = getIndex(doc); }   // a stale empty cache gets one rebuild
      out.documents.push({ documentId: doc.documentId, title: doc.title, version: doc.version, sections: doc.chunkCount || 0, indexedSections: idx.chunks.length });
      if (!probeText && idx.chunks.length) probeText = idx.chunks.map(function (p) { return [p.chunk.section, p.chunk.subsection].filter(Boolean).join(' '); }).filter(Boolean)[0] || String(idx.chunks[0].chunk.text || '').slice(0, 80);
    });
    if (!out.documents.some(function (x) { return x.indexedSections > 0; })) {
      out.state = 'retrieval_failed'; out.message = 'The active document has no searchable sections on the server (sections file missing or empty).'; return out;
    }
    const r = await retrieve(probeText, { role: role, topK: 3 });
    out.probe = { query: probeText.slice(0, 80), results: r.chunks.length, reason: r.reason || null };
    if (!r.chunks.length) { out.state = 'retrieval_failed'; out.message = 'A test search found nothing (' + (r.reason || 'no results') + ').'; return out; }
    out.message = 'Liberty AI can search ' + readable.map(function (d) { return '“' + d.title + '” v' + d.version; }).join(', ') + '.';
  } catch (e) {
    out.state = 'retrieval_failed'; out.message = 'Search failed: ' + (e && e.message ? e.message : 'unknown error');
  }
  return out;
}

module.exports = { retrieve: retrieve, invalidate: invalidate, tokenize: tokenize, diagnose: diagnose, _makeExcerpt: makeExcerpt };
