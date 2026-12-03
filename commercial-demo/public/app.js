/* Liberty OS commercial demo — single-page app (no build step, no dependencies). */
(function () {
  'use strict';
  var S = { me: null, actors: [], notifs: [], ws: null };
  var app = document.getElementById('app');

  // ---------- helpers ----------
  function esc(s) { return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]; }); }
  function money(c) { if (c == null) return '<span class="insufficient">Insufficient Data</span>'; return '$' + Math.round(c / 100).toLocaleString('en-US'); }
  function pct(v) { return v == null ? '<span class="insufficient">Insufficient Data</span>' : v.toFixed(1) + '%'; }
  function date(s) { if (!s) return ''; var d = new Date(s.length === 10 ? s + 'T12:00:00' : s); return d.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric' }); }
  function ago(s) { var ms = Date.now() - new Date(s).getTime(); var h = Math.round(ms / 3600000); if (h < 1) return 'just now'; if (h < 24) return h + 'h ago'; var d = Math.round(h / 24); return d + 'd ago'; }
  function avatar(a, size) { a = a || {}; return '<span class="avatar" style="background:' + esc(a.color || '#64748b') + (size ? ';width:' + size + 'px;height:' + size + 'px' : '') + '">' + esc(a.letter || '?') + '</span>'; }
  function toast(msg, err) { var t = document.getElementById('toast'); t.textContent = msg; t.className = 'toast on' + (err ? ' err' : ''); clearTimeout(toast._t); toast._t = setTimeout(function () { t.className = 'toast'; }, 3200); }
  function api(method, path, body) {
    return fetch(path, { method: method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined, credentials: 'same-origin' })
      .then(function (r) { return r.json().catch(function () { return {}; }).then(function (j) { if (!r.ok) { var e = new Error(j.message || 'Request failed'); e.status = r.status; e.code = j.error; throw e; } return j; }); });
  }
  function shareLabel(s) { return { PRIVATE: 'Private', TERRITORY_PROTECTED: 'Territory protected', SHARE_WITH_ALL: 'Share with all' }[s] || s; }
  function visLabel(v) { return { ALL: 'All members', TERRITORY: 'Territory protected', SELECTED: 'Selected retailers', DRAFT: 'Private draft' }[v] || v; }
  function certPill(s) {
    var m = { certified: ['green', '✓ Certified'], in_review: ['amber', 'In certification review'], submitted: ['amber', 'Submitted — not certified'], not_submitted: ['', 'Not submitted'], changes_requested: ['red', 'Changes requested'] }[s] || ['', s];
    return '<span class="pill ' + m[0] + '">' + m[1] + '</span>';
  }
  function licPill(st) {
    var m = { active: ['green', 'Evaluation active'], expiring: ['amber', 'Evaluation expiring'], expired: ['red', 'Evaluation expired · read-only'], permanent: ['navy', 'Perpetual license'], invalid: ['red', 'License not verified'], profile: ['blue', 'Founding profile'] }[st] || ['', st];
    return '<span class="pill ' + m[0] + '">' + m[1] + '</span>';
  }
  function copyText(text) {
    if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text).then(function () { toast('Copied to clipboard'); });
    var ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); toast('Copied to clipboard'); } catch (e) { toast('Select the text and copy it', true); }
    document.body.removeChild(ta); return Promise.resolve();
  }
  function download(name, obj) {
    var blob = new Blob([JSON.stringify(obj, null, 2)], { type: 'application/json' });
    var a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click();
    setTimeout(function () { URL.revokeObjectURL(a.href); a.remove(); }, 500);
  }
  function formData(form) { var o = {}; Array.prototype.forEach.call(form.elements, function (el) { if (!el.name) return; if (el.type === 'checkbox') { if (el.dataset.multi) { o[el.name] = o[el.name] || []; if (el.checked) o[el.name].push(el.value); } else o[el.name] = el.checked; } else if (el.type === 'radio') { if (el.checked) o[el.name] = el.value; } else o[el.name] = el.value; }); return o; }
  function modal(title, html, onMount) {
    var bg = document.createElement('div'); bg.className = 'modal-bg';
    bg.innerHTML = '<div class="modal" role="dialog" aria-modal="true"><div class="mh"><h2>' + esc(title) + '</h2><button class="x" aria-label="Close">×</button></div>' + html + '</div>';
    function close() { bg.remove(); document.removeEventListener('keydown', onKey); }
    function onKey(e) { if (e.key === 'Escape') close(); }
    bg.addEventListener('click', function (e) { if (e.target === bg || e.target.classList.contains('x') || e.target.hasAttribute('data-close')) close(); });
    document.addEventListener('keydown', onKey);
    document.body.appendChild(bg); if (onMount) onMount(bg.querySelector('.modal'), close);
    return close;
  }
  function errBox(e) { return '<div class="banner red"><div><div class="bt">' + esc(e.status === 404 ? 'Not available' : 'Something went wrong') + '</div>' + esc(e.status === 404 ? 'This item does not exist or is not available to your retailer.' : e.message) + '</div></div>'; }

  // ---------- boot / actor ----------
  function loadMe() {
    return Promise.all([api('GET', '/api/me'), api('GET', '/api/demo/actors'), api('GET', '/api/notifications').catch(function () { return { notifications: [] }; })]).then(function (r) {
      S.me = r[0]; S.actors = r[1].actors; S.notifs = r[2].notifications;
      if (S.me.hosted) hostedTour();
    });
  }
  function switchActor(id) {
    return api('POST', '/api/demo/actor', { actor: id }).then(loadMe).then(function () {
      S.ws = null; location.hash = homeFor(); render(); toast('Now viewing as ' + S.me.actor.name);
    });
  }
  function homeFor() {
    var a = S.me.actor;
    if (a.kind === 'hq') return '#/hq';
    if (a.kind === 'retailer') return S.me.retailer.profileOnly ? '#/network' : '#/os/dashboard';
    return '#/join';
  }

  // ---------- layout ----------
  function navItems() {
    var a = S.me.actor;
    if (a.kind === 'hq') return [
      ['Headquarters'], ['#/hq', '◧', 'Executive dashboard'], ['#/hq/retailers', '▤', 'Retailers & licenses'], ['#/hq/applications', '✉', 'Retailer applications'], ['#/hq/research', '▥', 'Market research'],
      ['#/hq/innovations', '✓', 'Certification review'], ['#/hq/community', '⚑', 'Community moderation'], ['#/hq/credits', '★', 'Contributor credits'], ['#/hq/bugs', '⚙', 'Bugs & feedback'], ['#/hq/releases', '⇪', 'Release management', 'planned'],
      ['Network'], ['#/territory', '◎', 'Territory management'], ['#/network', '◆', 'Innovation Network'], ['#/community', '☰', 'Retailer community'],
      ['Public'], ['#/join', '↗', 'Product overview & apply'],
    ];
    var prof = S.me.retailer.profileOnly;
    var items = [];
    if (!prof) items.push(['Business OS'], ['#/os/dashboard', '◧', 'Dashboard'], ['#/os/customers', '☺', 'Customers'], ['#/os/quotes', '$', 'Quotes'], ['#/os/jobs', '▦', 'Jobs & schedule'], ['#/os/sales', '↗', 'Sales performance'], ['#/os/profit', '%', 'Profitability'], ['#/os/team', '♟', 'Team & realtors'], ['#/os/catalog', '▤', 'Product catalog']);
    if (!prof && S.me.osPreview && S.me.retailer.letter === 'A') items.push(['Real application'], [S.me.osUrl + '/', '↗', 'Open the real Liberty OS', 'preview']);
    items.push(['Innovation Network'], ['#/network', '◆', 'Innovations'], ['#/community', '☰', 'Retailer community'], ['#/territory', '◎', 'Territory protection']);
    if (!prof) items.push(['Your software'], ['#/license', '⚿', 'License & membership'], ['#/ai', '✦', 'AI Maintenance Center']);
    items.push(['Public'], ['#/join', '↗', 'Product overview']);
    return items;
  }
  function shell(inner) {
    var a = S.me.actor, h = location.hash || '';
    var nav = navItems().map(function (it) {
      if (it.length === 1) return '<div class="sec">' + esc(it[0]) + '</div>';
      var on = h === it[0] || (it[0] !== '#/hq' && h.indexOf(it[0] + '/') === 0);
      return '<a class="nav' + (on ? ' on' : '') + '" href="' + esc(it[0]) + '"' + (/^http/.test(it[0]) ? ' target="_blank" rel="noopener"' : '') + '><span class="ic">' + it[1] + '</span>' + esc(it[2]) + (it[3] ? '<span class="tag">' + esc(it[3]) + '</span>' : '') + '</a>';
    }).join('');
    var opts = S.actors.map(function (x) {
      var label = x.kind === 'retailer' ? (x.letter === 'L' ? 'Liberty Flooring (founding profile)' : 'Retailer ' + x.letter + ' · ' + x.short) : x.name;
      return '<option value="' + esc(x.id) + '"' + (x.id === a.id ? ' selected' : '') + '>' + esc(label) + '</option>';
    }).join('');
    var meAv = a.kind === 'retailer' ? S.me.retailer : a.kind === 'hq' ? { letter: 'HQ', color: '#1b3461' } : { letter: 'V', color: '#6b7280' };
    var nCount = S.notifs.length;
    return '<div class="shell"><aside class="side" id="side"><div class="brand"><img src="/brand/liberty-mark-white.svg" alt=""><div><div style="color:#fff;font-weight:700;font-size:15px">Liberty</div><span class="os">OS</span></div></div>' +
      '<nav>' + nav + '</nav><div class="foot">Commercial demo ' + esc(S.me.builtAt ? '· data built ' + date(S.me.builtAt) : '') + '<br><a href="#" data-act="reset" style="color:#c9d4ea">Reset demo data</a></div></aside><div class="scrim" id="scrim"></div>' +
      '<div class="main"><div class="top"><button class="menu" id="menuBtn" aria-label="Menu">☰</button>' +
      '<form class="search" id="searchForm"><input name="q" placeholder="Search innovations, discussions' + (a.kind === 'retailer' && !S.me.retailer.profileOnly ? ', customers' : '') + '…" aria-label="Search"></form><div class="spacer"></div>' +
      '<div class="quick" title="Quick switch (demo)">' + ['dlr_a', 'dlr_b', 'dlr_c', 'dlr_d', 'hq'].map(function (q) { var x = S.actors.filter(function (y) { return y.id === q; })[0] || {}; return '<button class="qbtn' + (q === a.id ? ' on' : '') + '" data-quick="' + q + '" title="' + esc(x.name || q) + '">' + esc(q === 'hq' ? 'HQ' : x.letter) + '</button>'; }).join('') + '</div>' +
      (tourIdx() == null ? '<button class="btn sm primary" data-tour="start">▶ Guided demo</button>' : '') +
      '<button class="bell" id="bellBtn" aria-label="Notifications">🔔' + (nCount ? '<span class="dot">' + nCount + '</span>' : '') + '</button>' +
      '<div class="switcher" title="Demo account switcher — not real sign-in">' + avatar(meAv) + '<select id="actorSel" aria-label="Switch demo account">' + opts + '</select></div></div>' +
      '<div class="content" id="content">' + inner + '</div></div></div>' + tourBar();
  }
  function bindShell() {
    var sel = document.getElementById('actorSel'); if (sel) sel.onchange = function () { switchActor(sel.value); };
    var sf = document.getElementById('searchForm'); if (sf) sf.onsubmit = function (e) { e.preventDefault(); var q = sf.q.value.trim(); if (q) location.hash = '#/search/' + encodeURIComponent(q); };
    var bell = document.getElementById('bellBtn'); if (bell) bell.onclick = function () { location.hash = '#/notifications'; };
    var mb = document.getElementById('menuBtn'), side = document.getElementById('side'), scrim = document.getElementById('scrim');
    if (mb) mb.onclick = function () { side.classList.add('open'); scrim.classList.add('on'); };
    if (scrim) scrim.onclick = function () { side.classList.remove('open'); scrim.classList.remove('on'); };
    document.querySelectorAll('[data-act="reset"]').forEach(function (el) { el.onclick = function (e) { e.preventDefault(); resetDemo(); }; });
    bindTour();
  }
  function resetDemo() {
    modal('Reset demo data?', '<p class="muted">Rebuilds the fictional dataset: retailers, licenses, innovations, posts and records go back to their starting state. Only this demo is affected.</p><div class="row" style="justify-content:flex-end"><button class="btn" data-close>Cancel</button><button class="btn red" id="doReset">Reset demo</button></div>', function (m, close) {
      m.querySelector('#doReset').onclick = function () { api('POST', '/api/demo/reset').then(loadMe).then(function () { close(); S.ws = null; render(); toast('Demo data reset'); }).catch(function (e) { toast(e.message, true); }); };
    });
  }
  function head(title, sub, actions) { return '<div class="page-head"><div><h1>' + title + '</h1>' + (sub ? '<div class="sub">' + sub + '</div>' : '') + '</div>' + (actions ? '<div class="actions">' + actions + '</div>' : '') + '</div>'; }
  function licenseBanner() {
    if (!S.me.license) return '';
    var l = S.me.license;
    if (l.state === 'expired' || l.state === 'invalid') return '<div class="banner red"><div><div class="bt">Read-only mode</div>' + esc(l.message) + ' <a href="#/license">License options →</a></div></div>';
    if (l.state === 'expiring') return '<div class="banner amber"><div><div class="bt">Evaluation ends in ' + l.daysLeft + ' days</div>Your records stay yours either way. <a href="#/license">See license options →</a></div></div>';
    return '';
  }

  // ---------- router ----------
  function render() {
    if (!S.me) return;
    var h = location.hash || '';
    if (!h || h === '#' || h === '#/') { location.replace(homeFor()); return; }
    var parts = h.slice(2).split('/');
    var a = S.me.actor;
    if (parts[0] === 'join' || a.kind === 'public') { renderSite(); return; }
    app.innerHTML = shell('<div class="empty">Loading…</div>'); bindShell();
    var c = document.getElementById('content');
    var p;
    try {
      if (parts[0] === 'os') p = viewOS(parts[1] || 'dashboard');
      else if (parts[0] === 'network') p = parts[1] === 'submit' ? viewSubmit() : parts[1] ? viewInnovation(parts[1]) : viewNetwork();
      else if (parts[0] === 'community') p = parts[1] ? viewPost(parts[1]) : viewCommunity();
      else if (parts[0] === 'territory') p = viewTerritory();
      else if (parts[0] === 'license') p = viewLicense();
      else if (parts[0] === 'ai') p = viewAI(parts[1] || 'prompts');
      else if (parts[0] === 'notifications') p = viewNotifications();
      else if (parts[0] === 'search') p = viewSearch(decodeURIComponent(parts.slice(1).join('/')));
      else if (parts[0] === 'hq') p = viewHQ(parts[1] || 'overview');
      else p = Promise.resolve(head('Page not found', 'That page is not part of the demo.') + '<a class="btn primary" href="' + homeFor() + '">Go to start</a>');
    } catch (e) { p = Promise.reject(e); }
    Promise.resolve(p).then(function (html) { if (typeof html === 'string') c.innerHTML = html; if (c._bind) { var b = c._bind; c._bind = null; b(c); } })
      .catch(function (e) { c.innerHTML = errBox(e); });
    window.scrollTo(0, 0);
  }
  function bind(fn) { document.getElementById('content')._bind = fn; }
  window.addEventListener('hashchange', render);

  // ---------- retailer business OS ----------
  function ws() { return S.ws ? Promise.resolve(S.ws) : api('GET', '/api/workspace').then(function (w) { S.ws = w; return w; }); }
  function viewOS(sub) {
    if (S.me.actor.kind !== 'retailer' || S.me.retailer.profileOnly) return Promise.resolve(head('Business OS', '') + '<div class="banner blue"><div>The Business OS screens belong to a retailer. Switch to Retailer A, B, C or D to see them.</div></div>');
    return ws().then(function (w) {
      var k = w.summary.kpis, d = S.me.retailer;
      var pre = licenseBanner();
      var sub2 = esc(d.name) + ' · ' + esc((d.locations[0] || {}).label || '') + ' · Liberty OS ' + esc(d.appVersion);
      if (sub === 'dashboard') {
        var sched = w.schedule.slice(0, 6).map(function (s) { return '<li><span class="d">' + date(s.date) + '</span><div><strong>' + esc(s.title) + '</strong><div class="small muted">' + esc(s.customer) + ' · ' + esc(s.installer) + '</div></div></li>'; }).join('');
        var rq = w.quotes.slice(0, 6).map(function (q) { return '<tr><td>' + esc(q.number) + '</td><td>' + esc(q.customerName) + '<div class="tiny soft">' + esc(q.product) + '</div></td><td>' + statusPill(q.status) + '</td><td class="num">' + money(q.priceCents) + '</td></tr>'; }).join('');
        return pre + head(greeting() + ', ' + esc(d.owner.split(' ')[0]), sub2, '<a class="btn" href="#/ai">✦ AI Maintenance Center</a><a class="btn primary" href="#/os/quotes">+ New quote</a>') +
          '<div class="grid g4">' +
          kpi('Open quotes', money(k.openQuotes.valueCents), k.openQuotes.count + ' quotes waiting on clients') +
          kpi('Sold (accepted quotes)', money(k.soldCents), 'Average ticket ' + money(k.avgTicketCents)) +
          kpi('Close rate', pct(k.closeRatePct), esc(k.closeRateBasis)) +
          kpi('Gross margin — verified', pct(k.marginVerifiedPct), k.marginVerifiedJobs + ' closed jobs with verified costs' + (k.jobsAwaitingCosts ? ' · ' + k.jobsAwaitingCosts + ' awaiting bills (excluded, not counted as 0)' : '')) +
          kpi('Gross margin — sold (estimated)', pct(k.marginSoldPct), 'From quoted costs · target ' + w.rules.targetMarginPct + '%') +
          kpi('Balances outstanding', money(k.arOutstandingCents), 'Deposits taken; balances due at completion') +
          kpi('Installs scheduled', String(k.upcomingInstalls), 'Next 2 weeks') +
          kpi('Pricing source', '<span style="font-size:15px">' + esc(w.pricingSource) + '</span>', 'Accounting: ' + esc(w.accountingSystem)) +
          '</div><div class="grid g2" style="margin-top:16px"><div class="card"><div class="ch"><h2>Coming up</h2><a class="more" href="#/os/jobs">Full schedule →</a></div><ul class="timeline">' + sched + '</ul></div>' +
          '<div class="card flush"><div class="ch" style="padding:18px 18px 0"><h2>Recent quotes</h2><a class="more" href="#/os/quotes">All quotes →</a></div><div class="table-wrap"><table><thead><tr><th>#</th><th>Client</th><th>Status</th><th class="num">Price</th></tr></thead><tbody>' + rq + '</tbody></table></div></div></div>';
      }
      if (sub === 'customers') {
        bind(function (c) { var b = c.querySelector('#addCust'); if (b) b.onclick = addCustomer; });
        return pre + head('Customers', w.customers.length + ' clients · shared with the whole team so anyone can help', '<button class="btn primary" id="addCust"' + (w.license.readOnly ? ' disabled' : '') + '>+ Add customer</button>') +
          '<div class="card flush table-wrap"><table><thead><tr><th>Name</th><th>Contact</th><th>Address</th><th>Source</th><th>Added</th></tr></thead><tbody>' +
          w.customers.map(function (c) { return '<tr><td><strong>' + esc(c.name) + '</strong></td><td>' + esc(c.phone) + '<div class="tiny soft">' + esc(c.email) + '</div></td><td class="small">' + esc(c.address) + '</td><td><span class="pill">' + esc(c.source) + '</span></td><td class="small muted">' + date(c.createdAt) + '</td></tr>'; }).join('') + '</tbody></table></div>';
      }
      if (sub === 'quotes') {
        bind(function (c) {
          var b = c.querySelector('#newQuote'); if (b) b.onclick = newQuote;
          c.querySelectorAll('select[data-q]').forEach(function (s) { s.onchange = function () { api('POST', '/api/workspace/quotes/' + s.dataset.q + '/status', { status: s.value }).then(function () { S.ws = null; toast('Quote updated'); render(); }).catch(function (e) { toast(e.message, true); render(); }); }; });
        });
        return pre + head('Quotes', 'Priced from ' + esc(w.pricingSource) + ' with your waste factors, labor minimums and margin', '<button class="btn primary" id="newQuote"' + (w.license.readOnly ? ' disabled' : '') + '>+ New quote</button>') +
          '<div class="card flush table-wrap"><table><thead><tr><th>#</th><th>Client</th><th>Product</th><th class="num">Qty</th><th class="num">Price</th><th class="num">Margin</th><th>Consultant</th><th>Status</th></tr></thead><tbody>' +
          w.quotes.map(function (q) {
            var st = w.license.readOnly ? statusPill(q.status) : '<select data-q="' + esc(q.id) + '" class="pill" style="border:1px solid var(--line)">' + ['Draft', 'Sent', 'Viewed', 'Accepted', 'Declined'].map(function (s) { return '<option' + (s === q.status ? ' selected' : '') + '>' + s + '</option>'; }).join('') + '</select>';
            return '<tr><td>' + esc(q.number) + '</td><td><strong>' + esc(q.customerName) + '</strong><div class="tiny soft">' + date(q.createdAt) + '</div></td><td class="small">' + esc(q.product) + '<div class="tiny soft">+' + q.wastePct + '% waste' + (q.laborMinApplied ? ' · labor minimum applied' : '') + '</div></td><td class="num">' + q.qty.toLocaleString() + ' ' + q.unit + '</td><td class="num">' + money(q.priceCents) + '</td><td class="num">' + pct(q.marginPct) + '</td><td class="small">' + esc(q.sellerName) + '</td><td>' + st + '</td></tr>';
          }).join('') + '</tbody></table></div>';
      }
      if (sub === 'jobs') {
        return pre + head('Jobs & schedule', 'Signed quotes become jobs; installs go on the shared calendar') +
          '<div class="grid g2"><div class="card flush table-wrap"><div class="ch" style="padding:18px 18px 0"><h2>Jobs</h2></div><table><thead><tr><th>Job</th><th>Client</th><th>Install</th><th>Status</th><th class="num">Balance</th></tr></thead><tbody>' +
          w.jobs.map(function (j) { return '<tr><td>' + esc(j.number) + '</td><td>' + esc(j.customerName) + '<div class="tiny soft">' + esc(j.product) + '</div></td><td class="small">' + date(j.installDate) + '<div class="tiny soft">' + esc(j.installer) + '</div></td><td>' + statusPill(j.status) + '</td><td class="num">' + money(j.balanceCents) + '</td></tr>'; }).join('') +
          '</tbody></table></div><div class="card"><div class="ch"><h2>Calendar — next two weeks</h2></div><ul class="timeline">' +
          w.schedule.map(function (s) { return '<li><span class="d">' + date(s.date) + '</span><div><strong>' + esc(s.title) + '</strong><div class="small muted">' + esc(s.customer) + ' · ' + esc(s.installer) + '</div></div></li>'; }).join('') + '</ul></div></div>';
      }
      if (sub === 'sales') {
        return pre + head('Sales performance', 'Close rate is measured per client, not per quote — a client with three options who signs one counts once') +
          '<div class="card flush table-wrap"><table><thead><tr><th>Consultant</th><th class="num">Quotes sent</th><th class="num">Won</th><th class="num">Close rate</th><th class="num">Sold</th><th class="num">Margin sold</th></tr></thead><tbody>' +
          w.summary.sellers.map(function (s) { return '<tr><td><strong>' + esc(s.name) + '</strong></td><td class="num">' + s.quotes + '</td><td class="num">' + s.won + '</td><td class="num">' + pct(s.closeRatePct) + '</td><td class="num">' + money(s.soldCents) + '</td><td class="num">' + pct(s.marginPct) + '</td></tr>'; }).join('') +
          '</tbody></table></div><p class="small muted">In the full product each consultant sees only their own numbers; the owner sees everyone.</p>';
      }
      if (sub === 'profit') {
        var rows = w.summary.jobProfit;
        return pre + head('Profitability', 'Verified margins use entered bills only. A job without bills shows "Insufficient Data" — never 0, never a guess.') +
          '<div class="grid g3" style="margin-bottom:16px">' + kpi('Verified gross margin', pct(k.marginVerifiedPct), k.marginVerifiedJobs + ' jobs') + kpi('Estimated margin (sold)', pct(k.marginSoldPct), 'Quoted cost basis — labelled estimated') + kpi('Jobs awaiting costs', String(k.jobsAwaitingCosts), 'Excluded from verified totals') + '</div>' +
          '<div class="card flush table-wrap"><table><thead><tr><th>Job</th><th>Client</th><th>Status</th><th class="num">Revenue</th><th class="num">Cost</th><th class="num">Margin</th><th>Basis</th></tr></thead><tbody>' +
          rows.map(function (r) { return '<tr><td>' + esc(r.number) + '</td><td>' + esc(r.customerName) + '</td><td>' + statusPill(r.status) + '</td><td class="num">' + money(r.revenueCents) + '</td><td class="num">' + (r.costCents == null ? '<span class="insufficient">Insufficient Data</span>' : money(r.costCents)) + '</td><td class="num">' + pct(r.marginPct) + '</td><td>' + (r.verified ? '<span class="pill green">Verified</span>' : '<span class="pill amber">Not verified</span>') + '</td></tr>'; }).join('') + '</tbody></table></div>';
      }
      if (sub === 'team') {
        return pre + head('Team & realtor relationships', 'Fictional people') + '<div class="grid g2"><div class="card flush table-wrap"><div class="ch" style="padding:18px 18px 0"><h2>Team</h2></div><table><tbody>' +
          w.employees.map(function (e) { return '<tr><td><strong>' + esc(e.name) + '</strong></td><td class="muted">' + esc(e.role) + '</td></tr>'; }).join('') +
          '</tbody></table></div><div class="card flush table-wrap"><div class="ch" style="padding:18px 18px 0"><h2>Realtor partners</h2></div><table><thead><tr><th>Realtor</th><th>Brokerage</th><th class="num">Referrals</th><th>Last contact</th></tr></thead><tbody>' +
          w.realtors.map(function (r) { return '<tr><td><strong>' + esc(r.name) + '</strong></td><td class="small">' + esc(r.brokerage) + '</td><td class="num">' + r.referrals + '</td><td class="small muted">' + date(r.lastContact) + '</td></tr>'; }).join('') + '</tbody></table></div></div>';
      }
      if (sub === 'catalog') {
        return pre + head('Product catalog', 'Fictional, brand-neutral products. Each retailer connects its own authoritative pricing source.') + '<div class="card flush table-wrap"><table><thead><tr><th>SKU</th><th>Product</th><th>Category</th><th>Unit</th><th class="num">Your cost</th></tr></thead><tbody>' +
          w.catalog.map(function (p) { return '<tr><td class="small muted">' + esc(p.sku) + '</td><td><strong>' + esc(p.name) + '</strong></td><td>' + esc(p.category) + '</td><td>' + esc(p.unit) + '</td><td class="num">$' + (p.costCents / 100).toFixed(2) + '</td></tr>'; }).join('') + '</tbody></table></div>';
      }
      return head('Not found', '');
    });
  }
  function greeting() { var h = new Date().getHours(); return h < 12 ? 'Good morning' : h < 17 ? 'Good afternoon' : 'Good evening'; }
  function kpi(label, value, note) { return '<div class="card kpi"><div class="label">' + label + '</div><div class="value">' + value + '</div><div class="note">' + note + '</div></div>'; }
  function statusPill(s) { var c = /Accepted|Completed$|Scheduled/.test(s) ? 'green' : /Declined/.test(s) ? 'red' : /awaiting|Viewed/.test(s) ? 'amber' : /Sent/.test(s) ? 'blue' : ''; return '<span class="pill ' + c + '">' + esc(s) + '</span>'; }
  function addCustomer() {
    modal('Add customer', '<form id="f"><div class="field"><label>Name</label><input name="name" required></div><div class="grid g2"><div class="field"><label>Phone</label><input name="phone"></div><div class="field"><label>Email</label><input name="email" type="email"></div></div><div class="field"><label>Address</label><input name="address"></div><div class="field"><label>Source</label><select name="source"><option>Showroom walk-in</option><option>Realtor referral</option><option>Google</option><option>Repeat client</option><option>Builder</option></select></div><div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Save customer</button></div></form>', function (m, close) {
      m.querySelector('#f').onsubmit = function (e) { e.preventDefault(); api('POST', '/api/workspace/customers', formData(e.target)).then(function (r) { close(); S.ws = null; toast(r.customer.name + ' added'); render(); }).catch(function (er) { toast(er.message, true); }); };
    });
  }
  function newQuote() {
    var w = S.ws;
    modal('New quote', '<form id="f"><div class="field"><label>Client</label><select name="customerId">' + w.customers.map(function (c) { return '<option value="' + esc(c.id) + '">' + esc(c.name) + '</option>'; }).join('') + '</select></div>' +
      '<div class="field"><label>Product</label><select name="sku">' + w.catalog.map(function (p) { return '<option value="' + esc(p.sku) + '">' + esc(p.name) + ' — ' + esc(p.category) + ' (' + p.unit + ')</option>'; }).join('') + '</select></div>' +
      '<div class="grid g3"><div class="field"><label>Quantity</label><input name="qty" type="number" min="1" value="650" required></div><div class="field"><label>Waste %</label><input name="wastePct" type="number" min="0" max="40" placeholder="Your default"><span class="hint">Blank = your rule for this category</span></div><div class="field"><label>Margin %</label><input name="marginPct" type="number" min="0" max="79" step="0.5" value="' + w.rules.targetMarginPct + '"></div></div>' +
      '<p class="small muted">Price = (material with waste + labor, labor minimum applied) ÷ (1 − margin). Calculated on the server with your rules.</p><div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Create quote</button></div></form>', function (m, close) {
      m.querySelector('#f').onsubmit = function (e) { e.preventDefault(); api('POST', '/api/workspace/quotes', formData(e.target)).then(function (r) { close(); S.ws = null; toast('Quote ' + r.quote.number + ' created · $' + Math.round(r.quote.priceCents / 100).toLocaleString()); location.hash = '#/os/quotes'; render(); }).catch(function (er) { toast(er.message, true); }); };
    });
  }

  // ---------- Innovation Network ----------
  var netFilter = { category: '', sharing: '', q: '' };
  function memberBanner(active) {
    if (S.me.actor.kind === 'hq') return '<div class="banner blue"><div><div class="bt">Headquarters review view</div>Headquarters sees submitted packages for certification. This is technical review access — it does not let Liberty Flooring Solutions (a competing retailer) use anyone\'s protected or private work.</div></div>';
    if (!active) return '<div class="banner amber"><div><div class="bt">Innovation Network membership is not active</div>Network content and the retailer community are part of membership. ' + (S.me.retailer && S.me.retailer.locations.some(function (l) { return l.verification !== 'verified'; }) ? 'This retailer\'s business location is also not verified yet, so territory-protected content stays hidden (fails closed). ' : '') + 'Your purchased software and records are unaffected.</div></div>';
    return '';
  }
  function viewNetwork() {
    var qs = Object.keys(netFilter).filter(function (k) { return netFilter[k]; }).map(function (k) { return k + '=' + encodeURIComponent(netFilter[k]); }).join('&');
    return api('GET', '/api/innovations' + (qs ? '?' + qs : '')).then(function (r) {
      bind(function (c) {
        c.querySelectorAll('[data-cat]').forEach(function (el) { el.onclick = function () { netFilter.category = el.dataset.cat; render(); }; });
        c.querySelectorAll('[data-share]').forEach(function (el) { el.onclick = function () { netFilter.sharing = el.dataset.share; render(); }; });
        c.querySelectorAll('[data-inv]').forEach(function (el) { el.onclick = function () { location.hash = '#/network/' + el.dataset.inv; }; });
        var f = c.querySelector('#netSearch'); if (f) f.onsubmit = function (e) { e.preventDefault(); netFilter.q = f.q.value.trim(); render(); };
      });
      var cats = [''].concat(S.me.innovationCategories);
      var canSubmit = S.me.actor.kind === 'retailer' && !S.me.retailer.profileOnly;
      return head('Innovation Network', 'Improvements built by flooring retailers, shared on their terms. What you see here is filtered on the server for your retailer.', canSubmit ? '<a class="btn primary" href="#/network/submit">+ Submit an innovation</a>' : '') +
        memberBanner(r.memberActive) +
        '<div class="chips">' + cats.map(function (c) { return '<button class="chip' + (netFilter.category === c ? ' on' : '') + '" data-cat="' + esc(c) + '">' + esc(c || 'All categories') + '</button>'; }).join('') + '</div>' +
        '<div class="row" style="margin-bottom:16px"><div class="chips" style="margin:0">' + [['', 'Any sharing'], ['SHARE_WITH_ALL', 'Share with all'], ['TERRITORY_PROTECTED', 'Territory protected'], ['PRIVATE', 'My private']].map(function (s) { return '<button class="chip' + (netFilter.sharing === s[0] ? ' on' : '') + '" data-share="' + s[0] + '">' + s[1] + '</button>'; }).join('') + '</div>' +
        '<form id="netSearch" style="margin-left:auto"><input name="q" value="' + esc(netFilter.q) + '" placeholder="Search innovations" class="btn" style="font-weight:400;min-width:220px"></form></div>' +
        (r.innovations.length ? '<div class="grid g3">' + r.innovations.map(invCard).join('') + '</div>' : '<div class="card empty">' + (r.memberActive ? 'No innovations match these filters.' : 'No network content is available to this retailer right now.') + '</div>');
    });
  }
  function invCard(i) {
    return '<div class="card inv-card" data-inv="' + esc(i.id) + '" tabindex="0"><div class="meta"><span class="pill share-' + i.sharing + '">' + shareLabel(i.sharing) + '</span>' + (i.official ? '<span class="pill navy">Official</span>' : '') + (i.mine ? '<span class="pill blue">Yours</span>' : '') + (i.installed ? '<span class="pill green">Installed</span>' : '') + '</div>' +
      '<h3>' + esc(i.name) + '</h3><div class="small muted">' + esc(i.summary) + '</div><div class="meta">' + certPill(i.certification) + '<span class="pill">' + esc(i.category) + '</span></div>' +
      '<div class="by">' + avatar(i.owner, 24) + esc(i.owner.short) + '<span style="margin-left:auto" class="tiny">' + (i.installs ? i.installs + ' installs' : '') + (i.rating ? ' · ★ ' + i.rating.toFixed(1) : '') + '</span></div></div>';
  }
  function viewInnovation(id) {
    return api('GET', '/api/innovations/' + encodeURIComponent(id)).then(function (r) {
      var i = r.innovation, canPrompt = S.me.actor.kind === 'retailer' && !S.me.retailer.profileOnly;
      bind(function (c) {
        var b = c.querySelector('#genPrompt'); if (b) b.onclick = function () {
          b.disabled = true; b.textContent = 'Checking compatibility…';
          api('POST', '/api/innovations/' + encodeURIComponent(i.id) + '/install-prompt').then(function (p) {
            var comp = p.compatibility, cls = { Compatible: 'green', 'Already installed': 'blue', 'Adaptation required': 'amber', 'Conflict detected': 'red', 'Not verified': 'amber' }[comp.result] || '';
            c.querySelector('#promptOut').innerHTML = '<div class="card" style="margin-top:16px"><div class="ch"><h2>Compatibility: <span class="pill ' + cls + '">' + esc(comp.result) + '</span></h2><button class="btn sm more" id="cp">Copy prompt</button></div><ul class="list-plain small">' + comp.findings.map(function (f) { return '<li>' + esc(f) + '</li>'; }).join('') + '</ul><p class="small muted" style="margin:12px 0 8px">Paste this into Claude Code (or another AI coding assistant) inside your Liberty OS folder. It installs on a branch, runs tests and stops — nothing goes live automatically.</p><pre class="prompt" id="pt">' + esc(p.prompt) + '</pre></div>';
            c.querySelector('#cp').onclick = function () { copyText(p.prompt); };
            b.disabled = false; b.textContent = 'Regenerate installation prompt';
          }).catch(function (e) { toast(e.message, true); b.disabled = false; b.textContent = 'Generate installation prompt'; });
        };
      });
      var checks = i.checks || {}, labels = { functionalTesting: 'Functional testing', securityReview: 'Security review', dataIntegrity: 'Data integrity verification', compatibility: 'Compatibility checks', sensitiveScan: 'Sensitive information scan', ipDependencyReview: 'IP & dependency review', installRollback: 'Install & rollback verified' };
      return '<a href="#/network" class="small">← Innovation Network</a>' +
        head(esc(i.name), esc(i.summary), canPrompt ? '<button class="btn primary" id="genPrompt">Generate installation prompt</button>' : '') +
        '<div class="row" style="margin:-6px 0 18px"><span class="pill share-' + i.sharing + '">' + shareLabel(i.sharing) + '</span>' + certPill(i.certification) + (i.official ? '<span class="pill navy">Official Liberty OS release</span>' : '') + (i.installed ? '<span class="pill green">Installed on your system</span>' : '') + '<span class="row small muted" style="gap:6px">' + avatar(i.owner, 22) + esc(i.owner.name) + '</span>' + (i.installs ? '<span class="small muted">' + i.installs + ' installs' + (i.rating ? ' · ★ ' + i.rating.toFixed(1) + ' (' + i.ratingCount + ')' : '') + '</span>' : '') + '</div>' +
        '<div class="grid g2"><div class="stack"><div class="card"><h2>Business problem</h2><p>' + esc(i.problem) + '</p><h3>Benefits</h3><ul class="list-plain">' + (i.benefits || []).map(function (b) { return '<li>' + esc(b) + '</li>'; }).join('') + '</ul></div>' +
        (i.attachments ? '<div class="card"><h2>Screenshots</h2><div class="grid g2" style="margin-top:10px">' + [1, 2].slice(0, i.attachments).map(function (n) { return '<img alt="Preview ' + n + '" style="width:100%;border-radius:10px;border:1px solid var(--line)" src="/api/innovations/' + esc(i.id) + '/screenshot/' + n + '">'; }).join('') + '</div><p class="tiny soft">Illustrative previews generated for the demo.</p></div>' : '') +
        '<div class="card"><h2>History</h2><ul class="timeline">' + (i.history || []).map(function (h) { return '<li><span class="d">' + date(h.at) + '</span><div>' + esc(h.note) + '<div class="tiny soft">' + esc(h.by) + '</div></div></li>'; }).join('') + '</ul></div></div>' +
        '<div class="stack"><div class="card flush"><div class="ch" style="padding:18px 18px 0"><h2>Package</h2></div><table><tbody>' +
        [['Modules', (i.modules || []).join(', ')], ['Files', (i.files || []).join(', ') || '—'], ['Dependencies', i.dependencies], ['Compatible versions', i.compatibleVersions], ['Database changes', i.dbChanges], ['Security', i.security], ['Automated tests', (i.tests || []).join(', ') || 'None yet'], ['Rollback', i.rollback], ['Financial logic', i.touchesFinancialLogic ? 'Yes — quote totals' : 'No']].map(function (r) { return '<tr><td class="small muted" style="width:38%">' + r[0] + '</td><td class="small">' + esc(r[1]) + '</td></tr>'; }).join('') + '</tbody></table></div>' +
        '<div class="card"><h2>Certification checks</h2><p class="small muted">Certified only after every check has passed with recorded evidence.</p><ul class="timeline">' + Object.keys(labels).map(function (k) { var ev = (i.evidence || {})[k]; return '<li><span>' + (checks[k] === true ? '✅' : '⬜') + '</span><div>' + labels[k] + (ev ? '<div class="tiny soft">' + esc(ev.text) + '</div>' : '') + '</div></li>'; }).join('') + '</ul></div></div></div><div id="promptOut"></div>';
    });
  }
  function viewSubmit() {
    if (S.me.actor.kind !== 'retailer' || S.me.retailer.profileOnly) return Promise.resolve(head('Submit an innovation', '') + '<div class="banner blue"><div>Switch to a retailer to submit an innovation.</div></div>');
    bind(function (c) {
      var f = c.querySelector('#subF');
      function syncAuth() { var v = formData(f).sharing; c.querySelector('#authBox').style.display = v && v !== 'PRIVATE' ? '' : 'none'; }
      f.querySelectorAll('input[name=sharing]').forEach(function (r) { r.onchange = syncAuth; }); syncAuth();
      f.onsubmit = function (e) { e.preventDefault(); var d = formData(f); api('POST', '/api/innovations', d).then(function (r) { toast(d.sharing === 'PRIVATE' ? 'Saved privately — not uploaded' : 'Submitted for certification'); location.hash = '#/network/' + r.innovation.id; }).catch(function (er) { toast(er.message, true); }); };
    });
    var opt = function (v, t, d) { return '<label class="check card" style="margin:0 0 8px;padding:12px"><input type="radio" name="sharing" value="' + v + '"' + (v === 'PRIVATE' ? ' checked' : '') + '><div><strong>' + t + '</strong><div class="small muted">' + d + '</div></div></label>'; };
    return '<a href="#/network" class="small">← Innovation Network</a>' + head('Submit an innovation', 'Share an improvement you built. Nothing is uploaded unless you choose a sharing level and authorize it.') + licenseBanner() +
      '<form id="subF" class="grid g2"><div class="card"><div class="field"><label>Name</label><input name="name" required placeholder="e.g. Measure-day photo notes"></div><div class="field"><label>Description</label><input name="summary" required></div><div class="field"><label>Business problem solved</label><textarea name="problem" required></textarea></div><div class="field"><label>Business benefits (one per line)</label><textarea name="benefits"></textarea></div>' +
      '<div class="grid g2"><div class="field"><label>Category</label><select name="category">' + S.me.innovationCategories.map(function (c) { return '<option>' + esc(c) + '</option>'; }).join('') + '</select></div><div class="field"><label>Affected modules</label><input name="modules" placeholder="quotes, jobs"></div></div>' +
      '<div class="field"><label>Database changes</label><input name="dbChanges" placeholder="None / additive fields…"></div><div class="field"><label>Security considerations</label><input name="security"></div><div class="field"><label>Rollback procedure</label><input name="rollback"></div><div class="field"><label>Dependencies</label><input name="dependencies" placeholder="None"></div>' +
      '<p class="tiny soft">Source code, screenshots, AI installation prompt and tests are attached from your install in the full product (prototype: metadata only).</p></div>' +
      '<div><div class="card"><h2 style="margin-bottom:10px">Sharing classification</h2>' +
      opt('PRIVATE', 'Private', 'Stays on your install only. Never uploaded to the network.') +
      opt('TERRITORY_PROTECTED', 'Territory protected', 'Only members outside the reciprocal protection radius can see or install it.') +
      opt('SHARE_WITH_ALL', 'Share with all', 'Available to every eligible member, wherever they are.') +
      '<div id="authBox"><label class="check"><input type="checkbox" name="authorizeSubmission"><span>I authorize Liberty OS Headquarters to review this package for certification and to distribute it under the classification above, with the reuse rights in the contribution agreement.</span></label></div>' +
      '<div class="row" style="justify-content:flex-end;margin-top:10px"><a class="btn" href="#/network">Cancel</a><button class="btn primary">Save</button></div></div>' +
      '<div class="banner blue" style="margin-top:16px"><div>Submitting and certification are free. Certified contributions can earn membership credits after review.</div></div></div></form>';
  }

  // ---------- community ----------
  var comFilter = { topic: '', q: '' };
  function viewCommunity() {
    var qs = []; if (comFilter.topic) qs.push('topic=' + encodeURIComponent(comFilter.topic)); if (comFilter.q) qs.push('q=' + encodeURIComponent(comFilter.q));
    return Promise.all([api('GET', '/api/posts' + (qs.length ? '?' + qs.join('&') : '')), api('GET', '/api/community/summary'), api('GET', '/api/demo/actors')]).then(function (r) {
      var posts = r[0].posts, sum = r[1], retailers = r[2].actors.filter(function (a) { return a.kind === 'retailer' && a.id !== S.me.actor.id; });
      var canPost = S.me.actor.kind === 'retailer' && r[0].memberActive;
      bind(function (c) {
        c.querySelectorAll('[data-topic]').forEach(function (el) { el.onclick = function () { comFilter.topic = el.dataset.topic; render(); }; });
        var sf = c.querySelector('#comSearch'); sf.onsubmit = function (e) { e.preventDefault(); comFilter.q = sf.q.value.trim(); render(); };
        bindReactions(c);
        var f = c.querySelector('#composer');
        if (f) {
          var vis = f.querySelector('[name=visibility]'); vis.onchange = function () { f.querySelector('#selBox').style.display = vis.value === 'SELECTED' ? '' : 'none'; };
          f.onsubmit = function (e) {
            e.preventDefault(); var d = formData(f);
            var send = function (ack) { if (ack) d.acknowledgeTerritory = true; api('POST', '/api/posts', d).then(function (res) { toast(res.held ? 'Held for moderator review (community rules)' : 'Posted'); comFilter = { topic: '', q: '' }; render(); }).catch(function (er) {
              if (er.code === 'territory_acknowledgement_required') { modal('Share inside your territory?', '<p>' + esc(er.message) + '</p><div class="row" style="justify-content:flex-end"><button class="btn" data-close>Go back</button><button class="btn red" id="ack">Share explicitly</button></div>', function (m, close) { m.querySelector('#ack').onclick = function () { close(); send(true); }; }); }
              else toast(er.message, true);
            }); };
            send(false);
          };
        }
      });
      var topics = [''].concat(S.me.topics);
      return head('Retailer community', 'A private network for independent flooring business owners. Every post, comment, search result and summary respects its visibility.') + memberBanner(r[0].memberActive) +
        '<div class="grid" style="grid-template-columns:minmax(0,1fr) 300px;align-items:start" id="comGrid"><div class="stack">' +
        (canPost ? '<form class="card composer" id="composer"><div class="row" style="margin-bottom:10px">' + avatar(S.me.retailer) + '<strong>Start a discussion</strong></div><div class="field"><input name="title" placeholder="Title" required></div><div class="field"><textarea name="body" placeholder="Share a challenge, an idea or a win…" required></textarea></div>' +
          '<div class="grid g2"><div class="field"><label>Topic</label><select name="topic">' + S.me.topics.map(function (t) { return '<option>' + esc(t) + '</option>'; }).join('') + '</select></div><div class="field"><label>Who can see this</label><select name="visibility"><option value="ALL">All members</option><option value="TERRITORY">Territory protected</option><option value="SELECTED">Selected retailers</option><option value="DRAFT">Private draft</option></select></div></div>' +
          '<div id="selBox" style="display:none" class="field"><label>Selected retailers</label>' + retailers.map(function (d) { return '<label class="check"><input type="checkbox" data-multi="1" name="selected" value="' + esc(d.id) + '">' + esc(d.name) + '</label>'; }).join('') + '</div>' +
          '<div class="row" style="justify-content:flex-end"><button class="btn primary">Post</button></div></form>' : '') +
        '<div class="row"><div class="chips" style="margin:0;flex:1">' + topics.map(function (t) { return '<button class="chip' + (comFilter.topic === t ? ' on' : '') + '" data-topic="' + esc(t) + '">' + esc(t || 'All topics') + '</button>'; }).join('') + '</div></div>' +
        '<form id="comSearch"><input name="q" value="' + esc(comFilter.q) + '" placeholder="Search discussions" class="btn" style="font-weight:400;width:100%"></form>' +
        '<div class="card flush">' + (posts.length ? posts.map(function (p) { return postHtml(p, false); }).join('') : '<div class="empty">No discussions match.</div>') + '</div></div>' +
        '<div class="stack"><div class="card"><div class="ch"><h3>✦ Network briefing</h3><span class="pill amber more">prototype</span></div><p class="small muted">' + esc(sum.basis) + '</p>' + (sum.topTopics.length ? '<div class="small"><strong>Most active:</strong> ' + sum.topTopics.map(esc).join(' · ') + '</div>' : '') + '<ul class="list-plain small" style="margin-top:8px">' + sum.highlights.map(function (h) { return '<li><a href="#/community/' + esc(h.id) + '">' + esc(h.title) + '</a> <span class="soft">— ' + esc(h.author) + ', ' + h.comments + ' replies</span></li>'; }).join('') + '</ul></div>' +
        '<div class="card"><h3>Community rules</h3><p class="small muted" style="margin-bottom:6px">Members may be competitors. Discussions must never coordinate prices, wages, bids, customer or market allocation, or boycotts. Territory protection is not permission to coordinate.</p><p class="tiny soft">Posts that look like coordination are held for review automatically. Rules are pending legal review before launch.</p></div></div></div>';
    });
  }
  function postHtml(p, full) {
    var r = p.reactions || {};
    var react = ['like', 'insightful', 'helpful'].map(function (k) { var lab = { like: '👍', insightful: '💡', helpful: '🙌' }[k]; return '<button class="react' + (p.myReaction === k ? ' on' : '') + '" data-react="' + k + '" data-post="' + esc(p.id) + '" title="' + k + '">' + lab + ' ' + (r[k] || 0) + '</button>'; }).join('');
    var status = p.status === 'held' ? '<span class="pill amber">Held for review</span>' : p.status === 'removed' ? '<span class="pill red">Removed</span>' : '';
    return '<div class="post"><div class="ph">' + avatar(p.author) + '<div><div class="who">' + esc(p.author.name) + '</div><div class="tiny soft">' + ago(p.createdAt) + ' · ' + esc(p.topic) + (p.editedAt ? ' · edited' : '') + '</div></div><div style="margin-left:auto" class="row">' + status + '<span class="pill ' + (p.visibility === 'TERRITORY' ? 'red' : p.visibility === 'ALL' ? '' : 'blue') + '">' + visLabel(p.visibility) + '</span></div></div>' +
      (full ? '<div class="title">' + esc(p.title) + '</div>' : '<a class="title" style="display:block" href="#/community/' + esc(p.id) + '">' + esc(p.title) + '</a>') +
      '<div class="body">' + esc(full ? p.body : p.body.length > 260 ? p.body.slice(0, 260) + '…' : p.body) + '</div>' +
      (p.selected ? '<div class="tiny soft" style="margin-top:6px">Shared with: ' + p.selected.map(function (s) { return esc(s.short); }).join(', ') + '</div>' : '') +
      '<div class="bar">' + (S.me.actor.kind === 'retailer' ? react : '<span class="small muted">👍 ' + (r.like || 0) + ' · 💡 ' + (r.insightful || 0) + ' · 🙌 ' + (r.helpful || 0) + '</span>') + (full ? '' : '<a class="small" style="margin-left:8px" href="#/community/' + esc(p.id) + '">💬 ' + p.commentCount + ' comment' + (p.commentCount === 1 ? '' : 's') + '</a>') + '</div></div>';
  }
  function bindReactions(c) {
    c.querySelectorAll('[data-react]').forEach(function (b) { b.onclick = function (e) { e.preventDefault(); var t = b.classList.contains('on') ? '' : b.dataset.react; api('POST', '/api/posts/' + b.dataset.post + '/react', { type: t }).then(function () { render(); }).catch(function (er) { toast(er.message, true); }); }; });
  }
  function viewPost(id) {
    return api('GET', '/api/posts/' + encodeURIComponent(id)).then(function (r) {
      var p = r.post, isRetailer = S.me.actor.kind === 'retailer';
      bind(function (c) {
        bindReactions(c);
        var f = c.querySelector('#cmF'); if (f) f.onsubmit = function (e) { e.preventDefault(); api('POST', '/api/posts/' + p.id + '/comments', formData(f)).then(function () { toast('Comment added'); render(); }).catch(function (er) { toast(er.message, true); }); };
        var rep = c.querySelector('#rep'); if (rep) rep.onclick = function () { modal('Report this post', '<form id="rf"><div class="field"><label>Reason</label><select name="reason"><option>Possible coordination of pricing or bids</option><option>Off-topic or spam</option><option>Disrespectful</option><option>Shares private information</option></select></div><div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>Cancel</button><button class="btn red">Report</button></div></form>', function (m, close) { m.querySelector('#rf').onsubmit = function (e) { e.preventDefault(); api('POST', '/api/posts/' + p.id + '/report', formData(e.target)).then(function () { close(); toast('Reported to moderators'); }).catch(function (er) { close(); toast(er.message, true); }); }; }); };
        var ed = c.querySelector('#edit'); if (ed) ed.onclick = function () { modal('Edit post', '<form id="ef"><div class="field"><label>Title</label><input name="title" value="' + esc(p.title) + '"></div><div class="field"><label>Message</label><textarea name="body">' + esc(p.body) + '</textarea></div><div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Save</button></div></form>', function (m, close) { m.querySelector('#ef').onsubmit = function (e) { e.preventDefault(); api('PATCH', '/api/posts/' + p.id, formData(e.target)).then(function () { close(); toast('Post updated'); render(); }).catch(function (er) { toast(er.message, true); }); }; }); };
        var del = c.querySelector('#del'); if (del) del.onclick = function () { modal('Delete this post?', '<p class="muted">The post and its comments will be removed from the community.</p><div class="row" style="justify-content:flex-end"><button class="btn" data-close>Cancel</button><button class="btn red" id="dy">Delete</button></div>', function (m, close) { m.querySelector('#dy').onclick = function () { api('DELETE', '/api/posts/' + p.id).then(function () { close(); toast('Post deleted'); location.hash = '#/community'; }).catch(function (er) { toast(er.message, true); }); }; }); };
      });
      return '<a href="#/community" class="small">← Retailer community</a><div class="card flush" style="margin-top:12px">' + postHtml(p, true) +
        '<div style="padding:0 18px 12px" class="row">' + (p.mine ? '<button class="btn sm" id="edit">Edit</button><button class="btn sm" id="del">Delete</button>' : isRetailer ? '<button class="btn sm ghost" id="rep">⚑ Report</button>' : '') + '</div>' +
        '<div style="padding:0 18px 16px"><h3 style="margin-bottom:4px">' + p.comments.length + ' comment' + (p.comments.length === 1 ? '' : 's') + '</h3>' +
        p.comments.map(function (cm) { return '<div class="comment">' + avatar(cm.author, 28) + '<div class="cb"><div class="small"><strong>' + esc(cm.author.name) + '</strong> <span class="soft">' + ago(cm.createdAt) + '</span></div><div>' + esc(cm.body) + '</div></div></div>'; }).join('') +
        (isRetailer ? '<form id="cmF" class="comment" style="align-items:flex-start">' + avatar(S.me.retailer, 28) + '<div class="cb"><textarea name="body" required placeholder="Write a reply…" style="width:100%;border:1px solid var(--line);border-radius:9px;padding:9px;min-height:60px"></textarea><div class="row" style="justify-content:flex-end;margin-top:6px"><button class="btn primary sm">Reply</button></div></div></form>' : '') +
        '<p class="tiny soft">Comments inherit this post\'s visibility: ' + visLabel(p.visibility) + '.</p></div></div>';
    });
  }

  // ---------- territory ----------
  function viewTerritory() {
    return api('GET', '/api/territory').then(function (t) {
      bind(function (c) {
        var f = c.querySelector('#calc');
        function run() { var d = formData(f); api('GET', '/api/territory/calc?a=' + encodeURIComponent(d.a) + '&b=' + encodeURIComponent(d.b) + '&d=' + encodeURIComponent(d.d)).then(function (r) { c.querySelector('#calcOut').innerHTML = r.reason === 'invalid_input' ? '<span class="muted">Enter all three numbers.</span>' : '<div class="calc-out" style="color:' + (r.allowed ? 'var(--green)' : 'var(--red)') + '">' + (r.allowed ? '✓ Both may access each other\'s protected innovations' : '✕ Neither may access the other\'s protected innovations') + '</div><div class="small muted">Required separation = larger radius = ' + r.requiredMiles + ' mi. Distance ' + r.separationMiles + ' mi is ' + (r.allowed ? 'greater than' : 'not greater than') + ' ' + r.requiredMiles + ' mi.</div>'; }); }
        f.oninput = run; run();
        c.querySelectorAll('[data-ex]').forEach(function (b) { b.onclick = function () { var v = b.dataset.ex.split(','); f.a.value = v[0]; f.b.value = v[1]; f.d.value = v[2]; run(); }; });
      });
      var rule = '<div class="card"><h2>The reciprocal rule</h2><p>Any retailer can buy Liberty OS and join the network — even two stores across the street from each other. Territory protection only controls who can see <em>territory-protected</em> innovations and discussions.</p><div class="banner blue" style="margin:12px 0"><div><div class="bt">Required separation = the larger of the two retailers\' protection radii</div>Access is allowed only when the verified distance between the two businesses is greater than that.</div></div><ul class="list-plain small"><li>Distance is the straight-line (great-circle) distance between verified business locations.</li><li>Multi-location retailers: the closest pair of locations decides.</li><li>An unverified location, unknown plan or inactive membership on either side means <strong>no access</strong> (fails closed).</li><li>Enforced on the server for listings, details, search, notifications, attachments, comments, summaries, statistics, install prompts and direct links.</li><li>Downloaded source code cannot be recalled when a membership changes — that limitation is documented in the agreements.</li></ul></div>';
      var calc = '<div class="card"><h2>Try it</h2><form id="calc" class="grid g3" style="margin-top:12px"><div class="field"><label>Retailer A radius (mi)</label><select name="a"><option>50</option><option>100</option><option>200</option></select></div><div class="field"><label>Retailer B radius (mi)</label><select name="b"><option>50</option><option selected>100</option><option>200</option></select></div><div class="field"><label>Distance apart (mi)</label><input name="d" type="number" value="75" min="0"></div></form><div id="calcOut"></div><div class="row" style="margin-top:12px"><button class="btn sm" data-ex="50,100,75">Example: 50 + 100 mi, 75 apart</button><button class="btn sm" data-ex="50,50,75">Example: 50 + 50 mi, 75 apart</button></div></div>';
      if (t.me) {
        var plans = t.plans.map(function (p) { return '<div class="price-card' + (p.plan === t.me.plan ? '" style="border-color:var(--navy)' : '') + '"><div class="small muted">' + p.radius + '-mile protection</div><div class="p">$' + (p.monthlyCents / 100) + '<span class="small muted">/mo</span></div>' + (p.plan === t.me.plan ? '<span class="pill navy">Your plan</span>' : '') + '</div>'; }).join('');
        return head('Territory protection', esc(t.me.name) + ' · ' + t.me.radius + '-mile reciprocal protection · membership ' + (t.me.membershipActive ? 'active' : 'not active')) +
          '<div class="grid g2">' + rule + '<div class="stack">' + calc + '<div class="card"><h2>Your locations</h2><ul class="timeline">' + t.me.locations.map(function (l) { return '<li><span>' + (l.verification === 'verified' ? '✅' : '⏳') + '</span><div>' + esc(l.label) + '<div class="tiny soft">' + (l.verification === 'verified' ? 'Verified business location' : 'Verification pending — protected content stays hidden until verified') + '</div></div></li>'; }).join('') + '</ul></div><div class="grid g3">' + plans + '</div></div></div>';
      }
      var names = t.retailers;
      var matrix = '<div class="card flush table-wrap"><div class="ch" style="padding:18px 18px 0"><h2>Who can see whose territory-protected content</h2></div><p class="small muted" style="padding:0 18px">Row = content owner · column = retailer trying to see it. Computed live by the same server function the network uses.</p><table class="matrix"><thead><tr><th></th>' + names.map(function (d) { return '<th>' + avatar(d, 26) + '<div class="tiny">' + esc(d.short) + '</div><div class="tiny soft">' + (d.radius || '?') + ' mi</div></th>'; }).join('') + '</tr></thead><tbody>' +
        t.matrix.map(function (row, i) { return '<tr><th style="text-align:left">' + avatar(names[i], 22) + ' ' + esc(names[i].short) + '</th>' + row.map(function (cell) { if (!cell) return '<td class="self">—</td>'; return '<td class="' + (cell.allowed ? 'yes' : 'no') + '" title="' + esc(cell.reason) + '">' + (cell.allowed ? '✓' : '✕') + '<div class="tiny" style="font-weight:400">' + (cell.separationMiles != null ? cell.separationMiles + ' / ' + cell.requiredMiles + ' mi' : esc(cell.reason.replace(/_/g, ' '))) + '</div></td>'; }).join('') + '</tr>'; }).join('') + '</tbody></table></div>';
      var locs = '<div class="card flush table-wrap"><table><thead><tr><th>Retailer</th><th>Plan</th><th>Membership</th><th>Location</th><th>Verification</th></tr></thead><tbody>' + names.map(function (d) { return '<tr><td>' + esc(d.name) + '</td><td>' + (d.radius || '?') + ' mi</td><td>' + (d.membershipActive ? '<span class="pill green">' + esc(d.membershipStatus) + '</span>' : '<span class="pill red">' + esc(d.membershipStatus) + '</span>') + '</td><td class="small">' + d.locations.map(function (l) { return esc(l.label); }).join('<br>') + '</td><td>' + d.locations.map(function (l) { return l.verification === 'verified' ? '<span class="pill green">verified</span>' : '<span class="pill amber">' + esc(l.verification) + ' — fails closed</span>'; }).join(' ') + '</td></tr>'; }).join('') + '</tbody></table></div>';
      return head('Territory management', 'Headquarters view of plans, verified locations and the live eligibility matrix') + '<div class="stack">' + matrix + '<div class="grid g2">' + rule + calc + '</div>' + locs + '</div>';
    });
  }

  // ---------- license ----------
  function viewLicense() {
    if (S.me.actor.kind !== 'retailer' || S.me.retailer.profileOnly) return Promise.resolve(head('License & membership', '') + '<div class="banner blue"><div>Switch to a retailer to see its license.</div></div>');
    return api('GET', '/api/license').then(function (L) {
      var st = L.status, m = L.membership, perpetual = st.state === 'permanent';
      bind(function (c) {
        var b = c.querySelector('#buy'); if (b) b.onclick = function () {
          modal('Purchase perpetual license (simulated)', '<p>This converts the evaluation into a <strong>perpetual license</strong> for <strong>$14,995</strong> one time.</p><ul class="list-plain small"><li>Never expires. No remote kill switch. No licensing server needed.</li><li>Includes 90 days of complimentary standard Innovation Network membership (50-mile).</li><li>Membership is optional afterwards; cancelling it never affects the software.</li></ul><div class="banner amber" style="margin-top:12px"><div><div class="bt">Demo — no payment is collected</div>No card is requested and nothing is charged.</div></div><label class="check"><input type="checkbox" id="cf"> I understand this is a simulated transaction.</label><div class="row" style="justify-content:flex-end"><button class="btn" data-close>Cancel</button><button class="btn primary" id="go">Complete simulated purchase</button></div>', function (mm, close) {
            mm.querySelector('#go').onclick = function () { if (!mm.querySelector('#cf').checked) { toast('Please confirm first', true); return; } api('POST', '/api/license/purchase', { confirmSimulated: true }).then(loadMe).then(function () { close(); S.ws = null; toast('Perpetual license issued'); render(); }).catch(function (e) { toast(e.message, true); }); };
          });
        };
        c.querySelectorAll('[data-plan]').forEach(function (btn) { btn.onclick = function () {
          var plan = btn.dataset.plan;
          var p = L.plans.find(function (x) { return x.plan === plan; });
          var price = m.status === 'complimentary' ? (p.complimentaryAddOnCents ? '+$' + p.complimentaryAddOnCents / 100 + '/month during your complimentary period' : 'included during your complimentary period') : '$' + p.monthlyCents / 100 + '/month';
          modal('Change to ' + p.radius + '-mile protection?', '<p>Price: <strong>' + price + '</strong>.</p><p class="small muted">Nothing is billed automatically — billing starts only with your explicit consent. (Demo: no billing.)</p><label class="check"><input type="checkbox" id="ok"> I consent to this plan change.</label><div class="row" style="justify-content:flex-end"><button class="btn" data-close>Cancel</button><button class="btn primary" id="go">Change plan</button></div>', function (mm, close) {
            mm.querySelector('#go').onclick = function () { api('POST', '/api/membership/plan', { plan: plan, consent: mm.querySelector('#ok').checked }).then(loadMe).then(function () { close(); toast('Plan changed (simulated)'); render(); }).catch(function (e) { toast(e.message, true); }); };
          });
        }; });
      });
      var stateCard = '<div class="card"><div class="ch"><h2>Software license</h2><span class="more">' + licPill(st.state) + '</span></div><p>' + esc(st.message) + '</p>' +
        (L.license ? '<table><tbody><tr><td class="small muted">License ID</td><td class="small">' + esc(L.license.licenseId) + '</td></tr><tr><td class="small muted">Type</td><td class="small">' + (perpetual ? 'Perpetual ownership license' : 'Founding retailer evaluation (6 months)') + '</td></tr><tr><td class="small muted">Install</td><td class="small">' + esc(L.license.instanceId) + '</td></tr><tr><td class="small muted">Started</td><td class="small">' + date(L.license.startsAt) + '</td></tr><tr><td class="small muted">Ends</td><td class="small">' + (L.license.expiresAt ? date(L.license.expiresAt) + (st.daysLeft != null ? ' (' + st.daysLeft + ' days)' : '') : '<strong>Never</strong>') + '</td></tr>' + ((L.license.extensions || []).length ? '<tr><td class="small muted">Extensions</td><td class="small">' + L.license.extensions.map(function (x) { return '+' + x.days + ' days — ' + esc(x.reason); }).join('<br>') + '</td></tr>' : '') + '</tbody></table>' : '') +
        '<p class="tiny soft" style="margin-top:10px">🔏 Signed license ' + esc(L.tokenPreview || '') + '<br>' + esc(L.verification) + '</p>' +
        (!perpetual ? '<div class="row" style="margin-top:12px"><button class="btn primary" id="buy">Purchase perpetual license — $14,995 (simulated)</button></div>' : '') + '</div>';
      var what = perpetual ? '<div class="banner green"><div><div class="bt">You own this software</div>Perpetual internal use, unlimited users, full editable source. It keeps running even if Liberty OS headquarters ceased to exist.</div></div>' :
        st.readOnly ? '<div class="banner red"><div><div class="bt">Read-only — nothing was deleted</div>Every customer, quote, job and report is still here, and you can export everything. Purchase to restore editing, or ask headquarters about an extension.</div></div>' : '<div class="banner blue"><div><div class="bt">What happens when the evaluation ends</div>If you don\'t purchase, the app becomes read-only. Your records and exports stay available; expiration never deletes business data.</div></div>';
      var mem = '<div class="card"><div class="ch"><h2>Innovation Network membership</h2><span class="more">' + (m.active ? '<span class="pill green">' + esc(m.status) + '</span>' : '<span class="pill red">' + esc(m.status) + '</span>') + '</span></div><p class="small">' + esc(m.basis) + (m.endsAt ? ' · ' + (m.active ? 'ends ' : 'ended ') + date(m.endsAt) : '') + '</p><p class="small muted">Optional and separate from the software. Cancelling keeps your purchased application and every innovation you already installed.</p>' +
        '<div class="grid g3" style="margin-top:10px">' + L.plans.map(function (p) { var cur = p.plan === m.plan; return '<div class="price-card"' + (cur ? ' style="border-color:var(--navy)"' : '') + '><div class="small muted">' + p.radius + '-mile</div><div class="p">$' + p.monthlyCents / 100 + '<span class="small muted">/mo</span></div>' + (m.status === 'complimentary' ? '<div class="tiny soft">' + (p.complimentaryAddOnCents ? '+$' + p.complimentaryAddOnCents / 100 + '/mo while complimentary' : 'Included while complimentary') + '</div>' : '') + (cur ? '<span class="pill navy" style="margin-top:6px">Current</span>' : (m.active ? '<button class="btn sm" style="margin-top:6px" data-plan="' + p.plan + '">Switch</button>' : '')) + '</div>'; }).join('') + '</div></div>';
      var hist = '<div class="card"><h2>License history</h2><ul class="timeline">' + L.history.map(function (h) { return '<li><span class="d">' + date(h.issuedAt) + '</span><div>' + (h.type === 'perpetual' ? 'Perpetual license issued' : 'Evaluation license issued · ends ' + date(h.expiresAt)) + '<div class="tiny soft">' + esc(h.id) + '</div></div></li>'; }).join('') + L.transactions.map(function (t) { return '<li><span class="d">' + date(t.at) + '</span><div>$' + (t.amountCents / 100).toLocaleString() + ' perpetual purchase<div class="tiny soft">' + esc(t.note) + '</div></div></li>'; }).join('') + '</ul></div>';
      return head('License & membership', 'Your software ownership and your optional network membership are separate') + what + '<div class="grid g2"><div class="stack">' + stateCard + hist + '</div><div class="stack">' + mem + '<div class="card"><h3>Your data, always</h3><p class="small muted">Export every record at any time — in every license state.</p><button class="btn" id="exp">Export all records (JSON)</button></div></div></div>';
    }).then(function (html) { var prev = document.getElementById('content')._bind; bind(function (c) { if (prev) prev(c); var e = c.querySelector('#exp'); if (e) e.onclick = exportAll; }); return html; });
  }
  function exportAll() { api('GET', '/api/workspace/export').then(function (d) { download('liberty-os-export-' + S.me.retailer.letter + '.json', d); toast('Export downloaded'); }).catch(function (e) { toast(e.message, true); }); }

  // ---------- AI Maintenance Center ----------
  function viewAI(tab) {
    if (S.me.actor.kind !== 'retailer' || S.me.retailer.profileOnly) return Promise.resolve(head('AI Maintenance Center', '') + '<div class="banner blue"><div>Each retailer has its own AI Maintenance Center. Switch to a retailer to see it.</div></div>');
    return Promise.all([api('GET', '/api/ai/overview'), api('GET', '/api/innovations')]).then(function (r) {
      var o = r[0], invs = r[1].innovations.filter(function (i) { return !i.mine; });
      var tabs = [['prompts', 'Development prompts'], ['health', 'System health'], ['history', 'Customization history'], ['backup', 'Backup & restore'], ['bug', 'Report a bug'], ['capabilities', 'What\'s included']];
      var t = '<div class="tabs">' + tabs.map(function (x) { return '<a href="#/ai/' + x[0] + '" class="' + (tab === x[0] ? 'on' : '') + '">' + x[1] + '</a>'; }).join('') + '</div>';
      var body = '';
      if (tab === 'prompts') {
        bind(function (c) {
          c.querySelectorAll('form[data-kind]').forEach(function (f) { f.onsubmit = function (e) {
            e.preventDefault(); var kind = f.dataset.kind, d = formData(f), out = f.parentNode.querySelector('.out');
            var p = kind === 'install' ? api('POST', '/api/innovations/' + encodeURIComponent(d.inv) + '/install-prompt').then(function (x) { return { prompt: x.prompt, comp: x.compatibility }; }) : api('POST', '/api/ai/prompt', { kind: kind, input: d });
            p.then(function (x) { out.innerHTML = (x.comp ? '<div class="small" style="margin:8px 0">Compatibility: <strong>' + esc(x.comp.result) + '</strong></div>' : '') + '<div class="row" style="justify-content:flex-end;margin:8px 0"><button type="button" class="btn sm cp">Copy prompt</button></div><pre class="prompt">' + esc(x.prompt) + '</pre>'; out.querySelector('.cp').onclick = function () { copyText(x.prompt); }; }).catch(function (er) { toast(er.message, true); });
          }; });
        });
        var gen = function (kind, title, desc, field, ph) { return '<div class="card"><h2>' + title + '</h2><p class="small muted">' + desc + '</p><form data-kind="' + kind + '">' + field + '<button class="btn primary">Generate prompt</button></form><div class="out"></div></div>'; };
        body = '<div class="banner blue"><div>Prompts are built from <strong>your</strong> install: version ' + esc(o.install.version) + ', your business rules, your ' + S.me.retailer.letter + ' customizations, installed packages and your systems of record. Paste them into Claude Code or another AI coding assistant. Nothing runs or deploys automatically.</div></div><div class="grid g2">' +
          gen('feature', '✦ Build a feature', 'Describe what you want in plain words.', '<div class="field"><textarea name="goal" placeholder="Add a badge on the quote screen showing the next open install day for the right crew."></textarea></div>') +
          gen('customization', '⚙ Customize the application', 'Change a rule or behaviour to fit how your store works.', '<div class="field"><textarea name="change" placeholder="Change our tile waste to 12% and apply carpet labor minimums per room."></textarea></div>') +
          gen('bug', '🐞 Investigate a bug', 'Describe what went wrong; the prompt compares against the clean release.', '<div class="field"><textarea name="symptom" placeholder="The stair quote total is one step short on pie stairs."></textarea></div>') +
          gen('install', '◆ Install an innovation', 'Pick a network package you are eligible for.', '<div class="field"><select name="inv">' + invs.map(function (i) { return '<option value="' + esc(i.id) + '">' + esc(i.name) + ' — ' + esc(i.owner.short) + '</option>'; }).join('') + '</select></div>') + '</div>';
      } else if (tab === 'health') {
        body = '<div class="card flush"><div class="ch" style="padding:18px 18px 0"><h2>System health checks</h2><span class="pill amber more">prototype</span></div><table><tbody>' + o.healthChecks.map(function (h) { return '<tr><td style="width:36px">' + (h.status === 'ok' ? '✅' : '⚠️') + '</td><td><strong>' + esc(h.name) + '</strong><div class="small muted">' + esc(h.detail) + '</div></td></tr>'; }).join('') + '</tbody></table></div><p class="small muted">Read-only checks on this retailer\'s records. Nothing is repaired automatically.</p>';
      } else if (tab === 'history') {
        body = '<div class="card"><h2>Code provenance</h2><p class="small muted">Every change to this install is recorded: official release, official updates, network packages and your own customizations. Bug investigations compare against the clean official release.</p><ul class="timeline">' + o.provenance.map(function (p) { return '<li><span class="d">' + (p.date ? date(p.date) : '') + '</span><div><span class="pill ' + (p.kind === 'Official release' ? 'navy' : p.kind === 'Retailer customization' ? 'amber' : 'green') + '">' + esc(p.kind) + '</span> <strong>' + esc(p.title) + '</strong>' + (p.files.length ? '<div class="tiny soft">' + p.files.map(esc).join(', ') + '</div>' : '') + '</div></li>'; }).join('') + '</ul></div>';
      } else if (tab === 'backup') {
        bind(function (c) { c.querySelector('#bk').onclick = exportAll; });
        body = '<div class="grid g2"><div class="card"><h2>Backup</h2><p class="small muted">Download every record for this retailer. Works in every license state, including read-only.</p><button class="btn primary" id="bk">Download full backup</button></div><div class="card"><h2>Restore &amp; undo</h2><span class="pill">planned</span><p class="small muted" style="margin-top:8px">Restore into a scratch copy, verify, then switch — and one-click undo of the last change. On the roadmap; not part of this demo.</p></div></div>';
      } else if (tab === 'bug') {
        bind(function (c) {
          var f = c.querySelector('#bugF');
          f.onsubmit = function (e) { e.preventDefault(); var d = formData(f); api('POST', '/api/bugs/preview', d).then(function (x) {
            var pv = x.preview;
            modal('Review before sending', '<p class="small muted">This is exactly what headquarters will receive.</p><div class="card" style="box-shadow:none"><strong>' + esc(pv.title) + '</strong><div class="small" style="white-space:pre-wrap;margin-top:6px">' + esc(pv.description) + '</div><div class="tiny soft" style="margin-top:8px">Module: ' + esc(pv.module) + ' · version ' + esc(pv.appVersion) + ' · customizations: ' + esc(pv.customizations.join(', ') || 'none') + '</div></div><p class="tiny soft">' + esc(pv.included) + '</p><div class="row" style="justify-content:flex-end"><button class="btn" data-close>Edit</button><button class="btn primary" id="send">Approve &amp; send</button></div>', function (mm, close) {
              mm.querySelector('#send').onclick = function () { api('POST', '/api/bugs', Object.assign({}, d, { approved: true })).then(function () { close(); f.reset(); toast('Sanitized report sent to headquarters'); }).catch(function (er) { toast(er.message, true); }); };
            });
          }).catch(function (er) { toast(er.message, true); }); };
        });
        body = '<div class="grid g2"><form class="card" id="bugF"><h2>Report a bug to headquarters</h2><div class="field"><label>What went wrong</label><input name="title" required></div><div class="field"><label>Module</label><select name="module"><option>quotes</option><option>jobs</option><option>scheduling</option><option>payments</option><option>reports</option><option>other</option></select></div><div class="field"><label>Details</label><textarea name="description" placeholder="Steps, what you expected, what happened. Emails, phone numbers and amounts are removed automatically."></textarea></div><button class="btn primary">Preview sanitized report</button></form>' +
          '<div class="card"><h3>How responsibility is decided</h3><ul class="list-plain small"><li>Reproduced on the clean official release → Liberty OS defect: repair package is free, no membership needed.</li><li>Only on your customized install → self-service repair tools and prompts (optional paid help).</li><li>From a network package → corrected package when available.</li><li>Not reproducible → <strong>Undetermined</strong>. Nobody is blamed without evidence.</li></ul><p class="tiny soft">Nothing is sent until you approve the sanitized preview. Source code, customer, employee and financial records and credentials are never sent.</p></div></div>';
      } else {
        body = '<div class="card flush"><table><thead><tr><th>Capability</th><th>Status in this demo</th></tr></thead><tbody>' + o.capabilities.map(function (x) { var c = /demo-ready/.test(x.status) ? 'green' : /planned/.test(x.status) ? '' : 'amber'; return '<tr><td>' + esc(x.name) + '</td><td><span class="pill ' + c + '">' + esc(x.status) + '</span></td></tr>'; }).join('') + '</tbody></table></div>';
      }
      return head('AI Maintenance Center', 'Maintain and extend your own Liberty OS with an AI coding assistant — no developer required for routine changes') + t + body;
    });
  }

  // ---------- notifications & search ----------
  function viewNotifications() {
    return api('GET', '/api/notifications').then(function (r) {
      return head('Notifications', 'Only items you are allowed to see') + '<div class="card flush">' + (r.notifications.length ? r.notifications.map(function (n) { var ic = { license: '⚿', membership: '◎', comment: '💬', reaction: '👍', innovation: '◆', application: '✉', certification: '✓', moderation: '⚑' }[n.kind] || '•'; return '<a class="notif" href="' + esc(n.link) + '"><span>' + ic + '</span><div><div>' + esc(n.text) + '</div><div class="tiny soft">' + (n.at ? ago(n.at) : '') + '</div></div></a>'; }).join('') : '<div class="empty">You\'re all caught up.</div>') + '</div>';
    });
  }
  function viewSearch(q) {
    return api('GET', '/api/search?q=' + encodeURIComponent(q)).then(function (r) {
      return head('Search: "' + esc(q) + '"', r.results.length + ' result' + (r.results.length === 1 ? '' : 's') + ' you are allowed to see') + '<div class="card flush">' + (r.results.length ? r.results.map(function (x) { return '<a class="notif" href="' + esc(x.link) + '"><span class="pill ' + (x.type === 'innovation' ? 'blue' : x.type === 'post' ? '' : 'green') + '">' + esc(x.type) + '</span><div><strong>' + esc(x.title) + '</strong><div class="small muted">' + esc(x.snippet) + '</div></div></a>'; }).join('') : '<div class="empty">No results.</div>') + '</div>';
    });
  }

  // ---------- headquarters ----------
  function viewHQ(tab) {
    if (S.me.actor.kind !== 'hq') return Promise.resolve(head('Headquarters', '') + '<div class="banner blue"><div>Switch to "Liberty OS Headquarters" in the account switcher.</div></div>');
    return api('GET', '/api/hq/overview').then(function (o) {
      var M = o.metrics, act = function (fn) { return function (e) { fn(e); }; };
      var after = function (msg) { return function () { toast(msg); loadMe().then(render); }; };
      var fail = function (e) { toast(e.message, true); };
      var retailerRows = o.retailers.map(function (d) {
        var actions = d.profileOnly ? '<span class="tiny soft">Profile only</span>' :
          (['active', 'expiring', 'expired'].indexOf(d.licenseState) !== -1 ? '<button class="btn sm" data-ext="' + d.id + '">Extend</button> <button class="btn sm" data-conv="' + d.id + '">Convert to perpetual</button> ' : '') +
          (d.membershipActive ? '<button class="btn sm ghost" data-mem="' + d.id + '" data-to="cancelled">Cancel membership</button>' : '<button class="btn sm ghost" data-mem="' + d.id + '" data-to="complimentary">Restore membership</button>');
        return '<tr><td><div class="row" style="gap:8px;flex-wrap:nowrap">' + avatar(d, 28) + '<div><strong>' + esc(d.name) + '</strong><div class="tiny soft">' + esc(d.city) + ', ' + esc(d.state) + (d.founding ? ' · Founding retailer' : '') + '</div></div></div></td><td>' + licPill(d.licenseState) + (d.daysLeft != null && d.licenseState !== 'expired' ? '<div class="tiny soft">' + d.daysLeft + ' days left</div>' : '') + '</td><td>' + (d.radius || '?') + ' mi<div class="tiny soft">' + esc(d.membership.status) + (d.membershipActive ? '' : ' (inactive)') + '</div></td><td class="small">' + d.locationVerification.map(function (v) { return v === 'verified' ? '<span class="pill green">verified</span>' : '<span class="pill amber">' + esc(v) + '</span>'; }).join(' ') + '</td><td>' + actions + '</td></tr>';
      }).join('');
      var retailersTable = '<div class="card flush table-wrap"><table><thead><tr><th>Retailer</th><th>License</th><th>Territory plan</th><th>Location</th><th>Actions (simulated)</th></tr></thead><tbody>' + retailerRows + '</tbody></table></div>';
      bind(function (c) {
        c.querySelectorAll('[data-ext]').forEach(function (b) { b.onclick = function () { modal('Extend evaluation', '<form id="xf"><div class="field"><label>Extend by (days, max 90)</label><input name="days" type="number" min="1" max="90" value="30"></div><div class="field"><label>Reason (recorded)</label><input name="reason" value="Founding retailer requested time to finish evaluating scheduling" required></div><div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Issue signed extension</button></div></form>', function (m, close) { m.querySelector('#xf').onsubmit = function (e) { e.preventDefault(); api('POST', '/api/hq/licenses/' + b.dataset.ext + '/extend', formData(e.target)).then(function () { close(); after('Extension issued')(); }).catch(fail); }; }); }; });
        c.querySelectorAll('[data-conv]').forEach(function (b) { b.onclick = function () { api('POST', '/api/hq/licenses/' + b.dataset.conv + '/convert').then(after('Converted to perpetual (simulated)')).catch(fail); }; });
        c.querySelectorAll('[data-mem]').forEach(function (b) { b.onclick = function () { api('POST', '/api/hq/memberships/' + b.dataset.mem, { status: b.dataset.to }).then(after('Membership updated — software license unaffected')).catch(fail); }; });
        c.querySelectorAll('[data-chk]').forEach(function (b) { b.onchange = function () {
          if (!b.checked) { api('POST', '/api/hq/innovations/' + b.dataset.inv + '/check', { check: b.dataset.chk, value: false }).then(after('Check cleared')).catch(fail); return; }
          b.checked = false;
          modal('Evidence for this check', '<p class="small muted">A check counts as passed only with evidence: what was run or reviewed, by whom, and the result.</p><form id="evf"><div class="field"><textarea name="evidence" required placeholder="e.g. Package tests 14/14 pass on clean 1.0.0 (run 11/26, HQ QA)"></textarea></div><div class="row" style="justify-content:flex-end"><button type="button" class="btn" data-close>Cancel</button><button class="btn primary">Record evidence</button></div></form>', function (m, close) {
            m.querySelector('#evf').onsubmit = function (e) { e.preventDefault(); api('POST', '/api/hq/innovations/' + b.dataset.inv + '/check', { check: b.dataset.chk, value: true, evidence: formData(e.target).evidence }).then(function () { close(); after('Check passed with evidence')(); }).catch(fail); };
          });
        }; });
        c.querySelectorAll('[data-cert]').forEach(function (b) { b.onclick = function () { api('POST', '/api/hq/innovations/' + b.dataset.cert + '/certify').then(after('Certified')).catch(fail); }; });
        c.querySelectorAll('[data-mod]').forEach(function (b) { b.onclick = function () { api('POST', '/api/hq/moderation/' + b.dataset.mod, { action: b.dataset.a }).then(after('Moderation recorded')).catch(fail); }; });
        c.querySelectorAll('[data-app]').forEach(function (s) { s.onchange = function () { api('POST', '/api/hq/applications/' + s.dataset.app, { status: s.value }).then(after('Application updated')).catch(fail); }; });
        c.querySelectorAll('[data-crd]').forEach(function (b) { b.onclick = function () { api('POST', '/api/hq/credits/' + b.dataset.crd + '/' + b.dataset.a).then(after('Credit ' + b.dataset.a + 'd')).catch(fail); }; });
        var cf = c.querySelector('#crF'); if (cf) cf.onsubmit = function (e) { e.preventDefault(); var d = formData(cf); var v = d.pair.split('|'); api('POST', '/api/hq/credits', { retailerId: v[0], innovationId: v[1], tier: d.tier }).then(after('Credit proposed — pending approval')).catch(fail); };
        c.querySelectorAll('form[data-bug]').forEach(function (f) { f.onsubmit = function (e) { e.preventDefault(); api('POST', '/api/hq/bugs/' + f.dataset.bug, formData(f)).then(after('Bug classification saved')).catch(fail); }; });
      });
      var pending = o.innovations.filter(function (i) { return i.certificationStatus !== 'certified'; });
      var labels = { functionalTesting: 'Functional', securityReview: 'Security', dataIntegrity: 'Data integrity', compatibility: 'Compatibility', sensitiveScan: 'Sensitive scan', ipDependencyReview: 'IP & deps', installRollback: 'Install/rollback' };
      var certCard = function (list) { return list.length ? list.map(function (i) { return '<div class="card"><div class="ch"><div><h3><a href="#/network/' + esc(i.id) + '">' + esc(i.name) + '</a></h3><div class="tiny soft">' + esc(i.owner.name) + ' · ' + shareLabel(i.sharing) + '</div></div><span class="more">' + certPill(i.certificationStatus) + '</span></div><div class="grid g4" style="gap:6px">' + Object.keys(labels).map(function (k) { return '<label class="check small" style="margin:0"><input type="checkbox" data-inv="' + esc(i.id) + '" data-chk="' + k + '"' + (i.checks && i.checks[k] ? ' checked' : '') + '>' + labels[k] + '</label>'; }).join('') + '</div><div class="row" style="justify-content:flex-end;margin-top:8px"><button class="btn sm primary" data-cert="' + esc(i.id) + '">Certify</button></div><p class="tiny soft">Certification is refused by the server until every check has passed.</p></div>'; }).join('') : '<div class="card empty">Nothing waiting for certification.</div>'; };
      var appsTable = '<div class="card flush table-wrap"><table><thead><tr><th>Business</th><th>Owner</th><th>Location</th><th>Size</th><th>Current software</th><th>Status</th></tr></thead><tbody>' + o.applications.map(function (a) { return '<tr><td><strong>' + esc(a.businessName) + '</strong><div class="tiny soft">' + date(a.at) + (a.demo ? ' · submitted in demo' : '') + '</div></td><td class="small">' + esc(a.ownerName) + '<div class="tiny soft">' + esc(a.email) + '</div></td><td class="small">' + esc(a.location) + '<div class="tiny soft">' + a.locations + ' location(s)</div></td><td class="small">' + esc(a.employees) + '<div class="tiny soft">' + esc(a.revenue) + '</div></td><td class="small">' + esc(a.software) + '<div class="tiny soft">' + esc(a.frustrations) + '</div></td><td><select data-app="' + esc(a.id) + '">' + ['New', 'Reviewing', 'Approved', 'Declined'].map(function (s) { return '<option' + (s === a.status ? ' selected' : '') + '>' + s + '</option>'; }).join('') + '</select></td></tr>'; }).join('') + '</tbody></table></div>';
      var modTable = '<div class="card flush table-wrap"><table><thead><tr><th>Item</th><th>Reason</th><th>Status</th><th></th></tr></thead><tbody>' + (o.moderation.length ? o.moderation.map(function (m) { return '<tr><td><a href="#/community/' + esc(m.postId) + '">' + esc(m.title) + '</a><div class="tiny soft">' + date(m.at) + '</div></td><td class="small">' + esc(m.reason) + '</td><td><span class="pill ' + (m.status === 'open' ? 'amber' : '') + '">' + esc(m.status) + '</span></td><td>' + (m.status === 'open' ? '<button class="btn sm" data-mod="' + esc(m.id) + '" data-a="approve">Approve</button> <button class="btn sm" data-mod="' + esc(m.id) + '" data-a="remove">Remove</button> <button class="btn sm ghost" data-mod="' + esc(m.id) + '" data-a="dismiss">Dismiss</button>' : '') + '</td></tr>'; }).join('') : '<tr><td colspan="4" class="empty">No open moderation items. Try posting "Let\'s all agree on pricing" as a retailer to see the safeguard.</td></tr>') + '</tbody></table></div>';
      var certified = o.innovations.filter(function (i) { return i.certificationStatus === 'certified' && i.owner.id !== 'hq'; });
      var creditsCard = '<div class="grid g2"><form class="card" id="crF"><h2>Propose a contributor credit</h2><div class="field"><label>Certified contribution</label><select name="pair">' + certified.map(function (i) { return '<option value="' + esc(i.owner.id) + '|' + esc(i.id) + '">' + esc(i.name) + ' — ' + esc(i.owner.short) + '</option>'; }).join('') + '</select></div><div class="field"><label>Tier</label><select name="tier">' + Object.keys(o.creditTiers).map(function (k) { var t = o.creditTiers[k]; return '<option value="' + k + '">' + esc(t.label) + (t.cents ? ' — $' + t.cents / 100 + ' credit' : '') + '</option>'; }).join('') + '</select></div><button class="btn primary">Propose (needs approval)</button><p class="tiny soft">Membership credit only, never cash. One credit per contribution; duplicates are refused.</p></form>' +
        '<div class="card flush table-wrap"><div class="ch" style="padding:18px 18px 0"><h2>Credits</h2></div><table><tbody>' + (o.retailers.some(function (d) { return d.credits.length; }) ? o.retailers.map(function (d) { return d.credits.map(function (c) { return '<tr><td><strong>' + esc(d.short) + '</strong><div class="tiny soft">' + esc(c.innovationName) + '</div></td><td class="small">' + esc(c.label) + (c.cents ? ' · $' + c.cents / 100 : '') + '</td><td><span class="pill ' + (c.status === 'approved' ? 'green' : 'amber') + '">' + esc(c.status) + '</span></td><td>' + (c.status === 'pending approval' ? '<button class="btn sm" data-crd="' + esc(c.id) + '" data-a="approve">Approve</button> <button class="btn sm ghost" data-crd="' + esc(c.id) + '" data-a="reject">Reject</button>' : '') + '</td></tr>'; }).join(''); }).join('') : '<tr><td class="empty">No credits yet.</td></tr>') + '</tbody></table></div></div>';
      var attLabel = { core_defect: 'Original Liberty OS defect', retailer_customization: 'Retailer customization defect', innovation_defect: 'Innovation Network defect', compatibility_conflict: 'Compatibility conflict', external_service: 'External service defect', undetermined: 'Undetermined' };
      var bugsCard = o.bugs.map(function (b) { return '<div class="card"><div class="ch"><div><h3>' + esc(b.title) + '</h3><div class="tiny soft">' + esc(b.retailer) + ' · ' + esc(b.module) + ' · ' + date(b.at) + ' · sanitized</div></div><span class="pill more ' + (b.attribution === 'undetermined' ? 'amber' : 'blue') + '">' + esc(attLabel[b.attribution]) + '</span></div><p class="small">' + esc(b.summary) + '</p><form data-bug="' + esc(b.id) + '" class="grid g3" style="align-items:end"><div class="field" style="margin:0"><label>Cause</label><select name="attribution">' + o.attributions.map(function (a) { return '<option value="' + a + '"' + (a === b.attribution ? ' selected' : '') + '>' + attLabel[a] + '</option>'; }).join('') + '</select></div><div class="field" style="margin:0"><label>Evidence (required unless Undetermined)</label><input name="evidence" value="' + esc(b.evidence) + '"></div><div class="row"><input type="hidden" name="status" value="' + esc(b.status) + '"><button class="btn sm primary">Save</button></div></form></div>'; }).join('');
      var activity = '<div class="card"><h2>Recent activity</h2><ul class="timeline">' + (o.activity.length ? o.activity.slice(0, 8).map(function (a) { return '<li><span class="d">' + ago(a.at) + '</span><div class="small">' + esc(a.text) + '</div></li>'; }).join('') : '<li class="small muted">Actions you take in this demo appear here.</li>') + '</ul></div>';
      var note = '<div class="banner blue"><div>' + esc(o.note) + '</div></div>';
      if (tab === 'overview') {
        return head('Headquarters', 'Liberty OS commercial management · fictional data') + note + '<div class="grid g4">' +
          kpi('Retailers on Liberty OS', String(M.retailers), M.evaluations + ' evaluating · ' + M.perpetual + ' perpetual') + kpi('Evaluations expiring', String(M.expiring), M.expired + ' expired (read-only)') +
          kpi('License revenue (simulated)', money(M.licenseRevenueCents), 'One-time $14,995 purchases') + kpi('Paid network MRR', money(M.paidMrrCents), M.members + ' active members (complimentary periods are $0)') +
          kpi(S.me.hosted ? 'Retailer applications' : 'Founding applications', String(M.applications), '<a href="#/hq/applications">Review →</a>') + kpi('Awaiting certification', String(M.pendingCertification), '<a href="#/hq/innovations">Review →</a>') +
          kpi('Community', M.posts + ' posts', M.comments + ' comments · ' + M.openModeration + ' open moderation') + kpi('Open bugs', String(M.openBugs), '<a href="#/hq/bugs">Investigate →</a>') +
          '</div><h2 style="margin:22px 0 10px">Retailers &amp; licenses</h2>' + retailersTable + '<div style="margin-top:16px">' + activity + '</div>';
      }
      if (tab === 'retailers') return head('Retailers & licenses', 'Issue extensions and conversions as signed licenses. All transactions are simulated.') + note + retailersTable + '<p class="small muted" style="margin-top:10px">Cancelling a membership never touches a perpetual license — try it on Smoky Mountain Floors, then switch to that retailer.</p>';
      if (tab === 'applications') return head(S.me.hosted ? 'Retailer applications' : 'Founding Retailer applications', 'Fictional samples') + '<div class="banner amber"><div><div class="bt">Sample data</div>Real applications are stored only on the Liberty OS website and reviewed in its password-protected admin. They are never placed in this resettable demo.</div></div>' + appsTable;
      if (tab === 'research') return viewResearch();
      if (tab === 'innovations') return head('Certification review', 'Functional, security, data-integrity, compatibility, sensitive-information, IP/dependency and install/rollback checks') + '<div class="stack">' + certCard(pending) + '</div><h2 style="margin:20px 0 10px">Certified</h2><div class="grid g3">' + o.innovations.filter(function (i) { return i.certificationStatus === 'certified'; }).map(invCard).join('') + '</div>';
      if (tab === 'community') return head('Community moderation', 'Reports and automatic holds for possible coordination of competitive conduct') + modTable;
      if (tab === 'credits') return head('Contributor credits', 'Configurable rewards; every credit needs approval') + creditsCard;
      if (tab === 'bugs') return head('Bugs & feedback', 'Attribution needs reproducible evidence; otherwise it stays Undetermined') + '<div class="stack">' + bugsCard + '</div>';
      if (tab === 'releases') return head('Release management', '') + '<div class="card"><span class="pill">planned</span><p style="margin-top:10px">Official releases, update packages and free core repair packages (security and data-integrity fixes) for every retailer. Planned for after the demo; see the commercialization roadmap.</p></div>';
      return head('Not found', '');
    });
  }


  // ---------- market research (sample) ----------
  function viewResearch() {
    return api('GET', '/api/hq/research').then(function (r) {
      if (r.unavailable) return head('Market research', '') + '<div class="banner amber"><div>The website folder is not present, so the research summary cannot be computed.</div></div>';
      var bars = function (list) { if (!list.length) return '<p class="small muted">No answers.</p>'; var max = Math.max.apply(null, list.map(function (x) { return x.count; })); return list.map(function (x) { return '<div class="row" style="flex-wrap:nowrap;margin:4px 0"><span class="small" style="width:190px;flex:none">' + esc(x.value) + '</span><span style="flex:1;background:#e8eefb;border-radius:6px;height:10px"><span style="display:block;height:10px;border-radius:6px;background:var(--navy);width:' + Math.round(x.count / max * 100) + '%"></span></span><span class="small" style="width:24px;text-align:right">' + x.count + '</span></div>'; }).join(''); };
      return head('Market research', 'Summary of survey answers from the application and the 2-minute survey') +
        '<div class="banner amber"><div><div class="bt">Sample data</div>' + esc(r.sampleNote) + '</div></div><div class="banner blue"><div>' + esc(r.note) + '</div></div>' +
        '<div class="grid g4" style="margin-bottom:16px">' + kpi('Respondents', String(r.respondents), r.fromApplications + ' applications · ' + r.fromSurveys + ' surveys') + kpi('Avg. monthly software spend', r.avgMonthlySoftware.value == null ? '<span class="insufficient">Insufficient Data</span>' : money(r.avgMonthlySoftware.value * 100), 'n = ' + r.avgMonthlySoftware.n) + kpi('Avg. software users', r.avgUsers.value == null ? '<span class="insufficient">Insufficient Data</span>' : String(r.avgUsers.value), 'n = ' + r.avgUsers.n) + kpi('Potential founding retailers', String(r.candidates.length), 'Willing to give feedback + interested') + '</div>' +
        '<div class="grid g2"><div class="card"><h3>Current software (respondents)</h3>' + bars(r.providers) + '</div><div class="card"><h3>Biggest frustrations</h3>' + bars(r.frustrations) + '</div><div class="card"><h3>Most requested features</h3>' + bars(r.features) + '</div><div class="card"><h3>Interest in owning software outright</h3>' + bars(r.interestOwnership) + '<h3 style="margin-top:12px">Interest in the Innovation Network</h3>' + bars(r.interestNetwork) + '</div></div>' +
        '<p class="small muted" style="margin-top:12px">Confidential. Individual costs are never shown to Innovation Network members and are never used to coordinate anything between competing retailers.</p>';
    });
  }

  // ---------- guided demonstration ----------
  var TOUR = [
    { actor: 'dlr_a', route: '#/os/dashboard', title: 'The business operating system', points: ['Liberty OS runs a flooring store: quotes, jobs, schedule, sales, profitability.', 'Close rate is per client, not per quote.', 'Verified margin vs. estimated — missing costs show "Insufficient Data", never zero.'] },
    { actor: 'dlr_a', route: '#/os/quotes', title: 'Quotes priced by the retailer’s own rules', points: ['Click + New quote: waste, labor minimum and margin come from Retailer A’s settings.', 'Calculated on the server, the same way every time.'] },
    { actor: 'dlr_a', route: '#/ai/prompts', title: 'You own it — customize it with AI', points: ['Complete editable source code, perpetual license.', 'Type a change, generate the prompt: it knows this retailer’s version, rules and customizations.', 'The AI works on a branch, runs tests, and nothing goes live without the owner.'] },
    { actor: 'dlr_a', route: '#/network', title: 'The Innovation Network', points: ['Retailers share what they build: Private, Territory protected, or Share with all.', 'Certified packages come with tests, rollback steps and recorded evidence.'] },
    { actor: 'dlr_b', route: '#/network', title: 'Territory protection — Retailer B', points: ['Retailer B (100-mile) is 75 miles from Retailer A (50-mile).', 'Required distance = the larger radius = 100 miles. 75 is less.', 'So A’s protected Open-House Kit is not here — and B’s Stair Builder is hidden from A.'] },
    { actor: 'dlr_b', route: '#/network/inv_a_openhouse', title: 'Blocked by the server, not just hidden', points: ['Even with the direct link, Retailer B gets "Not available".', 'The same block applies to search, notifications, comments and summaries.'] },
    { actor: 'dlr_c', route: '#/network/inv_a_openhouse', title: 'Retailer C is outside both radii', points: ['Knoxville is 280 miles from A and 205 from B.', 'C can see and install A’s protected kit — click Generate installation prompt.'] },
    { actor: 'hq', route: '#/territory', title: 'The reciprocal rule, live', points: ['Every pair of retailers, computed by the same server function.', 'Try it: 50 + 100 at 75 miles → neither. 50 + 50 at 75 miles → both.', 'Unverified location → no access (fails closed).'] },
    { actor: 'dlr_c', route: '#/community', title: 'The private Retailer Community', points: ['Owners asking questions, sharing wins and requesting features.', 'Post something and refresh — it’s saved.', 'Pricing, wages and bids are off-limits; such posts are held for review.'] },
    { actor: 'dlr_c', route: '#/license', title: 'Software ownership', points: ['Perpetual license: never expires, no kill switch, no licensing server.', 'Cancel the network and the software keeps running.'] },
    { actor: 'dlr_d', route: '#/license', title: 'If an evaluation ends', points: ['Read-only — nothing deleted, every record and export still there.'] },
    { actor: 'public', route: '#/join', title: 'The Founding Retailer opportunity', points: ['6 months free, no credit card, no obligation.', '$14,995 once — complete source code, no mandatory subscription.', 'Optional network with 90 more free days after purchase. Apply on the website.'] },
  ];
  // Public (hosted) edition: no free evaluation anywhere; every retailer owns a perpetual license.
  function hostedTour() {
    TOUR.forEach(function (st, i) {
      if (st.actor === 'dlr_d' && st.route === '#/license') TOUR[i] = { actor: 'dlr_d', route: '#/license', title: 'Membership cancelled, software still running', points: ['Retailer D cancelled the network. The app it owns keeps every feature.', 'Every record and export is still there.'] };
      if (st.route === '#/join') TOUR[i] = { actor: 'public', route: '#/join', title: 'Owning Liberty OS', points: ['$14,995 once: complete editable source code, unlimited users.', 'No mandatory subscription. The Innovation Network is optional.', 'Manufacturer B2B price lists load automatically when new ones are sent.'] };
    });
  }
  function tourIdx() { try { var v = sessionStorage.getItem('demoTour'); return v == null ? null : Number(v); } catch (e) { return null; } }
  function tourSet(i) { try { if (i == null) sessionStorage.removeItem('demoTour'); else sessionStorage.setItem('demoTour', String(i)); } catch (e) { /* ignore */ } }
  function tourBar() {
    var i = tourIdx(); if (i == null || !TOUR[i]) return '';
    var st = TOUR[i];
    return '<div class="tourbar" role="region" aria-label="Guided demonstration"><div class="tb-step">Step ' + (i + 1) + ' of ' + TOUR.length + '</div><div class="tb-main"><strong>' + esc(st.title) + '</strong><ul>' + st.points.map(function (x) { return '<li>' + esc(x) + '</li>'; }).join('') + '</ul></div>' +
      '<div class="tb-nav"><button class="btn sm" data-tour="prev"' + (i === 0 ? ' disabled' : '') + '>← Back</button><button class="btn sm primary" data-tour="next">' + (i === TOUR.length - 1 ? 'Finish' : 'Next →') + '</button><button class="btn sm ghost" data-tour="exit" title="Exit guided demo">✕</button></div></div>';
  }
  function tourGo(i) {
    if (i < 0 || i >= TOUR.length) { tourSet(null); render(); return; }
    tourSet(i); var st = TOUR[i];
    var go = function () { if (location.hash === st.route) render(); else location.hash = st.route; };
    if (S.me.actor.id !== st.actor) api('POST', '/api/demo/actor', { actor: st.actor }).then(loadMe).then(function () { S.ws = null; go(); }); else go();
  }
  function bindTour() {
    document.querySelectorAll('[data-tour]').forEach(function (b) { b.onclick = function () { var i = tourIdx(); var a = b.dataset.tour; if (a === 'exit') { tourSet(null); render(); } else if (a === 'start') tourGo(0); else tourGo(i + (a === 'next' ? 1 : -1)); }; });
    document.querySelectorAll('[data-quick]').forEach(function (b) { b.onclick = function () { switchActor(b.dataset.quick); }; });
  }
  document.addEventListener('keydown', function (e) {
    if (tourIdx() == null || /input|textarea|select/i.test((e.target && e.target.tagName) || '')) return;
    if (e.key === 'ArrowRight') tourGo(tourIdx() + 1); else if (e.key === 'ArrowLeft' && tourIdx() > 0) tourGo(tourIdx() - 1);
  });

  // ---------- public site ----------
  // Software savings calculator: the website's one implementation (window.LibertyCalc, /calc.js). Only the visitor's numbers.
  function roiSection() {
    var f = function (name, label, ph, mode) { return '<div class="field"><label for="roi_' + name + '">' + label + '</label><input id="roi_' + name + '" name="' + name + '" inputmode="' + (mode || 'decimal') + '" placeholder="' + ph + '" autocomplete="off"></div>'; };
    return '<section class="site-sec" id="roi"><h2>How fast it pays for itself</h2><p class="muted">Enter what you pay for software today. Nothing is estimated for you.</p>' +
      '<div class="grid g2" style="margin-top:16px;align-items:start"><form class="card" id="roiForm" novalidate>' +
      f('currentMonthly', 'Your flooring software today ($ per month)', 'e.g. 650') +
      '<div class="grid g2" style="gap:12px">' + f('perUserMonthly', 'Per-user fees ($ per user, per month)', 'e.g. 45') + f('users', 'Number of users', 'e.g. 6', 'numeric') + '</div>' +
      f('otherMonthly', 'Other software Liberty OS replaces ($ per month)', 'e.g. scheduling, CRM, payroll add-ons') +
      '<div class="grid g2" style="gap:12px">' + f('hostingMonthly', 'Hosting for Liberty OS ($ per month)', 'e.g. 25') + f('aiMonthly', 'AI usage ($ per month)', 'e.g. 20') + '</div>' +
      '<div class="field"><label for="roi_plan">Innovation Network (optional)</label><select id="roi_plan" name="plan">' + window.LibertyCalc.ORDER.map(function (k) { var p = window.LibertyCalc.PLANS[k]; return '<option value="' + k + '">' + esc(p.label) + (p.monthly ? ' · $' + p.monthly + '/month' : '') + '</option>'; }).join('') + '</select></div>' +
      '</form><div id="roiOut"></div></div></section>';
  }
  function bindRoi(hosted) {
    var form = document.getElementById('roiForm'), out = document.getElementById('roiOut'); if (!form || !out || !window.LibertyCalc) return;
    var usd = function (n) { return (n < 0 ? '−$' : '$') + Math.abs(Math.round(n)).toLocaleString('en-US'); };
    var save = function (n) { return n >= 0 ? '<div class="value" style="color:var(--green,#067647)">' + usd(n) + '</div><div class="note">saved</div>' : '<div class="value" style="color:#b42318">' + usd(n) + '</div><div class="note">costs more than today</div>'; };
    var when = function (m) { return m == null ? 'Not within 10 years' : m <= 24 ? m + ' month' + (m === 1 ? '' : 's') : (m / 12).toFixed(1) + ' years'; };
    var run = function () {
      var v = {}; [].forEach.call(form.elements, function (el) { if (el.name) v[el.name] = String(el.value).replace(/[$,\s]/g, ''); });
      var r = window.LibertyCalc.compute(v, hosted ? { complimentaryMonths: 0 } : null);
      var s = r.scenarios.filter(function (x) { return x.plan === (v.plan || 'none'); })[0] || r.scenarios[0];
      if (!(r.current.monthly > 0)) { out.innerHTML = '<div class="card"><p class="muted" style="margin:0">Enter what you pay for software today to see how fast Liberty OS pays for itself, and what you keep after 3, 5 and 8 years.</p></div>'; return; }
      out.innerHTML = '<div class="card"><div class="kpi" style="border:0;padding:0;box-shadow:none"><div class="label">Pays for itself in</div><div class="value" style="font-size:34px">' + when(s.breakEvenMonths) + '</div><div class="note">You pay ' + usd(r.current.monthly) + ' a month today</div></div></div>' +
        '<div class="grid g3" style="margin-top:12px">' + [['After 3 years', s.savings3], ['After 5 years', s.savings5], ['After 8 years', s.savings8]].map(function (x) { return '<div class="kpi card" style="padding:14px"><div class="label">' + x[0] + '</div>' + save(x[1]) + '</div>'; }).join('') + '</div>' +
        '<p class="tiny soft" style="margin-top:10px">Liberty OS: $' + r.license.toLocaleString('en-US') + ' once, plus the hosting and AI costs you entered' + (s.plan !== 'none' ? ' and ' + esc(s.label) + ' membership' : '') + ', every month. Not included: data migration, training, staff time, taxes and vendor price changes. An estimate for comparison, not a guarantee.</p>';
    };
    form.addEventListener('input', run); form.addEventListener('change', run); form.addEventListener('submit', function (e) { e.preventDefault(); }); run();
  }
  // What Liberty OS does, as shown on the overview (each line is a feature of the real app; B2B price lists: the commercial edition).
  var FEATURES = [
    ['Win the sale', [
      ['$', 'Quotes that price themselves', 'Rooms, measurements, waste factors, labor minimums, trim and margin built in — accurate quotes in minutes.'],
      ['⇅', 'Manufacturer pricing, automatically', 'Your B2B price lists load automatically when manufacturers send out new ones. No outside catalog service, no retyping.'],
      ['✍', 'Sign and pay from a link', 'The customer opens the quote on their phone, picks options, signs and pays the deposit by card.'],
      ['👁', 'Quote seen & notifications', 'See when a customer opens a quote and how many times, right on the quote and the salesperson’s home screen. Push notifications reach your team’s phones.'],
      ['☑', 'Follow-ups that don’t slip', 'Each salesperson’s home screen lists today’s appointments, quotes to chase and customers waiting on an answer.'],
      ['☺', 'Customers, realtors & referrals', 'Shared client files, realtor relationships, open houses, outreach scripts and where every lead came from.'],
      ['🏡', 'Seller’s Solutions Program ($100 Down)', 'Homeowners selling their house get new floors for $100 down and pay the balance at closing. The app tracks every home sale through to closing — a reason for realtors to send you their listings.'],
    ]],
    ['Run the jobs', [
      ['▦', 'Jobs & scheduling', 'Signed quotes become jobs. Measures and installs land on one calendar the office, sales and installers all see.'],
      ['📦', 'Automatic purchase orders', 'A signed job creates its purchase orders for the materials, by vendor. Vendor bills attach later, so material cost per job is exact.'],
      ['📋', 'Automatic work orders', 'Every install gets a work order with rooms, products, measurements and notes — on the installer’s phone, no paperwork.'],
      ['📷', 'Installer photos & job site', 'Installers see their schedule on their phone, take before-and-after photos, add notes and log start and finish times.'],
      ['📅', 'Google Calendar sync', 'Measures and installs show up on each person’s Google Calendar automatically.'],
      ['🧱', 'Stock & remnants', 'Pad, carpet remnants and molding on hand, with low-stock alerts, so leftover material gets used instead of forgotten.'],
      ['🎨', 'Showroom sample checkout', 'Know which customer has which sample board, and get it back.'],
    ]],
    ['Get paid and pay your people', [
      ['💳', 'Payment processing', 'Card payments and deposits through the customer’s link and pay links. Every payment is recorded against its invoice, so balances and aging are always current.'],
      ['🏦', 'Bank & payments matched automatically', 'Live read-only feeds from your bank and cards, plus your card processor. Each deposit is matched to the payment, invoice or signed quote it came from — and the client — with nothing recorded twice. Statement reconciliation in an owner-only Finance Center.'],
      ['🧾', 'Payroll for installers & salespeople', 'Installer pay per completed job and sales commission from signed deals at the margin sold, by pay period. Checks logged; installer invoices checked against expected pay.'],
      ['📈', 'Job profit, for real', 'Revenue, materials, installer pay and commission on every job: the margin you actually made next to the margin you sold.'],
      ['🗂', '1099s and W-9s ready', 'Installer tax IDs and W-9s stored encrypted, with 1099 totals ready at year end.'],
    ]],
    ['See your business', [
      ['↗', 'Sales & profitability', 'Close rates, sales by person and source, margin sold vs. verified — “Insufficient Data” instead of guesses.'],
      ['🏆', 'Team goals & performance', 'Monthly goals, levels and a leaderboard for every salesperson. Owners can open any team member’s day.'],
      ['🤖', 'Liberty AI assistant', 'Ask about any client, quote or job in plain English, and dictate measurements by voice.'],
      ['🔑', 'Your people see only what they should', 'PIN sign-in on any phone, tablet or computer. You decide who sees costs, margins and payroll.'],
      ['🔒', 'Backed up, every night', 'Encrypted off-site backups and data checks. Your records are never lost or quietly overwritten.'],
      ['✦', 'AI Maintenance Center', 'Generate precise prompts for Claude Code to fix, customize or extend your own system.'],
      ['⚿', 'You own it', 'Perpetual license, your hosting, your data. Keeps running no matter what happens to us.'],
    ]],
  ];
  function renderSite() {
    var a = S.me.actor;
    var H = !!S.me.hosted;
    var brand = H ? '<img src="/brand/liberty-mark-white.svg" alt="" style="height:46px;width:46px"><span style="color:#fff;font-weight:800;font-size:26px;letter-spacing:.01em">Liberty</span><span class="pill navy" style="background:var(--red)">OS</span>'
      : '<img src="/brand/liberty-logo-white.svg" alt="Liberty"><span class="pill navy" style="background:var(--red)">OS</span>';
    app.innerHTML = '<div class="site"><section class="hero"><div class="site-nav">' + brand + '<div style="margin-left:auto" class="row">' + (a.kind !== 'public' ? '<a class="btn" href="' + homeFor() + '">Back to the app</a>' : '<button class="btn" id="tryDemo">Explore the demo as Retailer A</button>') + '</div></div>' +
      '<div class="in"><div><div class="pill" style="background:rgba(255,255,255,.12);color:#fff;margin-bottom:14px">Built by a flooring retailer, for flooring retailers</div><h1>The flooring business operating system you actually own.</h1><p class="lead">Quotes, jobs, scheduling, sales and profitability in one system — with the complete source code, so you can customize it yourself with AI. Plus a private network where independent retailers share what works, protected by territory.</p><div class="row"><a class="btn red" href="#apply">' + (H ? 'Try it yourself' : 'Apply to be a Founding Retailer') + '</a><a class="btn" href="#how" style="background:transparent;color:#fff;border-color:rgba(255,255,255,.35)">How it works</a></div></div>' +
      (H ? '<div class="offer"><div class="small" style="color:#c9d4ea">Perpetual ownership license</div><div class="big">$14,995 once</div><ul class="list-plain"><li>Complete editable source code</li><li>Unlimited users</li><li>No mandatory software subscription</li><li>Manufacturer B2B price lists loaded automatically</li><li>Optional Innovation Network</li><li>Competitive territory protection</li><li>Private retailer community</li></ul></div>'
        : '<div class="offer"><div class="small" style="color:#c9d4ea">Founding Retailer Program · about 10 retailers</div><div class="big">6 months free</div><ul class="list-plain"><li>No credit card required for the evaluation</li><li>No obligation to purchase</li><li>Then a one-time <strong>$14,995</strong> perpetual license</li><li>Complete editable source code</li><li>No mandatory software subscription</li><li>Optional Innovation Network, with 90 more complimentary days after purchase</li><li>Competitive territory protection</li><li>Private retailer community</li></ul></div></div>') + '</div></section>' +
      (window.LibertyCalc ? roiSection() : '') +
      '<section class="site-sec" id="how"><h2>Everything a flooring store runs on</h2><p class="muted">Proven daily at a working flooring retailer before it was offered to anyone else. One system from the first quote to the final payment, payroll and profit.</p>' +
      FEATURES.map(function (g) { return '<h3 style="margin:26px 0 0;font-size:19px">' + g[0] + '</h3><div class="grid g3" style="margin-top:12px">' + g[1].map(function (f) { return '<div class="feature"><div class="fi">' + f[0] + '</div><h3>' + f[1] + '</h3><p class="small muted">' + f[2] + '</p></div>'; }).join('') + '</div>'; }).join('') + '</section>' +
      '<section class="site-sec" style="padding-top:0"><h2>The Innovation Network</h2><p class="muted">Optional membership. Retailers share improvements they built — privately, territory-protected or with everyone.</p><div class="grid g3" style="margin-top:20px">' +
      [['50-mile protection', 199], ['100-mile protection', 299], ['200-mile protection', 499]].map(function (p) { return '<div class="price-card"><div class="small muted">' + p[0] + '</div><div class="p">$' + p[1] + '<span class="small muted">/month</span></div><p class="small muted">Innovations, certified packages and the private retailer community.</p></div>'; }).join('') + '</div><p class="small muted" style="margin-top:12px">' + (H ? '' : 'Every purchase includes 90 days of standard (50-mile) membership. ') + 'Reciprocal rule: two retailers see each other\'s protected work only when they are farther apart than the larger of their two radii. Cancelling membership never affects the software you own.</p></section>' +
      (H ? '<section class="apply" id="apply"><div class="site-sec"><h2>Try Liberty OS yourself</h2>' +
        '<p class="muted">Open the real Liberty OS app with the fictional flooring company closest to your size, or explore the Innovation Network as a retailer. Your changes stay until your demo ends.</p>' +
        '<div class="grid g3" id="tryCos" style="margin-top:14px"></div><div class="row" style="margin-top:14px"><button class="btn" id="tryDemo2">Explore the Innovation Network as Retailer A</button></div>' +
        '<div class="banner blue" style="margin-top:16px"><div><div class="bt">Interested?</div>Ask the person who shared this demo about owning Liberty OS.</div></div>'
      : '<section class="apply" id="apply"><div class="site-sec"><h2>Founding Retailer Application</h2>' +
      '<p class="muted">Applications are taken on the Liberty OS website — a separate, secure site — never inside this demonstration. Retailers can scan the QR code with their phone or use the link.</p>' +
      (S.me.publicSiteUrl ? '<div class="row" style="margin-top:14px"><a class="btn red" id="applyLink" target="_blank" rel="noopener" href="' + esc(S.me.publicSiteUrl + '/apply') + '">Open the Founding Retailer Application</a><a class="btn" target="_blank" rel="noopener" href="' + esc(S.me.publicSiteUrl + '/#calculator') + '">Software savings calculator</a><a class="btn" target="_blank" rel="noopener" href="' + esc(S.me.publicSiteUrl + '/survey') + '">2-minute retailer survey</a></div>' + '<div class="banner blue" style="margin-top:16px"><div><div class="bt">At the event</div>The QR code for the application is created once the public website is approved and published. Until then this button opens the website running on this laptop.</div></div>' : '<div class="banner blue" style="margin-top:14px"><div><div class="bt">Interested?</div>Ask the person who shared this demo about the Founding Retailer Program and the application.</div></div>')) +
      '<p class="tiny soft" style="margin-top:16px">Liberty OS is owned by Bella Ro So, Inc. Program terms, community rules, territory policy and contribution agreements are subject to legal review before commercial launch.</p></div></section></div>' + tourBar();
    bindRoi(H);
    var t = document.getElementById('tryDemo'); if (t) t.onclick = function () { switchActor('dlr_a'); };
    var t2 = document.getElementById('tryDemo2'); if (t2) t2.onclick = function () { switchActor('dlr_a'); };
    var cos = document.getElementById('tryCos');
    if (cos) fetch('/__gw/me', { headers: { 'x-gw': '1' } }).then(function (r) { return r.json(); }).then(function (j) {
      cos.innerHTML = (j.companies || []).filter(function (c) { return c.size; }).map(function (c) {
        return '<form method="post" action="/__gw/pick"><input type="hidden" name="biz" value="' + esc(c.key) + '"><button class="price-card" style="width:100%;text-align:left;cursor:pointer;font:inherit"><div class="small muted">About $' + esc(c.size) + ' a year</div><div style="font-weight:800;font-size:17px;margin:4px 0">' + esc(c.name) + '</div><div class="small muted">Open the real app →</div></button></form>';
      }).join('');
    }).catch(function () { cos.innerHTML = ''; });
    bindTour();
    document.querySelectorAll('a[href="#apply"],a[href="#how"]').forEach(function (l) { l.onclick = function (e) { e.preventDefault(); var el = document.getElementById(l.getAttribute('href').slice(1)); if (el) el.scrollIntoView({ behavior: 'smooth' }); }; });
    if (location.hash === '#apply' || location.hash === '#how') { /* handled above */ }
  }

  loadMe().then(render).catch(function (e) { app.innerHTML = '<div class="boot">The demo server is not responding. Start it with <code>node server.js</code> in the commercial-demo folder. (' + esc(e.message) + ')</div>'; });
})();
