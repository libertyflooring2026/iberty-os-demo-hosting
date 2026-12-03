/* COMMERCIAL DEMO (standalone Liberty OS): integration-only controls are removed from the screens. */
(function () {
  try {
    var x = new XMLHttpRequest(); x.open('GET', '/api/demo/epoch', false); x.send(null);
    var ep = x.status === 200 ? (JSON.parse(x.responseText).epoch || '') : '';
    if (ep && localStorage.getItem('demo_epoch') !== ep) {
      localStorage.clear(); try { sessionStorage.clear(); } catch (e) {}
      try { if (indexedDB.databases) indexedDB.databases().then(function (l) { l.forEach(function (d) { if (d && d.name) indexedDB.deleteDatabase(d.name); }); }); } catch (e) {}
      localStorage.setItem('demo_epoch', ep);
    }
  } catch (e) {}
})();
(function () {
  var FN = /\b(rmPushClient|rmPullForClient|rmSendQuote|rmSaveSettings|rmRunTest|rmRenderDiag|rmImpAsk|rmImpDel|rmCatalogSync|rmSync|jbt[A-Za-z]*|jobber[A-Za-z]*|clientJobber[A-Za-z]*|rptSetSource|cimp[A-Za-z]*|rltOpenReview)\s*\(/;
  var IDS = ['rm-backend-url','rm-source','rm-settings','rm-diag','lai-int-jobber','rmimp','rm-imp','cimp'];
  function sweep(root) {
    try {
      (root || document).querySelectorAll('[onclick]').forEach(function (el) { if (FN.test(el.getAttribute('onclick') || '')) { el.style.display = 'none'; el.setAttribute('data-demo-removed', 'integration'); } });
      IDS.forEach(function (id) { var el = document.getElementById(id); if (el) { var box = el.closest('.card,.lai-int,.set-card,.rm-card,section,fieldset') || el; box.style.display = 'none'; box.setAttribute('data-demo-removed', 'integration'); } });
      document.querySelectorAll('.lai-int-future,.rpt-src').forEach(function (el) { el.style.display = 'none'; });
    } catch (e) { /* never break the app */ }
  }
  try { localStorage.setItem('rpt_source', 'app'); localStorage.setItem('lfs_report_source', 'app'); } catch (e) {}
  document.addEventListener('DOMContentLoaded', function () { sweep(); new MutationObserver(function () { sweep(); }).observe(document.body, { childList: true, subtree: true }); });
})();

(function () { var tries = 0; (function reg() { if (typeof window.lfsMgmtRegister === 'function') { window.lfsMgmtRegister({ id: 'demoOutbox', icon: '📤', label: 'Outbox (simulated)', desc: 'Every text and e-mail this demo business would have sent. Nothing is sent; nothing leaves this computer.', open: function () { window.open('/demo-outbox.html', '_blank'); } }); return; } if (++tries < 80) setTimeout(reg, 250); })(); })();
