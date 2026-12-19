/* 僅測試用：記錄 SW fetch 攔截與 cache.put 結果，postMessage 回報給頁面 */
var CACHE = 'sw-debug-v1';

function post(msg) {
  clients.matchAll().then(function (cs) {
    cs.forEach(function (c) { c.postMessage(msg); });
  }).catch(function () {});
}

self.addEventListener('install', function (e) { e.waitUntil(self.skipWaiting()); });
self.addEventListener('activate', function (e) { e.waitUntil(self.clients.claim()); });

self.addEventListener('fetch', function (event) {
  var request = event.request;
  var url = new URL(request.url);
  if (request.method !== 'GET' || url.origin !== self.location.origin) {
    return;
  }
  var isNav = request.mode === 'navigate';
  post({ ev: 'fetch', mode: request.mode, dest: request.destination, url: url.pathname });

  if (isNav) {
    var shellKey = new Request(url.origin + url.pathname);
    event.respondWith(
      fetch(request).then(function (networkResponse) {
        var copy = networkResponse.clone();
        event.waitUntil(
          caches.open(CACHE).then(function (cache) {
            return cache.put(shellKey, copy).then(function () {
              return cache.match(shellKey).then(function (hit) {
                post({ ev: 'nav-put', ok: !!hit, status: networkResponse.status });
              });
            });
          }).catch(function (err) {
            post({ ev: 'nav-put-THROW', err: String(err && err.message || err) });
          })
        );
        return networkResponse;
      }).catch(function (err) {
        post({ ev: 'nav-fetch-THROW', err: String(err && err.message || err) });
        return caches.match(shellKey).then(function (c) {
          return c || new Response('debug offline', { status: 503 });
        });
      })
    );
    return;
  }

  var cacheKey = new Request(url.origin + url.pathname);
  event.respondWith(
    fetch(request).then(function (response) {
      var copy = response.clone();
      event.waitUntil(
        caches.open(CACHE).then(function (cache) {
          return cache.put(cacheKey, copy);
        }).catch(function (err) {
          post({ ev: 'sub-put-THROW', err: String(err && err.message || err) });
        })
      );
      return response;
    }).catch(function () {
      return caches.match(cacheKey).then(function (c) {
        return c || new Response('debug offline', { status: 503 });
      });
    })
  );
});
