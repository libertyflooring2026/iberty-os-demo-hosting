'use strict';
/**
 * Minimal S3-compatible storage client (zero dependencies) for off-site backups.
 * Works with Cloudflare R2, Backblaze B2, AWS S3, Wasabi … (AWS Signature V4, path-style URLs).
 * Settings (Render environment, never in the code or the browser):
 *   BACKUP_S3_ENDPOINT   e.g. https://<account-id>.r2.cloudflarestorage.com   (AWS: https://s3.<region>.amazonaws.com)
 *   BACKUP_S3_BUCKET     e.g. liberty-os-backups
 *   BACKUP_S3_REGION     R2: auto · B2: e.g. us-east-005 · AWS: e.g. us-east-1
 *   BACKUP_S3_ACCESS_KEY_ID / BACKUP_S3_SECRET_ACCESS_KEY   (a key limited to that one bucket)
 */
const crypto = require('crypto');
const https = require('https');
const http = require('http');
const fs = require('fs');

function hmac(k, s) { return crypto.createHmac('sha256', k).update(s, 'utf8').digest(); }
function sha256hex(s) { return crypto.createHash('sha256').update(s).digest('hex'); }
function enc(s) { return encodeURIComponent(s).replace(/[!'()*]/g, function (c) { return '%' + c.charCodeAt(0).toString(16).toUpperCase(); }); }
function encPath(p) { return p.split('/').map(enc).join('/'); }

/** AWS Signature V4 for one request. Returns the Authorization header value (and the signature, for tests). */
function sign(o) {
  const amzDate = o.amzDate, day = amzDate.slice(0, 8), region = o.region, service = o.service || 's3';
  const headers = {}; Object.keys(o.headers).forEach(function (k) { headers[k.toLowerCase()] = String(o.headers[k]).trim().replace(/\s+/g, ' '); });
  const names = Object.keys(headers).sort();
  const q = o.query || {};
  const canonicalQuery = Object.keys(q).sort().map(function (k) { return enc(k) + '=' + enc(q[k] == null ? '' : String(q[k])); }).join('&');
  const canonical = [o.method, encPath(o.path), canonicalQuery, names.map(function (n) { return n + ':' + headers[n] + '\n'; }).join(''), names.join(';'), o.payloadHash].join('\n');
  const scope = day + '/' + region + '/' + service + '/aws4_request';
  const toSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonical)].join('\n');
  const kSign = hmac(hmac(hmac(hmac('AWS4' + o.secret, day), region), service), 'aws4_request');
  const signature = crypto.createHmac('sha256', kSign).update(toSign, 'utf8').digest('hex');
  return { authorization: 'AWS4-HMAC-SHA256 Credential=' + o.accessKey + '/' + scope + ', SignedHeaders=' + names.join(';') + ', Signature=' + signature, signature: signature, canonical: canonical };
}

function cfg() {
  const e = process.env;
  const c = { endpoint: String(e.BACKUP_S3_ENDPOINT || '').replace(/\/+$/, ''), bucket: e.BACKUP_S3_BUCKET || '', region: e.BACKUP_S3_REGION || 'auto', accessKey: e.BACKUP_S3_ACCESS_KEY_ID || '', secret: e.BACKUP_S3_SECRET_ACCESS_KEY || '' };
  c.configured = !!(c.endpoint && c.bucket && c.accessKey && c.secret);
  return c;
}
function describe() { const c = cfg(); return c.configured ? { configured: true, host: c.endpoint.replace(/^https?:\/\//, ''), bucket: c.bucket, region: c.region } : { configured: false }; }

/** One signed request. body = Buffer | { file, size } (streamed) | undefined. */
function request(method, key, opts) {
  opts = opts || {};
  const c = opts.cfg || cfg();
  if (!c.configured) return Promise.reject(Object.assign(new Error('Off-site backup storage is not set up.'), { code: 'not_configured' }));
  const u = new URL(c.endpoint);
  const p = '/' + c.bucket + (key ? '/' + key : '');
  const amzDate = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const payloadHash = opts.payloadHash || (Buffer.isBuffer(opts.body) ? sha256hex(opts.body) : sha256hex(''));
  const headers = Object.assign({ host: u.host, 'x-amz-date': amzDate, 'x-amz-content-sha256': payloadHash }, opts.headers || {});
  const len = Buffer.isBuffer(opts.body) ? opts.body.length : (opts.body && opts.body.size != null ? opts.body.size : (method === 'PUT' ? 0 : null));
  if (len != null) headers['content-length'] = String(len);
  const s = sign({ method: method, path: p, query: opts.query, headers: headers, payloadHash: payloadHash, amzDate: amzDate, region: c.region, accessKey: c.accessKey, secret: c.secret });
  headers.authorization = s.authorization;
  const qs = opts.query ? '?' + Object.keys(opts.query).sort().map(function (k) { return enc(k) + '=' + enc(String(opts.query[k] == null ? '' : opts.query[k])); }).join('&') : '';
  const mod = u.protocol === 'http:' ? http : https;
  return new Promise(function (resolve, reject) {
    const req = mod.request({ method: method, hostname: u.hostname, port: u.port || (u.protocol === 'http:' ? 80 : 443), path: encPath(p) + qs, headers: headers, timeout: opts.timeoutMs || 30 * 60e3 }, function (res) {
      const ch = []; res.on('data', function (d) { ch.push(d); });
      res.on('end', function () {
        const text = Buffer.concat(ch).toString('utf8');
        if (res.statusCode >= 200 && res.statusCode < 300) return resolve({ status: res.statusCode, headers: res.headers, text: text });
        const m = text.match(/<Code>([^<]+)<\/Code>[\s\S]*?(?:<Message>([^<]*)<\/Message>)?/);
        reject(Object.assign(new Error('Storage said ' + res.statusCode + (m ? ' ' + m[1] + (m[2] ? ': ' + m[2] : '') : '')), { status: res.statusCode, code: m ? m[1] : 'http_' + res.statusCode }));
      });
    });
    req.on('timeout', function () { req.destroy(new Error('Storage did not answer in time.')); });
    req.on('error', reject);
    if (Buffer.isBuffer(opts.body)) req.end(opts.body);
    else if (opts.body && opts.body.file) { const rs = fs.createReadStream(opts.body.file); rs.on('error', function (e) { req.destroy(e); }); rs.pipe(req); }
    else req.end();
  });
}

function fileHashes(file) {
  return new Promise(function (resolve, reject) {
    const a = crypto.createHash('sha256'), b = crypto.createHash('md5'); let n = 0;
    fs.createReadStream(file).on('data', function (c) { a.update(c); b.update(c); n += c.length; }).on('end', function () { resolve({ sha256: a.digest('hex'), md5: b.digest('hex'), size: n }); }).on('error', reject);
  });
}
/** Upload a file; the storage checks it against its SHA-256 (a corrupted upload is refused). */
function putFile(key, file, contentType) {
  return fileHashes(file).then(function (h) {
    return request('PUT', key, { body: { file: file, size: h.size }, payloadHash: h.sha256, headers: { 'content-type': contentType || 'application/octet-stream' } })
      .then(function (r) { return { key: key, size: h.size, sha256: h.sha256, md5: h.md5, etag: String(r.headers.etag || '').replace(/"/g, '') }; });
  });
}
function putText(key, text, contentType) { const b = Buffer.from(text, 'utf8'); return request('PUT', key, { body: b, headers: { 'content-type': contentType || 'text/plain; charset=utf-8' } }); }
function head(key) { return request('HEAD', key).then(function (r) { return { size: Number(r.headers['content-length']), etag: String(r.headers.etag || '').replace(/"/g, ''), lastModified: r.headers['last-modified'] || null }; }); }
function del(key) { return request('DELETE', key); }
function getText(key) { return request('GET', key).then(function (r) { return r.text; }); }
/** All objects under a prefix: [{ key, size, lastModified }]. */
function list(prefix) {
  const out = [];
  function page(token) {
    const q = { 'list-type': '2', prefix: prefix || '' }; if (token) q['continuation-token'] = token;
    return request('GET', '', { query: q }).then(function (r) {
      const re = /<Contents>([\s\S]*?)<\/Contents>/g; let m;
      while ((m = re.exec(r.text))) {
        const x = m[1], g = function (t) { const mm = x.match(new RegExp('<' + t + '>([^<]*)</' + t + '>')); return mm ? mm[1] : ''; };
        out.push({ key: g('Key').replace(/&amp;/g, '&'), size: Number(g('Size')), lastModified: g('LastModified') });
      }
      const next = (r.text.match(/<NextContinuationToken>([^<]+)<\/NextContinuationToken>/) || [])[1];
      return /<IsTruncated>true<\/IsTruncated>/.test(r.text) && next ? page(next) : out;
    });
  }
  return page(null);
}

module.exports = { sign: sign, cfg: cfg, describe: describe, request: request, putFile: putFile, putText: putText, head: head, del: del, getText: getText, list: list, fileHashes: fileHashes };
