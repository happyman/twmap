/* TWMap service worker - app shell cache (installability + offline fallback) */
var CACHE_NAME = 'twmap4-shell-v9';

function cacheAbsolutePath(path) {
  return new URL(path, self.location.href).href;
}

self.addEventListener('install', function (event) {
  event.waitUntil(
    caches.open(CACHE_NAME).then(function (cache) {
      return cache.addAll([
        cacheAbsolutePath('manifest.json'),
        cacheAbsolutePath('css/twmap4.css'),
        cacheAbsolutePath('icons/twmap_192.png'),
        cacheAbsolutePath('icons/twmap_512.png'),
        cacheAbsolutePath('icons/twmap_maskable_512.png')
      ]);
    }).then(function () {
      return self.skipWaiting();
    })
  );
});

self.addEventListener('activate', function (event) {
  event.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(
        keys.filter(function (key) {
          return key !== CACHE_NAME;
        }).map(function (key) {
          return caches.delete(key);
        })
      );
    }).then(function () {
      return self.clients.claim();
    })
  );
});

function isCacheablePath(pathname) {
  return pathname === '/' ||
    pathname === '/index.php' ||
    pathname === '/about.php' ||
    pathname.indexOf('/css/') === 0 ||
    pathname.indexOf('/js/') === 0 ||
    pathname.indexOf('/icons/') === 0 ||
    pathname.indexOf('/icon/') === 0 ||
    pathname === '/manifest.json' ||
    pathname === '/sw.js';
}

function offlineResponse() {
  return new Response('TWMap offline', {
    status: 503,
    statusText: 'Service Unavailable',
    headers: { 'Content-Type': 'text/plain' }
  });
}

function handleFetch(event) {
  var request = event.request;
  return Promise.resolve().then(function () {
    if (request.mode === 'navigate') {
      // 以剝除 query 的路徑為鍵快取這頁，離線時回退到上次成功載入的版本
      var navUrl = new URL(request.url);
      var shellKey = new Request(navUrl.origin + navUrl.pathname);
      return fetch(request).then(function (networkResponse) {
        if (networkResponse && networkResponse.ok) {
          var copy = networkResponse.clone();
          // waitUntil 保證 SW 活到寫入完成：WebKit/Safari 在 respondWith
          // 結束後會立刻回收 SW，浮動的 cache.put 永遠不會執行，
          // 導致離線重新載入只拿到 503 fallback（殼層快取一直是空的）。
          event.waitUntil(
            caches.open(CACHE_NAME).then(function (cache) {
              return cache.put(shellKey, copy);
            }).catch(function () { /* 快取失敗不影響本次導航 */ })
          );
        }
        return networkResponse;
      }).catch(function () {
        return caches.match(shellKey).then(function (cachedResponse) {
          if (cachedResponse) {
            return cachedResponse;
          }
          return offlineResponse();
        });
      });
    }

    // JS/CSS 等子資源改網路優先：舊版 cache-first + ignoreSearch 會忽略
    // ?v=filemtime 一直回舊版 app.js，新功能在已註冊 SW 的瀏覽器上永遠不生效。
    // 以剝除 query 的 URL 為快取鍵，離線時回退到最後一次成功下載的版本。
    var url = new URL(request.url);
    var cacheKey = new Request(url.origin + url.pathname);
    return fetch(request).then(function (response) {
      if (response && response.ok) {
        var copy = response.clone();
        event.waitUntil(
          caches.open(CACHE_NAME).then(function (cache) {
            return cache.put(cacheKey, copy);
          }).catch(function () { /* 快取失敗不影響本次載入 */ })
        );
      }
      return response;
    }).catch(function () {
      return caches.match(cacheKey).then(function (cached) {
        return cached || offlineResponse();
      });
    });
  });
}

self.addEventListener('fetch', function (event) {
  var request = event.request;
  var url = new URL(request.url);
  if (request.method !== 'GET') {
    return;
  }
  if (url.origin !== self.location.origin) {
    return;
  }
  if (url.pathname.indexOf('/gen/') === 0) {
    return;
  }
  if (!isCacheablePath(url.pathname)) {
    return;
  }
  event.respondWith(handleFetch(event));
});
