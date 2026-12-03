'use strict';
/**
 * Server-side visibility for Innovation Network and community content.
 * Every list, detail, attachment, comment, reaction, search hit, notification, summary,
 * statistic and install prompt goes through canSeeInnovation / canSeePost. Unauthorized
 * content is answered exactly like content that does not exist (404), so nothing leaks.
 *
 * Actors: { kind: 'retailer', retailer } · { kind: 'hq' } · { kind: 'public' }
 * HQ review access is technical review of SUBMITTED packages only. It is never Liberty Flooring
 * Solutions' retailer access (that is the separate retailer account dlr_lfs, bound by the same rules).
 */
const territory = require('./territory');

function retailerById(state, id) { return state.retailers.find(function (d) { return d.id === id; }) || null; }

function canSeeInnovation(state, actor, inv, now) {
  if (!inv || !actor) return false;
  if (actor.kind === 'hq') return inv.sharing !== 'PRIVATE' && inv.submittedToNetwork !== false; // review only
  if (actor.kind !== 'retailer') return false;
  const me = actor.retailer;
  if (inv.ownerId === me.id) return true;
  if (inv.sharing === 'PRIVATE' || inv.submittedToNetwork === false) return false;
  if (!territory.membershipActive(me, now)) return false; // network content needs an active membership
  if (inv.sharing === 'SHARE_WITH_ALL') return true;
  if (inv.sharing === 'TERRITORY_PROTECTED') {
    if (inv.ownerId === 'hq') return true; // official HQ releases are never territory-restricted
    return territory.eligibility(retailerById(state, inv.ownerId), me, now).allowed;
  }
  return false; // unknown classification: fail closed
}

function canSeePost(state, actor, post, now) {
  if (!post || !actor) return false;
  if (actor.kind === 'hq') return post.visibility !== 'DRAFT'; // moderation view
  if (actor.kind !== 'retailer') return false;
  const me = actor.retailer;
  if (post.authorId === me.id) return true;
  if (post.status === 'held' || post.status === 'removed') return false;
  if (!territory.membershipActive(me, now)) return false;
  if (post.visibility === 'ALL') return true;
  if (post.visibility === 'TERRITORY') return territory.eligibility(retailerById(state, post.authorId), me, now).allowed;
  if (post.visibility === 'SELECTED') return (post.selected || []).indexOf(me.id) !== -1;
  return false; // DRAFT or unknown: author only
}

function visibleInnovations(state, actor, now) { return state.innovations.filter(function (i) { return canSeeInnovation(state, actor, i, now); }); }
function visiblePosts(state, actor, now) { return state.posts.filter(function (p) { return canSeePost(state, actor, p, now); }); }

/** Comments inherit their post's restrictions. */
function visibleComments(state, actor, post, now) {
  if (!canSeePost(state, actor, post, now)) return [];
  return state.comments.filter(function (c) { return c.postId === post.id; });
}

/**
 * Selected-retailer sharing must be explicit and must not silently override protection:
 * picking a retailer that sits inside the author's territory radius requires acknowledgement.
 */
function selectedSharingConflicts(state, author, selectedIds, now) {
  return selectedIds.filter(function (id) {
    const d = retailerById(state, id);
    if (!d) return true;
    return !territory.eligibility(author, d, now).allowed;
  });
}

module.exports = { canSeeInnovation, canSeePost, visibleInnovations, visiblePosts, visibleComments, selectedSharingConflicts, retailerById };
