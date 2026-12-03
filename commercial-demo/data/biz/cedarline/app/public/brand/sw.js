// Liberty OS service worker — lets phones install Liberty OS as a real app.
// It caches NOTHING: every page and every API call goes straight to the server, exactly as before.
// Its only extra job: if a phone has no signal when the app is opened, show a friendly
// "you're offline" screen instead of the browser's error page.
self.addEventListener('install', function () { self.skipWaiting(); });
self.addEventListener('activate', function (event) { event.waitUntil(self.clients.claim()); });
self.addEventListener('fetch', function (event) {
  if (event.request.mode !== 'navigate') return; // API calls, images, etc.: untouched
  event.respondWith(fetch(event.request).catch(function () {
    return new Response(
      '<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><title>Liberty OS</title>' +
      '<body style="font-family:-apple-system,Segoe UI,Roboto,sans-serif;background:#172e56;color:#fff;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;text-align:center;padding:24px">' +
      '<div><img src="/brand/liberty-mark.svg" width="96" height="96" style="background:#fff;border-radius:50%;padding:8px" alt=""><h1 style="font-size:22px;margin:18px 0 6px">No connection</h1>' +
      '<p style="opacity:.85;margin:0 0 20px">Liberty OS needs the internet. Check your signal, then try again.</p>' +
      '<button onclick="location.reload()" style="font-size:16px;font-weight:700;padding:12px 22px;border:0;border-radius:10px;background:#b51e44;color:#fff">Try again</button></div></body>',
      { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
    );
  }));
});

// Phone notifications. The server sends { title, body, tag, url }; tapping one opens (or brings forward) the app.
self.addEventListener('push', function (event) {
  var m = {}; try { m = event.data ? event.data.json() : {}; } catch (e) { m = { body: event.data ? event.data.text() : '' }; }
  event.waitUntil(self.registration.showNotification(m.title || 'Liberty OS', {
    body: m.body || '', tag: m.tag || undefined, icon: '/brand/icon-192.png', badge: '/brand/icon-192.png', data: { url: m.url || '/' }
  }));
});
self.addEventListener('notificationclick', function (event) {
  event.notification.close();
  var url = (event.notification.data && event.notification.data.url) || '/';
  event.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then(function (list) {
    for (var i = 0; i < list.length; i++) { if ('focus' in list[i]) return list[i].focus(); }
    return self.clients.openWindow(url);
  }));
});
