'use strict';
/**
 * Links with your own words in emails: [View Our Seller’s Solutions Program](https://…/sellers-solutions).
 * Same rules as the app (public/index.html, lfsLinks):
 *   toHtml   -> the words become a clickable, branded link (inline styles, so Outlook / Gmail / phone mail keep it)
 *   toPlain  -> "View Our Seller’s Solutions Program: https://…"  (text messages, plain-text email part)
 *   fixHtml  -> an already-built HTML email that still contains the [words](url) form gets real links
 *   auto     -> a bare web address typed or filled into an email becomes [words](url) with an accurate description
 *   autoHtml -> the same for an already-built HTML email (text outside links only)
 * Keep the rules (RULES / describe / auto) identical to window.lfsLinks in public/index.html; scripts/test-email-links.js checks they agree.
 */
const LINK_STYLE = 'color:#185FA5;font-weight:bold;text-decoration:underline';
function re() { return /\[([^\]\n]{1,200})\]\(((?:https?:\/\/|mailto:|tel:)[^\s)<"]+)\)/g; }
function esc(t) { return String(t == null ? '' : t).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'); }
function link(words, url) { return '<a href="' + esc(url) + '" target="_blank" style="' + LINK_STYLE + '">' + esc(words) + '</a>'; }
function toPlain(s) { return String(s == null ? '' : s).replace(re(), function (m, t, u) { return t + ': ' + u; }); }
function inline(s) {
  s = String(s == null ? '' : s); const r = re(); let m, out = '', last = 0;
  while ((m = r.exec(s))) { out += esc(s.slice(last, m.index)) + link(m[1], m[2]); last = r.lastIndex; }
  return out + esc(s.slice(last));
}
function toHtml(s) {
  return '<div style="font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#1f2937">' +
    String(s == null ? '' : s).replace(/\r/g, '').split(/\n{2,}/).map(function (p) { return '<p style="margin:0 0 14px 0">' + inline(p).replace(/\n/g, '<br>') + '</p>'; }).join('') + '</div>';
}
// In HTML the text is already escaped; the URL may contain &amp; — keep it as is in the href.
function fixHtml(html) {
  return String(html == null ? '' : html).replace(/\[([^\]\n<]{1,200})\]\(((?:https?:\/\/|mailto:|tel:)[^\s)<"]+)\)/g, function (m, t, u) {
    return '<a href="' + u.replace(/"/g, '&quot;') + '" target="_blank" style="' + LINK_STYLE + '">' + t + '</a>';
  });
}
/* ---- known destinations: the words people click for a link we recognise (first match wins; add one with addRule) ---- */
const RULES = [
  [/\/sellers-solutions(?:[\/?#]|$)/i, 'View Our Seller’s Solutions Program'],
  [/^https?:\/\/(?:g\.page\/r\/[^\/\s]+\/review|search\.google\.com\/local\/writereview|(?:www\.)?google\.com\/maps\/[^\s]*review|g\.co\/kgs\/)/i, 'Leave Us a Google Review'],
  [/\/q\/(?:[a-f0-9]{32}|[a-hj-km-np-z2-9]{10})(?:[\/?#]|$)/i, 'View Your Flooring Proposal'],
  [/\/pay\/[a-z0-9]+|^https?:\/\/pay\.payrillagateway\.com\//i, 'Make a Secure Payment'],
  [/\/invoices?\/[^\s]+/i, 'View Your Invoice'],
  [/\/i\/(?:[a-f0-9]{32}|[a-hj-km-np-z2-9]{10})(?:[\/?#]|$)/i, 'Your Blue Heron Flooring Group invoice'],
  [/\/wo\/[a-f0-9]{16,}/i, 'View the Work Order'],
  [/^https?:\/\/(?:www\.)?oakandstone\.com(?:[\/?#]|$)/i, 'Visit Blue Heron Flooring Group'],
];
function addRule(re, words) { RULES.unshift([re, String(words)]); }   // a custom description for a link of your own
function hostOf(u) { const m = /^https?:\/\/([^\/?#:]+)/i.exec(u); return m ? m[1].replace(/^www\./i, '') : ''; }
/** The words for a web address: a known destination, otherwise an honest "Open <site>" (never a guess about the page). */
function describe(url) {
  for (let i = 0; i < RULES.length; i++) if (RULES[i][0].test(url)) return RULES[i][1];
  const h = hostOf(url); return h ? 'Open ' + h : 'Open this link';
}
const BARE = /https?:\/\/[^\s<>"'\]\[]+/g;
function trimUrl(u) { let tail = ''; for (;;) { const m = /[.,;:!?)]+$/.exec(u); if (!m) break; if (m[0][0] === ')' && /\(/.test(u) && (u.match(/\(/g) || []).length >= (u.match(/\)/g) || []).length) break; tail = m[0] + tail; u = u.slice(0, u.length - m[0].length); } return [u, tail]; }
function safeUrl(u) { return u.replace(/\s/g, '%20').replace(/\)/g, '%29').replace(/\(/g, '%28'); }
/** Plain text -> every bare web address becomes [words](address). Links that already have words, and text already in that form, are left alone. */
function auto(text) {
  const s = String(text == null ? '' : text), md = re(); let out = '', last = 0, m;
  function plain(seg, before) {
    return seg.replace(BARE, function (raw, off) {
      const t = trimUrl(raw), url = t[0], tail = t[1]; if (url.length < 11) return raw;
      const words = describe(url), pre = (before + seg.slice(0, off)).slice(-(words.length + 2));
      if (pre === words + ': ') return raw;                    // "View Our Seller’s Solutions Program: https://…" already has its words
      return '[' + words + '](' + safeUrl(url) + ')' + tail;
    });
  }
  while ((m = md.exec(s))) { out += plain(s.slice(last, m.index), out) + m[0]; last = md.lastIndex; }
  return out + plain(s.slice(last), out);
}
/** An already-built HTML email: bare web addresses in the text (outside any <a>) become real, branded links. */
function autoHtml(html) {
  const parts = String(html == null ? '' : html).split(/(<[^>]*>)/); let inA = 0, href = '';
  return parts.map(function (p) {
    if (p[0] === '<') {
      if (/^<a[\s>]/i.test(p)) { inA++; const h = /href\s*=\s*"([^"]*)"/i.exec(p); href = h ? h[1].replace(/&amp;/g, '&') : ''; }
      else if (/^<\/a\s*>/i.test(p)) inA = Math.max(0, inA - 1);
      return p;
    }
    if (inA) return /^\s*https?:\/\/\S+\s*$/.test(p) && /^https?:\/\//i.test(href) ? esc(describe(href)) : p;   // a link that shows its own address shows words instead
    return p.replace(/https?:\/\/[^\s<>"']+/g, function (raw) {
      const t = trimUrl(raw.replace(/&amp;/g, '&')), url = t[0], tail = t[1]; if (url.length < 11) return raw;
      return link(describe(url), url) + esc(tail);
    });
  }).join('');
}
module.exports = { toPlain: toPlain, toHtml: toHtml, fixHtml: fixHtml, inline: inline, LINK_STYLE: LINK_STYLE, auto: auto, autoHtml: autoHtml, describe: describe, addRule: addRule, RULES: RULES };
