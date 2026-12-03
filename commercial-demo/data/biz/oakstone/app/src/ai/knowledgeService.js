'use strict';
/**
 * Knowledge registry + versioning.
 *
 * A "knowledge document" (e.g. the Flooring Consultant Operating Manual) can have
 * many VERSIONS over time. Exactly one version per logical document is `active`;
 * older ones are `archived` and kept for history — never destroyed.
 *
 * Registry record shape (documents.json is an array of these):
 * {
 *   documentId,                // unique per *version*
 *   docKey,                    // stable logical id shared across versions (e.g. "flooring_consultant_manual")
 *   title, documentType,       // "operating_manual", "installer_sop", ...
 *   version, status,           // status: uploading|processing|indexing|ready|active|archived|error
 *   effectiveDate, uploadedAt, uploadedBy, originalFilename,
 *   pageCount, chunkCount,
 *   allowedRoles: [..],        // role-aware foundation (not enforced hard in Phase 1)
 *   embedded: bool,            // whether chunks carry vector embeddings
 *   error                      // last error message when status==='error'
 * }
 *
 * Only ACTIVE documents are used for normal Liberty AI answers.
 */
const store = require('./store');

const DEFAULT_ROLES = ['owner', 'manager', 'flooring_consultant', 'office'];

function all() { return store.readJSON(store.paths.registry, []); }
function save(list) { store.writeJSON(store.paths.registry, list); }

function byId(documentId) { return all().find(function (d) { return d.documentId === documentId; }) || null; }
function versionsOf(docKey) {
  return all().filter(function (d) { return d.docKey === docKey; })
    .sort(function (a, b) { return new Date(b.uploadedAt) - new Date(a.uploadedAt); });
}
// Sign-in roles (team.json: admin / sales) use different names than document access roles
// (owner / manager / flooring_consultant / office / installer / warehouse). Each sign-in role reads
// as the document roles it stands for, so a signed-in employee is not filtered out of every manual.
const ROLE_ALIASES = {
  admin: ['admin', 'owner', 'manager', 'office'],
  sales: ['sales', 'flooring_consultant'],
};
function docRolesFor(role) { return ROLE_ALIASES[role] || [role]; }
function canRead(d, role) {
  if (!role || !Array.isArray(d.allowedRoles) || !d.allowedRoles.length) return true;
  return docRolesFor(role).some(function (r) { return d.allowedRoles.indexOf(r) >= 0; });
}
/** Active documents (optionally filtered to those a role may read). */
function activeDocuments(role) {
  return all().filter(function (d) {
    if (d.status !== 'active') return false;
    return canRead(d, role);
  });
}
/** The current active version for a logical document, if any. */
function activeVersion(docKey) {
  return all().find(function (d) { return d.docKey === docKey && d.status === 'active'; }) || null;
}

function upsert(rec) {
  const list = all();
  const i = list.findIndex(function (d) { return d.documentId === rec.documentId; });
  if (i >= 0) list[i] = rec; else list.push(rec);
  save(list);
  return rec;
}
function patch(documentId, fields) {
  const list = all();
  const i = list.findIndex(function (d) { return d.documentId === documentId; });
  if (i < 0) return null;
  list[i] = Object.assign({}, list[i], fields);
  save(list);
  return list[i];
}

/**
 * Atomic activation: make `documentId` the active version of its docKey and
 * archive the previously-active one. Only called AFTER a new version has been
 * fully parsed/chunked/indexed/validated, so AI never loses its knowledge if a
 * replacement fails mid-way.
 */
function activateVersion(documentId) {
  const rec = byId(documentId);
  if (!rec) return null;
  const list = all();
  list.forEach(function (d) {
    if (d.docKey === rec.docKey) {
      if (d.documentId === documentId) d.status = 'active';
      else if (d.status === 'active') d.status = 'archived';
    }
  });
  save(list);
  return byId(documentId);
}

function archive(documentId) {
  return patch(documentId, { status: 'archived' });
}

/** Public-safe view (no filesystem paths, no raw vectors). */
function publicView(d) {
  if (!d) return null;
  return {
    documentId: d.documentId,
    docKey: d.docKey,
    title: d.title,
    documentType: d.documentType,
    version: d.version,
    status: d.status,
    effectiveDate: d.effectiveDate || null,
    uploadedAt: d.uploadedAt,
    uploadedBy: d.uploadedBy || null,
    originalFilename: d.originalFilename || null,
    pageCount: d.pageCount || null,
    chunkCount: d.chunkCount || null,
    allowedRoles: d.allowedRoles || DEFAULT_ROLES,
    embedded: !!d.embedded,
    extractor: d.extractor || (d.diagnostics && d.diagnostics.extractor) || null,
    error: d.error || null,
    errorStage: d.errorStage || null,
  };
}

module.exports = {
  DEFAULT_ROLES: DEFAULT_ROLES,
  all: all, byId: byId, versionsOf: versionsOf,
  activeDocuments: activeDocuments, activeVersion: activeVersion, canRead: canRead, ROLE_ALIASES: ROLE_ALIASES,
  upsert: upsert, patch: patch, activateVersion: activateVersion, archive: archive,
  publicView: publicView,
};
