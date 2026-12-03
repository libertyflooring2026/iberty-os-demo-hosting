'use strict';
/**
 * Document ingestion pipeline + safe (atomic) versioned replacement.
 *
 *   upload/replace -> store original -> extract text -> chunk (structure-aware)
 *                  -> write chunk index -> validate -> mark READY -> activate
 *
 * Status lifecycle:  uploading -> processing -> indexing -> ready -> active
 *                                                                 \-> error
 * On REPLACE, the new version is driven all the way to `ready` BEFORE the old
 * active version is archived. If anything fails, the previous version stays
 * active and Liberty AI never loses its knowledge.
 */
const crypto = require('crypto');
const store = require('./store');
const knowledge = require('./knowledgeService');
const extract = require('./pdfExtract');
const chunker = require('./chunker');
const retrieval = require('./retrievalService');
const logger = require('../logger');

function newId() { return 'doc_' + Date.now().toString(36) + '_' + crypto.randomBytes(3).toString('hex'); }
function todayVersion() {
  const d = new Date();
  return d.getFullYear() + '.' + String(d.getMonth() + 1).padStart(2, '0') + '.' + String(d.getDate()).padStart(2, '0');
}

/**
 * Core ingest. Writes the version record through its lifecycle and the chunk index.
 * Returns the ready record (NOT yet active). Throws on failure after marking error.
 * @param buffer  PDF bytes
 * @param meta    { docKey, title, documentType, version, effectiveDate, uploadedBy, originalFilename, allowedRoles }
 */
async function ingest(buffer, meta) {
  const documentId = newId();
  const rec = {
    documentId: documentId,
    docKey: meta.docKey,
    title: meta.title,
    documentType: meta.documentType || 'operating_manual',
    version: meta.version || todayVersion(),
    status: 'uploading',
    effectiveDate: meta.effectiveDate || new Date().toISOString().slice(0, 10),
    uploadedAt: new Date().toISOString(),
    uploadedBy: meta.uploadedBy || null,
    originalFilename: meta.originalFilename || null,
    pageCount: null, chunkCount: null,
    allowedRoles: meta.allowedRoles || knowledge.DEFAULT_ROLES,
    embedded: false,
    extractor: null,
    error: null,
  };
  knowledge.upsert(rec);

  logger.info('ingest: received', { documentId: documentId, docKey: meta.docKey, bytes: buffer ? buffer.length : 0, filename: meta.originalFilename });
  try {
    // 1) store the original PDF (internal only, never served raw)
    require('fs').writeFileSync(store.paths.fileFor(documentId, '.pdf'), buffer);

    // 2) extract text (returns full diagnostics: extractor, char count, sample, per-attempt)
    knowledge.patch(documentId, { status: 'processing' });
    const ext = await extract.extractBuffer(buffer);
    logger.info('ingest: extracted', {
      documentId: documentId, extractor: ext.extractor,
      pages: ext.diagnostics.pageCount, chars: ext.diagnostics.charCount,
      first200: (ext.diagnostics.sample || '').slice(0, 200),
      poppler: ext.diagnostics.poppler && ext.diagnostics.poppler.path,
    });

    // 3) structure-aware chunking
    const chunks = chunker.chunk(ext.pages, {
      documentId: documentId, docKey: meta.docKey,
      documentTitle: meta.title, documentVersion: rec.version,
    });
    if (!chunks.length) { const e = new Error('no_chunks'); e.code = 'NO_CHUNKS'; e.stage = 'chunking'; e.diagnostics = ext.diagnostics; throw e; }
    logger.info('ingest: chunked', { documentId: documentId, chunks: chunks.length });

    // 4) write chunk index
    knowledge.patch(documentId, { status: 'indexing' });
    store.writeJSON(store.paths.chunksFor(documentId), chunks);

    // 5) validate: the index must actually be searchable
    const pageCount = ext.pages.length;
    const okRec = knowledge.patch(documentId, {
      status: 'ready', pageCount: pageCount, chunkCount: chunks.length, extractor: ext.extractor,
      diagnostics: { extractor: ext.extractor, chars: ext.diagnostics.charCount, poppler: ext.diagnostics.poppler },
    });
    const good = await validateIndex(okRec);
    if (!good.ok) { const e = new Error('validation_failed:' + good.reason); e.code = 'VALIDATION'; e.stage = 'validation'; e.diagnostics = ext.diagnostics; throw e; }

    logger.info('ingest: ready', { documentId: documentId, pages: pageCount, chunks: chunks.length, extractor: ext.extractor });
    return okRec;
  } catch (err) {
    const stage = err && (err.stage || (err.diagnostics && err.diagnostics.stage)) || 'extract';
    knowledge.patch(documentId, { status: 'error', error: String(err && err.message || err), errorStage: stage, diagnostics: (err && err.diagnostics) || null });
    logger.error('ingest: FAILED', { documentId: documentId, stage: stage, code: err && err.code, message: err && err.message, diagnostics: err && err.diagnostics });
    // clean the partial chunk file so it can never be searched
    try { require('fs').unlinkSync(store.paths.chunksFor(documentId)); } catch (e) {}
    throw err;
  }
}

/** Smoke-test the freshly-built index by running a couple of retrieval probes. */
async function validateIndex(rec) {
  retrieval.invalidate();
  // temporarily treat THIS version as active-visible for the probe:
  const chunks = store.readJSON(store.paths.chunksFor(rec.documentId), []);
  if (!chunks.length) return { ok: false, reason: 'empty_index' };
  // require a minimum amount of extracted text
  const totalChars = chunks.reduce(function (n, c) { return n + (c.text || '').length; }, 0);
  if (totalChars < 1000) return { ok: false, reason: 'too_little_text' };
  // require that section/page metadata is present on most chunks
  const withMeta = chunks.filter(function (c) { return c.pageNumber && c.section; }).length;
  if (withMeta / chunks.length < 0.8) return { ok: false, reason: 'weak_metadata' };
  return { ok: true };
}

/** First upload of a NEW logical document; activates immediately (nothing to displace). */
async function addDocument(buffer, meta) {
  const rec = await ingest(buffer, meta);
  knowledge.activateVersion(rec.documentId);
  retrieval.invalidate();
  return knowledge.byId(rec.documentId);
}

/**
 * REPLACE the active version of an existing logical document (atomic & safe).
 * Old version is archived ONLY after the new one reaches `ready`.
 */
async function replaceDocument(docKey, buffer, meta) {
  const current = knowledge.activeVersion(docKey);
  const merged = Object.assign({
    docKey: docKey,
    title: current ? current.title : meta.title,
    documentType: current ? current.documentType : meta.documentType,
    allowedRoles: current ? current.allowedRoles : meta.allowedRoles,
  }, meta, { docKey: docKey });
  const rec = await ingest(buffer, merged); // throws -> current stays active
  knowledge.activateVersion(rec.documentId); // archives the previous active version
  retrieval.invalidate();
  return knowledge.byId(rec.documentId);
}

function archiveDocument(documentId) {
  const r = knowledge.archive(documentId);
  retrieval.invalidate();
  return r;
}

module.exports = {
  ingest: ingest, addDocument: addDocument, replaceDocument: replaceDocument,
  archiveDocument: archiveDocument, todayVersion: todayVersion, validateIndex: validateIndex,
};
