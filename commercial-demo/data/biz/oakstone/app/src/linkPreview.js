'use strict';
// The branded link preview every Oak & Stone link shows when it is texted or emailed:
// the Oak & Stone picture (logo, red stripe, navy band), a clear title, and the solid white logo tile as the small icon.
// Quote links build their own title/description (quoteShare.previewHead) and use the same picture from here.

const IMG_PATH = '/brand/link-preview.png?v=1';   // bump ?v= when the picture changes so phones fetch the new one
const COMPANY = 'Oak & Stone Flooring Co.';

function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
function base(req) { return require('./quoteShare').baseUrl(req); }
function imageUrl(req) { return base(req) + IMG_PATH; }

/** og:image / twitter:image tags for the Oak & Stone picture. */
function imageTags(req) {
  const img = esc(imageUrl(req));
  return '<meta property="og:image" content="' + img + '">\n<meta property="og:image:secure_url" content="' + img + '">\n'
    + '<meta property="og:image:type" content="image/png">\n<meta property="og:image:width" content="1200">\n<meta property="og:image:height" content="630">\n'
    + '<meta property="og:image:alt" content="' + COMPANY + '">\n'
    + '<meta name="twitter:card" content="summary_large_image">\n<meta name="twitter:image" content="' + img + '">';
}

/** The full set of preview tags for a page. opts: { title, desc, path }. */
function tags(req, opts) {
  const t = esc(opts.title), d = esc(opts.desc);
  return '<meta name="description" content="' + d + '">\n<meta name="theme-color" content="#172e56">\n'
    + '<meta property="og:type" content="website">\n<meta property="og:site_name" content="' + COMPANY + '">\n'
    + '<meta property="og:title" content="' + t + '">\n<meta property="og:description" content="' + d + '">\n'
    + (opts.path ? '<meta property="og:url" content="' + esc(base(req) + opts.path) + '">\n' : '')
    + '<meta name="twitter:title" content="' + t + '">\n<meta name="twitter:description" content="' + d + '">\n'
    + imageTags(req);
}

const ICON_TILES = '<link rel="icon" href="/brand/favicon-32.png?v=2" type="image/png" sizes="32x32">\n'
  + '<link rel="icon" href="/brand/icon-192.png?v=2" type="image/png" sizes="192x192">\n'
  + '<link rel="apple-touch-icon" href="/brand/apple-touch-icon.png?v=2">';

/**
 * Put Oak & Stone's link-preview tags into a page. Any preview tags the page already has are replaced (one consistent set),
 * the see-through logo icon is swapped for the solid white tile, and the <title> becomes opts.title.
 */
function apply(html, req, opts) {
  let h = String(html || '');
  h = h.replace(/[ \t]*<meta\s+(?:property="og:[^"]*"|name="twitter:[^"]*"|name="description"|name="theme-color")[^>]*>\s*\n?/gi, '');
  h = h.replace(/[ \t]*<link\s+rel="(?:icon|apple-touch-icon)"[^>]*>\s*\n?/gi, '');
  if (opts.title) h = h.replace(/<title>[^<]*<\/title>/i, function () { return '<title>' + esc(opts.title) + '</title>'; });
  const add = tags(req, opts) + '\n' + ICON_TILES + '\n';
  return h.replace(/<\/head>/i, function () { return add + '</head>'; });
}

/** A tiny page link-preview fetchers get for a link that is a file (the Seller's Solutions flyer), so it shows the same card. */
function stubPage(req, opts, target) {
  return '<!doctype html>\n<html lang="en"><head>\n<meta charset="utf-8">\n<title>' + esc(opts.title) + '</title>\n' + tags(req, opts) + '\n' + ICON_TILES + '\n'
    + '<meta http-equiv="refresh" content="0;url=' + esc(target) + '">\n</head><body><a href="' + esc(target) + '">' + esc(opts.title) + '</a></body></html>';
}

module.exports = { apply, tags, imageTags, imageUrl, stubPage, IMG_PATH, ICON_TILES };
