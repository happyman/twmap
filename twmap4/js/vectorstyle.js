// 魯地圖 向量版（PMTiles + ol-mapbox-style）
// 參考：https://rudymap.tw/developers#web-pmtiles
//
// 設計重點：
// 1. ol-mapbox-style 的所有資源（Style / TileJSON Tiles / Sprite）都只經由
//    transformRequest(url, type) 一條路出去，所以這裡是唯一的網路出口。
// 2. 分流器 rudymap.tw/v1/… 會 302 到鏡像站，部分鏡像站沒有 CORS，
//    所以要用 Range 探測挑一個能用的站（見 resolveMirror）。
// 3. ol-mapbox-style 與 pmtiles 都是延遲載入，只有選到這個圖層才會下載。
// 4. Phase 2 離線封包：使用者可選「下載離線包」，把整份 PMTiles（約 330MB）
//    存進 IndexedDB。之後 CachingSource.getBytes() 先讀本地 Blob 切片，
//    離線時不需要網路即可瀏覽；版本新鮮度用 Range 探測的 ETag/size 比對：
//    相同直接用本地，新版在背景下載換新（本 session 先畫舊版，不空白），
//    downloadPackage() 則是強制同步更新的入口。
var vectorStyleApi = (function () {
  'use strict';

  var OLMS_URL = 'https://cdn.jsdelivr.net/npm/ol-mapbox-style@13.11.0/dist/olms.js';
  var PMTILES_URL = 'https://cdn.jsdelivr.net/npm/pmtiles@3.2.1/dist/pmtiles.js';
  var DIVERER = 'https://rudymap.tw/v1/';
  var MIRROR_STORE_KEY = 'twmap4_rudy_mirror:';
  var MAX_MIRROR_TRIES = 3;
  var PROBE_MAX_BODY = 65536; // 服務端若忽略 Range，超過這個大小就當作不可用
  // 圖磚路徑：…/z/x/y.mvt（樣式裡的 pmtiles:// 模板）
  var TILE_PATH_RE = /\/(\d+)\/(\d+)\/(\d+)\.(?:mvt|pbf)$/;

  var DB_NAME = 'twmap4-rudy-offline';
  var DB_VERSION = 1;

  // ------------------------------------------------------------------
  // 動態載入第三方函式庫（各載一次）
  // ------------------------------------------------------------------
  var scriptPromises = {};
  function loadScript(src) {
    if (!scriptPromises[src]) {
      scriptPromises[src] = new Promise(function (resolve, reject) {
        var el = document.createElement('script');
        el.src = src;
        el.async = true;
        el.onload = function () {
          resolve();
        };
        el.onerror = function () {
          delete scriptPromises[src];
          reject(new Error('載入失敗: ' + src));
        };
        document.head.appendChild(el);
      });
    }
    return scriptPromises[src];
  }

  // 行內執行腳本文字（本站無 CSP；UMD 函式庫會掛到 window）
  function runScriptText(code) {
    var el = document.createElement('script');
    el.text = code;
    document.head.appendChild(el);
  }

  // CDN 函式庫（olms/pmtiles）是跨網域資源，service worker 快取不到，
  // 離線時 <script src> 一定失敗 → 向量版永遠無法離線啟動。
  // 改為：線上抓文字 → 存 IDB assets → 行內執行；離線/失敗退回本地備份；
  // 連本地備份都沒有才用 <script src>（首次使用且離線的情境）。
  function loadScriptCached(src) {
    if (!scriptPromises[src]) {
      scriptPromises[src] = (function () {
        var network = isOffline()
          ? Promise.reject(new Error('離線，使用本地函式庫備份: ' + src))
          : fetch(src, { cache: 'no-cache' });
        return network.then(function (resp) {
          if (!resp || !resp.ok) {
            throw new Error('載入失敗: HTTP ' + (resp && resp.status) + ' ' + src);
          }
          return resp.text().then(function (text) {
            // 快取失敗（例如配額不足）不影響本次執行
            saveAsset(src, new Blob([text], { type: 'text/javascript' }),
              'text/javascript', resp.headers.get('ETag')).catch(function () { });
            runScriptText(text);
          });
        }).catch(function (err) {
          return assetGet(assetKeyOf(src)).then(function (rec) {
            if (rec && rec.blob) {
              return blobText(rec.blob).then(runScriptText);
            }
            throw err;
          });
        }).catch(function (err) {
          // 本地也沒有：退回 <script src> 直接載（並保留錯誤語意）
          delete scriptPromises[src];
          return loadScript(src).catch(function () {
            throw err;
          });
        });
      })();
    }
    return scriptPromises[src];
  }

  var olmsPromise = null;
  function loadOlms() {
    if (!olmsPromise) {
      // shim 必須在 olms.js 執行前完成（UMD 載入時就把 ol.* 綁進 factory 參數）
      shimOlGlobals();
      olmsPromise = loadScriptCached(OLMS_URL).then(function () {
        if (!window.olms) {
          throw new Error('ol-mapbox-style 未註冊 window.olms');
        }
        return window.olms;
      });
    }
    return olmsPromise;
  }

  // OL 的 dist/ol.js 不會暴露 ol/events/EventType.js、ol/TileState.js、
  // ol/ImageState.js（純常數模組，被打包器內聯了），但 ol-mapbox-style 的 UMD
  // 版本是把這三個當 external，直接讀 ol.events.EventType 這類全域，
  // 於是 pattern fill（ImageState.LOADED）與圖磚錯誤（TileState.ERROR）會炸
  // "Cannot read properties of undefined (reading 'LOADED')"。
  // 數值取自 OL 原始碼，且這些 enum 自 v4 起未變過。
  function shimOlGlobals() {
    var ol = window.ol;
    if (!ol) {
      throw new Error('OpenLayers 未載入，無法套用 ol-mapbox-style');
    }
    if (!ol.events) {
      ol.events = {};
    }
    if (!ol.events.EventType) {
      ol.events.EventType = {
        CHANGE: 'change',
        ERROR: 'error',
        BLUR: 'blur',
        CLEAR: 'clear',
        CONTEXTMENU: 'contextmenu',
        CLICK: 'click',
        DBLCLICK: 'dblclick',
        DRAGENTER: 'dragenter',
        DRAGOVER: 'dragover',
        DROP: 'drop',
        FOCUS: 'focus',
        KEYDOWN: 'keydown',
        KEYPRESS: 'keypress',
        LOAD: 'load',
        RESIZE: 'resize',
        TOUCHMOVE: 'touchmove',
        WHEEL: 'wheel'
      };
    }
    if (!ol.TileState) {
      ol.TileState = { IDLE: 0, LOADING: 1, LOADED: 2, ERROR: 3, EMPTY: 4 };
    }
    if (!ol.ImageState) {
      ol.ImageState = { IDLE: 0, LOADING: 1, LOADED: 2, ERROR: 3 };
    }
  }

  var pmtilesPromise = null;
  function loadPmtiles() {
    if (!pmtilesPromise) {
      pmtilesPromise = loadScriptCached(PMTILES_URL).then(function () {
        if (!window.pmtiles || !window.pmtiles.PMTiles) {
          throw new Error('pmtiles 未註冊 window.pmtiles');
        }
        return window.pmtiles;
      });
    }
    return pmtilesPromise;
  }

  // ------------------------------------------------------------------
  // URL 工具
  // ------------------------------------------------------------------
  function stripPmtilesProtocol(url) {
    // new URL('pmtiles://https://host/x') 會變成 'pmtiles://https//host/x'，
    // 去掉協定後要把 'https//' 還原成 'https://'。
    return String(url)
      .replace(/^\s*pmtiles:\/\//i, '')
      .replace(/^http(s?)\/\//i, 'http$1://');
  }

  // 離線封包的識別鍵：檔名（如 MOI_OSM_Taiwan_TOPO_Rudy.pmtiles）。
  // 用檔名而不是完整 URL，換鏡像站（不同 host）也找得到同一封本地包。
  function archiveKeyOf(url) {
    var clean = stripPmtilesProtocol(url || '').split('?')[0].split('#')[0];
    var idx = clean.lastIndexOf('/');
    return idx >= 0 ? clean.slice(idx + 1) : clean;
  }

  function isOffline() {
    return typeof navigator !== 'undefined' && navigator.onLine === false;
  }

  // ------------------------------------------------------------------
  // 離線儲存（IndexedDB；無 IDB 時退回記憶體，僅供無 IDB 環境如 Node 測試）
  // packages: 整份 PMTiles Blob + etag/size
  // assets:   style JSON / sprite 等小資源 Blob
  // ------------------------------------------------------------------
  var pkgMem = new Map();
  var assetMem = new Map();
  var dbPromise = null;
  var idbFailed = false;

  function openDb() {
    if (!dbPromise) {
      if (typeof indexedDB === 'undefined') {
        dbPromise = Promise.resolve(null);
        return dbPromise;
      }
      dbPromise = new Promise(function (resolve) {
        var req;
        try {
          req = indexedDB.open(DB_NAME, DB_VERSION);
        } catch (e) {
          idbFailed = true;
          resolve(null);
          return;
        }
        req.onupgradeneeded = function () {
          var db = req.result;
          if (!db.objectStoreNames.contains('packages')) {
            db.createObjectStore('packages', { keyPath: 'key' });
          }
          if (!db.objectStoreNames.contains('assets')) {
            db.createObjectStore('assets', { keyPath: 'key' });
          }
        };
        req.onsuccess = function () {
          resolve(req.result);
        };
        req.onerror = function () {
          idbFailed = true;
          resolve(null);
        };
      });
    }
    return dbPromise;
  }

  // 舊 Safari（iOS < 10.1）沒有 DOMException 建構子，退回 Error 並補 name
  function makeIdbError(msg, name) {
    try {
      return new DOMException(msg, name);
    } catch (e) {
      var err = new Error(msg);
      err.name = name;
      return err;
    }
  }

  // IDB 操作逾時包裝（約 8 秒），防止異常時 promise 永不結束導致 UI 卡住
  function idbTimeout(ms) {
    return new Promise(function (_, reject) {
      setTimeout(function () {
        reject(new Error('IndexedDB operation timeout (' + ms + 'ms)'));
      }, ms);
    });
  }

  function idbOp(db, storeName, mode, op) {
    return Promise.race([
      new Promise(function (resolve, reject) {
        var tx;
        var req;
        var reqResult;
        var reqError = null;
        try {
          tx = db.transaction(storeName, mode);
          req = op(tx.objectStore(storeName));
        } catch (e) {
          reject(e);
          return;
        }
        req.onsuccess = function () {
          // 先記結果，等 tx.oncomplete 才 resolve：WebKit 對配額不足有時是
          // req success 之後 transaction 才 abort（資料被回滾），若立刻 resolve
          // 就會誤判下載成功。監聽 tx.onabort 才不會 promise 永不 settle（畫面卡「下載中」）。
          reqResult = req.result;
        };
        req.onerror = function (event) {
          // 改由我們 reject；不阻止預設的話 transaction 會 abort，走下面的 onabort
          if (event && typeof event.preventDefault === 'function') {
            event.preventDefault();
          }
          reqError = req.error || makeIdbError('IndexedDB request failed', 'UnknownError');
        };
        tx.oncomplete = function () {
          if (reqError) {
            reject(reqError);
          } else {
            resolve(reqResult);
          }
        };
        tx.onabort = function () {
          reject(reqError || tx.error || makeIdbError('Transaction aborted', 'AbortError'));
        };
        tx.onerror = function () {
          // tx 層錯誤通常緊接 abort；先 reject 取第一個錯誤資訊（重複 reject 無害）
          reject(reqError || tx.error || makeIdbError('Transaction error', 'AbortError'));
        };
      }),
      idbTimeout(8000)
    ]);
  }

  function withStore(storeName, useDb, useMem) {
    if (typeof indexedDB === 'undefined') {
      return Promise.resolve().then(useMem);
    }
    return openDb().then(function (db) {
      if (!db) {
        return useMem();
      }
      return useDb(db);
    });
  }

  function pkgGet(key) {
    return withStore('packages',
      function (db) {
        return idbOp(db, 'packages', 'readonly', function (st) {
          return st.get(key);
        });
      },
      function () {
        return pkgMem.get(key) || null;
      }).then(function (v) {
        return v || null;
      });
  }

  function pkgPut(rec) {
    return withStore('packages',
      function (db) {
        return idbOp(db, 'packages', 'readwrite', function (st) {
          return st.put(rec);
        });
      },
      function () {
        pkgMem.set(rec.key, rec);
        return rec.key;
      });
  }

  function pkgDelete(key) {
    return withStore('packages',
      function (db) {
        return idbOp(db, 'packages', 'readwrite', function (st) {
          return st.delete(key);
        });
      },
      function () {
        pkgMem.delete(key);
      });
  }

  function assetGet(key) {
    return withStore('assets',
      function (db) {
        return idbOp(db, 'assets', 'readonly', function (st) {
          return st.get(key);
        });
      },
      function () {
        return assetMem.get(key) || null;
      }).then(function (v) {
        return v || null;
      });
  }

  function assetPut(rec) {
    return withStore('assets',
      function (db) {
        return idbOp(db, 'assets', 'readwrite', function (st) {
          return st.put(rec);
        });
      },
      function () {
        assetMem.set(rec.key, rec);
        return rec.key;
      }).catch(function () {
        // 小資源快取寫入失敗不影響顯示
      });
  }

  function isPersisted() {
    return typeof indexedDB !== 'undefined' && !idbFailed;
  }

  // 可用儲存空間（bytes）；無 API（iOS < 15.4）或失敗回 null，由呼叫端略過預檢
  function getFreeStorage() {
    try {
      if (typeof navigator !== 'undefined' && navigator.storage &&
          typeof navigator.storage.estimate === 'function') {
        return navigator.storage.estimate().then(function (est) {
          if (est && typeof est.quota === 'number' && typeof est.usage === 'number') {
            return Math.max(0, est.quota - est.usage);
          }
          return null;
        }).catch(function () {
          return null;
        });
      }
    } catch (e) { /* 舊瀏覽器無此 API */ }
    return Promise.resolve(null);
  }

  // 本地 Blob 記憶體快取（同 session 只開一次 IDB）
  // 只快取有效 blob：size > 0、且若 rec.size 存在則必須一致；異常/驗證失敗不快取、可重試
  var localBlobCache = {};

  // 判斷 record 內的 blob 是否可用（僅讀 size 屬性，不存取內容）
  function blobHealthy(rec) {
    if (!rec || !rec.blob) {
      return false;
    }
    var blob = rec.blob;
    // blob 必須可讀、非空
    if (typeof blob.size !== 'number' || blob.size <= 0) {
      return false;
    }
    // 若 record 有 size，blob 大小必須一致（截斷/受損檔不信任）
    if (typeof rec.size === 'number' && rec.size !== blob.size) {
      return false;
    }
    return true;
  }

  function getLocalBlob(key) {
    if (!localBlobCache[key]) {
      var p = pkgGet(key).then(function (rec) {
        return blobHealthy(rec) ? rec.blob : null;
      });
      // 不快取被拒絕/驗證失敗的 promise，下次呼叫時重試
      p.catch(function () {
        delete localBlobCache[key];
      });
      localBlobCache[key] = p;
    }
    return localBlobCache[key];
  }

  function blobText(blob) {
    if (blob && typeof blob.text === 'function') {
      return blob.text();
    }
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        resolve(String(reader.result));
      };
      reader.onerror = function () {
        reject(reader.error);
      };
      reader.readAsText(blob);
    });
  }

  // ------------------------------------------------------------------
  // session 快取（鏡像解析結果）
  // ------------------------------------------------------------------
  function storeGet(key) {
    try {
      return window.sessionStorage.getItem(MIRROR_STORE_KEY + key);
    } catch (e) {
      return null;
    }
  }

  function storeSet(key, value) {
    try {
      window.sessionStorage.setItem(MIRROR_STORE_KEY + key, value);
    } catch (e) {
      // 無法寫入就算了，下次重新探測
    }
  }

  // ------------------------------------------------------------------
  // 鏡像站解析（Range 探測順便帶回 ETag/size 供新鮮度比對）
  // ------------------------------------------------------------------
  function probeRangeInfo(url) {
    return fetch(url, {
      headers: { Range: 'bytes=0-0' },
      cache: 'no-store'
    }).then(function (resp) {
      var length = resp.headers.get('Content-Length');
      var acceptable =
        resp.status === 206 ||
        (resp.status === 200 && length !== null && Number(length) <= PROBE_MAX_BODY);
      if (!resp.ok || !acceptable) {
        // 服務端忽略了 Range（會下載整份檔案），放棄並斷線
        if (resp.body && typeof resp.body.cancel === 'function') {
          resp.body.cancel();
        }
        return null;
      }
      var size = null;
      var contentRange = resp.headers.get('Content-Range');
      if (contentRange) {
        var m = /\/(\d+)\s*$/.exec(contentRange);
        if (m) {
          size = Number(m[1]);
        }
      }
      if (size === null && resp.status === 200 && length !== null) {
        size = Number(length);
      }
      var info = {
        url: resp.url || url,
        etag: resp.headers.get('ETag'),
        lastModified: resp.headers.get('Last-Modified'),
        size: size
      };
      return resp.arrayBuffer().then(
        function () {
          return info;
        },
        function () {
          return info;
        }
      );
    }, function () {
      return null;
    });
  }

  // 用 Range 探測：成功代表「可用 + 支援 CORS + 支援 Range」
  function probeRange(url) {
    return probeRangeInfo(url).then(function (info) {
      return info ? info.url : null;
    });
  }

  // 分流器連不上時的正規做法：讀 /v1/sites，挑 CORS:true 的站
  function fromSitesListInfo(fileUrl) {
    var base = fileUrl.substring(fileUrl.lastIndexOf('/') + 1);
    return fetch(DIVERER + 'sites', { cache: 'no-store' })
      .then(function (resp) {
        return resp.ok ? resp.json() : null;
      })
      .then(function (sites) {
        if (!Array.isArray(sites)) {
          return null;
        }
        for (var i = 0; i < sites.length; i++) {
          var sources = (sites[i] && sites[i].Sources) || [];
          for (var j = 0; j < sources.length; j++) {
            var src = sources[j];
            if (
              src &&
              src.CORS &&
              src.Status === 1 &&
              typeof src.URL === 'string' &&
              src.URL.substring(src.URL.length - base.length - 1) === '/' + base
            ) {
              return probeRangeInfo(src.URL);
            }
          }
        }
        return null;
      })
      .catch(function () {
        return null;
      });
  }

  function resolveFreshInfo(fileUrl, storeKey) {
    var tries = 0;
    function attempt() {
      return probeRangeInfo(fileUrl).then(function (info) {
        if (info) {
          storeSet(storeKey, info.url);
          return info;
        }
        tries += 1;
        if (tries < MAX_MIRROR_TRIES) {
          return attempt();
        }
        return fromSitesListInfo(fileUrl).then(function (siteInfo) {
          if (!siteInfo) {
            throw new Error('找不到可用的鏡像站: ' + fileUrl);
          }
          storeSet(storeKey, siteInfo.url);
          return siteInfo;
        });
      });
    }
    return attempt();
  }

  // 回傳 {url, etag, lastModified, size}
  function resolveMirrorInfo(fileUrl) {
    var cached = storeGet(fileUrl);
    if (!cached) {
      return resolveFreshInfo(fileUrl, fileUrl);
    }
    return probeRangeInfo(cached).then(function (info) {
      return info || resolveFreshInfo(fileUrl, fileUrl);
    });
  }

  // 回傳一個「確定能用」的完整檔案 URL（含分流器本身的可能）
  function resolveMirror(fileUrl) {
    return resolveMirrorInfo(fileUrl).then(function (info) {
      return info.url;
    });
  }

  // ------------------------------------------------------------------
  // 小資源快取（style / sprite）：線上抓到就存，網路失敗時用本地備份
  // ------------------------------------------------------------------
  function assetKeyOf(url) {
    var base = 'http://localhost/';
    try {
      if (typeof window !== 'undefined' && window.location && window.location.href) {
        base = window.location.href;
      }
    } catch (e) { /* 用預設 base */ }
    try {
      var u = new URL(url, base);
      var marker = '/rudymap_pmtiles_style/';
      var idx = u.pathname.indexOf(marker);
      if (idx >= 0) {
        // 分流器（/v1/rudymap_pmtiles_style/…）與鏡像（/rudymap_pmtiles_style/…）
        // 正規化為同一個 key
        return 'assets:' + u.pathname.slice(idx) + u.search;
      }
      return 'assets:' + u.pathname;
    } catch (e) {
      return 'assets:' + String(url);
    }
  }

  function saveAsset(url, blob, type, etag) {
    if (!blob) {
      return Promise.resolve();
    }
    return assetPut({
      key: assetKeyOf(url),
      blob: blob,
      type: type || blob.type || '',
      etag: etag || null,
      updatedAt: Date.now()
    });
  }

  function assetResponse(rec) {
    return new Response(rec.blob, {
      status: 200,
      headers: { 'Content-Type': rec.type || 'application/octet-stream' }
    });
  }

  function cachedFetch(url, init) {
    var key = assetKeyOf(url);
    var network = isOffline()
      ? Promise.reject(new Error('離線且無網路: ' + url))
      : fetch(url, init);
    return network.then(function (resp) {
      if (resp && resp.ok) {
        try {
          resp.clone().blob().then(function (blob) {
            saveAsset(url, blob, resp.headers.get('Content-Type'), resp.headers.get('ETag'));
          }).catch(function () { /* 快取失敗不影響顯示 */ });
        } catch (e) { /* clone 不可用就算了 */ }
      }
      return resp;
    }).catch(function (err) {
      return assetGet(key).then(function (rec) {
        if (rec && rec.blob) {
          return assetResponse(rec);
        }
        throw err;
      });
    });
  }

  // ------------------------------------------------------------------
  // 樣式（paper.json）：線上 'no-cache' 回驗證保證拿到最新，
  // 失敗（離線）時退回本地備份
  // ------------------------------------------------------------------
  function archiveUrlOf(style, styleUrl) {
    var topo = style.sources && style.sources.topo;
    if (!topo || !topo.url) {
      return null;
    }
    var url = stripPmtilesProtocol(topo.url);
    if (!/^https?:\/\//i.test(url)) {
      // 鏡像站版本的樣式用的是相對路徑
      try {
        url = new URL(url, styleUrl).href;
      } catch (e) {
        return null;
      }
    }
    return url;
  }

  function fetchStyle(styleUrl) {
    var network = isOffline()
      ? Promise.reject(new Error('離線，直接使用本地樣式備份'))
      : fetch(styleUrl, { cache: 'no-cache' });
    return network.then(function (resp) {
      if (!resp.ok) {
        throw new Error('樣式讀取失敗: HTTP ' + resp.status + ' ' + styleUrl);
      }
      return resp.text().then(function (text) {
        saveAsset(styleUrl, new Blob([text], { type: 'application/json' }),
          'application/json', resp.headers.get('ETag'));
        return JSON.parse(text);
      });
    }).catch(function (err) {
      return assetGet(assetKeyOf(styleUrl)).then(function (rec) {
        if (!rec || !rec.blob) {
          throw err;
        }
        return blobText(rec.blob).then(function (text) {
          return JSON.parse(text);
        });
      });
    });
  }

  // sprite 探測失敗就換鏡像站，再不行降級（地圖可畫，只是沒圖示/花紋）；
  // 離線時改看本地 sprite 快取，有就保留、沒有才降級
  function checkSprite(style) {
    if (!style.sprite) {
      return Promise.resolve(style);
    }
    var sprite = style.sprite;
    var base = typeof sprite === 'string' ? sprite : sprite[0] && sprite[0].url;
    if (!base) {
      return Promise.resolve(style);
    }
    if (isOffline()) {
      return assetGet(assetKeyOf(base + '.json')).then(function (rec) {
        if (rec) {
          return style;
        }
        console.warn('[vectorstyle] 離線且無 sprite 快取，降級為無圖示/花紋');
        delete style.sprite;
        return style;
      });
    }
    return probeRange(base + '.json').then(function (ok) {
      if (ok) {
        return style;
      }
      return resolveMirror(base + '.json').then(
        function (url) {
          var fixed = url.replace(/\.json$/, '');
          if (typeof sprite === 'string') {
            style.sprite = fixed;
          } else {
            sprite[0].url = fixed;
          }
          return style;
        },
        function (err) {
          return assetGet(assetKeyOf(base + '.json')).then(function (rec) {
            if (rec) {
              return style;
            }
            console.warn('[vectorstyle] sprite 無法載入，降級為無圖示/花紋', err);
            delete style.sprite;
            return style;
          });
        }
      );
    });
  }

  function comparePackage(local, info) {
    if (!local) {
      return 'not-downloaded';
    }
    // 本地 blob 損毀（0 bytes 或與 record size 不符）一律視為 stale：
    // 線上時 prepareStyle 會觸發背景下載自癒，離線時 UI 也會提示重新下載
    if (!blobHealthy(local)) {
      return 'stale';
    }
    if (info) {
      if (local.etag && info.etag) {
        return local.etag === info.etag ? 'fresh' : 'stale';
      }
      if (info.size && local.size) {
        var sameSize = local.size === info.size;
        var sameModified = !info.lastModified || !local.lastModified ||
          local.lastModified === info.lastModified;
        return sameSize && sameModified ? 'fresh' : 'stale';
      }
    }
    return 'unknown';
  }

  function prepareStyle(style, styleUrl) {
    var archiveUrl = archiveUrlOf(style, styleUrl);
    if (!archiveUrl) {
      return Promise.reject(new Error('樣式缺少 pmtiles source: ' + styleUrl));
    }
    var key = archiveKeyOf(archiveUrl);
    return pkgGet(key).then(function (local) {
      function useLocalLogical() {
        // 邏輯 URL：CachingSource 依檔名命中本地封包，與實際鏡像 host 無關
        style.sources.topo.url = 'pmtiles://' + archiveUrl;
        return checkSprite(style).then(function () {
          return style;
        });
      }
      if (local && isOffline()) {
        return useLocalLogical();
      }
      return resolveMirrorInfo(archiveUrl).then(function (info) {
        style.sources.topo.url = 'pmtiles://' + info.url;
        if (local && comparePackage(local, info) === 'stale') {
          // 本 session 先用本地舊版畫面（不空白），新版背景下載換新
          scheduleBackgroundUpdate(key, info);
        }
        return checkSprite(style);
      }).then(function () {
        return style;
      }, function (err) {
        // 探測失敗（例如實際離線）但有本地封包時，仍可離線瀏覽
        if (local) {
          return useLocalLogical();
        }
        throw err;
      });
    });
  }

  // ------------------------------------------------------------------
  // PMTiles（自建 Source：本地封包優先，否則 Range 讀網路）
  // ------------------------------------------------------------------
  function CachingSource(url) {
    this.url = url;
  }

  CachingSource.prototype.getKey = function () {
    return this.url;
  };

  CachingSource.prototype.getBytes = function (offset, length, signal) {
    var url = this.url;
    var key = archiveKeyOf(url);
    function fetchRange() {
      return fetch(url, {
        headers: { Range: 'bytes=' + offset + '-' + (offset + length - 1) },
        signal: signal,
        cache: 'default'
      }).then(function (resp) {
        if (!resp.ok) {
          throw new Error('PMTiles 讀取失敗: HTTP ' + resp.status + ' ' + url);
        }
        return resp.arrayBuffer().then(function (data) {
          if (data.byteLength !== length) {
            throw new Error('PMTiles 讀取失敗: short read ' + data.byteLength + '/' + length + ' ' + url);
          }
          return { data: data, etag: resp.headers.get('ETag') || undefined };
        });
      });
    }
    return getLocalBlob(key).then(function (blob) {
      if (blob) {
        return blob.slice(offset, offset + length).arrayBuffer().then(function (data) {
          if (data.byteLength !== length) {
            // 本地 blob 不足以滿足請求，回退至網路
            return fetchRange();
          }
          return { data: data, etag: undefined };
        }, function () {
          // blob.slice 或 arrayBuffer 失敗（例如非 Blob 物件），回退至網路
          return fetchRange();
        });
      }
      return fetchRange();
    });
  };

  var pmtilesInstances = {};
  function getPmtiles(archiveUrl) {
    if (!pmtilesInstances[archiveUrl]) {
      pmtilesInstances[archiveUrl] = new window.pmtiles.PMTiles(
        new CachingSource(archiveUrl)
      );
    }
    return pmtilesInstances[archiveUrl];
  }

  function invalidatePmtiles(key) {
    Object.keys(pmtilesInstances).forEach(function (u) {
      if (archiveKeyOf(u) === key) {
        delete pmtilesInstances[u];
      }
    });
  }

  function fetchTileJson(archiveUrl) {
    return getPmtiles(archiveUrl)
      .getTileJson('pmtiles://' + archiveUrl)
      .then(function (tileJson) {
        return new Response(JSON.stringify(tileJson), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      });
  }

  function fetchTile(archiveUrl, z, x, y) {
    return getPmtiles(archiveUrl).getZxy(z, x, y).then(function (tile) {
      if (!tile) {
        // 範圍外（例如離島、海面）沒有圖磚
        return new Response(null, { status: 404 });
      }
      return new Response(tile.data, {
        status: 200,
        headers: { 'Content-Type': 'application/x-protobuf' }
      });
    });
  }

  function handlePmtiles(url) {
    var full = stripPmtilesProtocol(url);
    var match = TILE_PATH_RE.exec(full);
    if (match) {
      // 圖磚 URL 形如 <archive>/z/x/y.mvt，PMTiles 實體只能吃檔案本身
      return fetchTile(full.substring(0, match.index), Number(match[1]), Number(match[2]), Number(match[3]));
    }
    return fetchTileJson(full);
  }

  // ------------------------------------------------------------------
  // 離線封包下載 / 新鮮度檢查
  // ------------------------------------------------------------------
  var packageDownloads = {};

  // iOS Safari 配額不足會以 QuotaExceededError 呈現（DOMException code 22 為舊碼）
  function isQuotaError(err) {
    if (!err) {
      return false;
    }
    if (err.quotaError) {
      return true;
    }
    return err.name === 'QuotaExceededError' || err.code === 22;
  }

  function statusFromRecord(rec) {
    var blob = rec.blob || null;
    return {
      downloaded: true,
      // 本地 blob 是否可用（僅讀 size 屬性，不存取內容）
      blobOk: blobHealthy(rec),
      blobSize: blob && typeof blob.size === 'number' ? blob.size : null,
      key: rec.key,
      url: rec.url || null,
      size: rec.size || null,
      etag: rec.etag || null,
      lastModified: rec.lastModified || null,
      updatedAt: rec.updatedAt || null,
      persisted: isPersisted()
    };
  }

  function downloadFromUrl(url, key, info, onProgress) {
    return fetch(url, { cache: 'no-store' }).then(function (resp) {
      if (!resp.ok) {
        throw new Error('PMTiles 下載失敗: HTTP ' + resp.status + ' ' + url);
      }
      var etag = resp.headers.get('ETag') || (info && info.etag) || null;
      var lastModified = resp.headers.get('Last-Modified') ||
        (info && info.lastModified) || null;
      var total = parseInt(resp.headers.get('Content-Length'), 10);
      if (isNaN(total)) {
        total = (info && info.size) || null;
      }
      var finalUrl = resp.url || url;

      function finish(blob) {
        if (total && blob.size !== total) {
          throw new Error('離線封包下載不完整: ' + blob.size + '/' + total);
        }
        return {
          key: key,
          url: finalUrl,
          etag: etag,
          lastModified: lastModified,
          size: blob.size,
          blob: blob,
          updatedAt: Date.now()
        };
      }

      if (resp.body && typeof resp.body.getReader === 'function') {
        var reader = resp.body.getReader();
        var parts = [];
        var received = 0;
        var lastReport = 0;
        function pump() {
          return reader.read().then(function (result) {
            if (result.done) {
              return finish(new Blob(parts, { type: 'application/octet-stream' }));
            }
            parts.push(result.value);
            received += result.value.byteLength;
            var now = Date.now();
            if (onProgress && now - lastReport >= 200) {
              lastReport = now;
              try {
                onProgress(received, total);
              } catch (e) { /* 進度回呼錯誤不中斷下載 */ }
            }
            return pump();
          });
        }
        return pump().then(function (rec) {
          if (onProgress) {
            try {
              onProgress(rec.size, total);
            } catch (e) { /* 同上 */ }
          }
          return rec;
        });
      }
      return resp.blob().then(finish);
    });
  }

  function downloadResolved(info, key, onProgress) {
    if (packageDownloads[key]) {
      return packageDownloads[key];
    }
    var p = downloadFromUrl(info.url, key, info, onProgress).then(function (rec) {
      return pkgPut(rec).then(function () {
        delete localBlobCache[key];
        invalidatePmtiles(key);
        return rec;
      }).catch(function (err) {
        // 儲存失敗：iOS Safari 每站 IndexedDB 預設配額僅約 50MB，遠小於 330MB 封包，
        // 會以 QuotaExceededError（或 transaction abort）形式失敗。轉成帶 quotaError
        // 標記的錯誤拋出，讓 UI 顯示可操作提示（提高 Safari 網站儲存空間）。
        var quota = isQuotaError(err);
        console.warn('[vectorstyle] 離線封包儲存失敗' + (quota ? '（儲存配額不足）' : ''), err);
        var e = new Error(quota
          ? '離線封包儲存失敗：本機儲存空間不足'
          : '離線封包儲存失敗: ' + (err && err.message ? err.message : err));
        e.quotaError = quota;
        e.cause = err;
        throw e;
      });
    });
    packageDownloads[key] = p;
    var done = function () {
      if (packageDownloads[key] === p) {
        delete packageDownloads[key];
      }
    };
    p.then(done, done);
    return p;
  }

  var bgAttempted = {};
  function scheduleBackgroundUpdate(key, info) {
    if (packageDownloads[key] || bgAttempted[key]) {
      return;
    }
    bgAttempted[key] = Date.now();
    downloadResolved(info, key, null).catch(function (err) {
      console.warn('[vectorstyle] 離線封包背景更新失敗，下次再試', err);
    });
  }

  // 下載（或強制更新）離線封包。archiveUrl 可傳分流器 URL。
  // onProgress(receivedBytes, totalBytes|null)
  // 回傳 statusFromRecord 結果；若下載前偵測到可用空間不足，額外帶 storageWarning
  // 字串（仍繼續下載：Safari 的 estimate 不一定準，真正失敗會走 quotaError 路徑）。
  function downloadPackage(archiveUrl, onProgress) {
    var logical = stripPmtilesProtocol(archiveUrl);
    var key = archiveKeyOf(logical);
    return resolveMirrorInfo(logical).then(function (info) {
      return getFreeStorage().then(function (free) {
        var need = (info && info.size) || 330 * 1024 * 1024;
        var warn = null;
        if (free !== null && free < need) {
          warn = '本機儲存扣打不足（圖磚檔約 ' + Math.ceil(need / 1048576) +
            'MB，剩餘約 ' + Math.round(free / 1048576) + 'MB）';
          console.warn('[vectorstyle] ' + warn);
        }
        return downloadResolved(info, key, onProgress).then(function (rec) {
          var st = statusFromRecord(rec);
          if (warn) {
            st.storageWarning = warn;
          }
          return st;
        });
      });
    });
  }

  function getPackageStatus(archiveUrl) {
    var key = archiveKeyOf(archiveUrl);
    return pkgGet(key).then(function (rec) {
      return rec ? statusFromRecord(rec) : { downloaded: false, key: key };
    });
  }

  // 比對本地封包與遠端最新版：state = fresh | stale | unknown | not-downloaded
  function checkForUpdate(archiveUrl) {
    var logical = stripPmtilesProtocol(archiveUrl);
    var key = archiveKeyOf(logical);
    return pkgGet(key).then(function (local) {
      return resolveMirrorInfo(logical).then(function (info) {
        return {
          state: comparePackage(local, info),
          downloaded: !!local,
          key: key,
          archiveUrl: logical,
          local: local ? statusFromRecord(local) : null,
          remote: {
            url: info.url,
            etag: info.etag || null,
            lastModified: info.lastModified || null,
            size: info.size || null
          }
        };
      }, function (err) {
        return {
          state: local ? 'unknown' : 'not-downloaded',
          downloaded: !!local,
          key: key,
          archiveUrl: logical,
          local: local ? statusFromRecord(local) : null,
          remote: null,
          error: String(err && err.message ? err.message : err)
        };
      });
    });
  }

  function resolveArchiveForStyle(styleUrl) {
    return fetchStyle(styleUrl).then(function (style) {
      var archiveUrl = archiveUrlOf(style, styleUrl);
      if (!archiveUrl) {
        throw new Error('樣式缺少 pmtiles source: ' + styleUrl);
      }
      return archiveUrl;
    });
  }

  function getStylePackageStatus(styleUrl) {
    return resolveArchiveForStyle(styleUrl).then(function (archiveUrl) {
      return getPackageStatus(archiveUrl).then(function (st) {
        st.archiveUrl = archiveUrl;
        return st;
      });
    });
  }

  // 下載封包時順便把離線瀏覽需要的周邊資源抓齊（fire-and-forget）：
  // olms/pmtiles CDN 函式庫、sprite 圖示、glyph 文字。
  function prefetchStyleAssets(styleUrl) {
    // CDN 函式庫（樣式 JSON 由 fetchStyle 存入 assets）
    Promise.all([loadOlms(), loadPmtiles()]).catch(function (err) {
      console.warn('[vectorstyle] 函式庫預先快取失敗（離線啟動可能不可用）', err);
    });
    // sprite 與 glyph（幾 MB，秒級）
    fetchStyle(styleUrl).then(function (style) {
      var jobs = [];
      var sprite = style.sprite;
      var bases = [];
      if (typeof sprite === 'string') {
        bases.push(sprite);
      } else if (sprite && sprite.length) {
        sprite.forEach(function (s) {
          if (s && s.url) {
            bases.push(s.url);
          }
        });
      }
      bases.forEach(function (base) {
        ['.json', '.png', '@2x.json', '@2x.png'].forEach(function (suf) {
          jobs.push(cachedFetch(base + suf).catch(function () {
            // 分流器不可用時改試鏡像站（checkSprite 同款策略）
            return resolveMirror(base + '.json').then(function (m) {
              return cachedFetch(m.replace(/\.json$/, '') + suf);
            });
          }).catch(function () { /* 抓不到就離線時無圖示（可降級） */ }));
        });
      });
      var glyphs = style.glyphs;
      if (glyphs && glyphs.indexOf('{fontstack}') >= 0 && glyphs.indexOf('{range}') >= 0) {
        var fonts = {};
        (style.layers || []).forEach(function (l) {
          var tf = l && l.layout && l.layout['text-font'];
          if (tf && tf.length) {
            fonts[tf[0]] = true;
          }
        });
        Object.keys(fonts).forEach(function (font) {
          for (var r = 0; r < 256; r++) {
            var url = glyphs
              .replace('{fontstack}', encodeURIComponent(font))
              .replace('{range}', r * 256 + '-' + (r * 256 + 255));
            jobs.push(cachedFetch(url).catch(function () { /* 單段失敗不影響其他 */ }));
          }
        });
      }
      // 並發限制 6，禮貌不佔頻寬
      var i = 0;
      function next() {
        if (i >= jobs.length) {
          return Promise.resolve();
        }
        var j = jobs[i++];
        return j.then(next, next);
      }
      var starters = [];
      for (var k = 0; k < Math.min(6, jobs.length); k++) {
        starters.push(next());
      }
      return Promise.all(starters);
    }).catch(function (err) {
      console.warn('[vectorstyle] 離線周邊資源預先快取失敗', err);
    });
  }

  function downloadForStyle(styleUrl, onProgress) {
    prefetchStyleAssets(styleUrl);
    return resolveArchiveForStyle(styleUrl).then(function (archiveUrl) {
      return downloadPackage(archiveUrl, onProgress);
    });
  }

  function clearPackage(archiveUrl) {
    var key = archiveKeyOf(archiveUrl);
    return pkgDelete(key).then(function () {
      delete localBlobCache[key];
      invalidatePmtiles(key);
      return { downloaded: false, key: key };
    });
  }

  // ------------------------------------------------------------------
  // ol-mapbox-style 的唯一網路出口（小資源走 cachedFetch 保證離線備份）
  // ------------------------------------------------------------------
  function transformRequest(url, type) {
    if (/^\s*pmtiles:\/\//i.test(url)) {
      return handlePmtiles(url);
    }
    if (type === 'Style') {
      return cachedFetch(url, { cache: 'no-cache' });
    }
    // Sprite（json）、SpriteImage（要回 Promise<Response>，回 Response 會被忽略）
    return cachedFetch(url);
  }

  // ------------------------------------------------------------------
  // 對外
  // ------------------------------------------------------------------
  function applyTo(layer, styleUrl) {
    return Promise.all([loadOlms(), loadPmtiles()])
      .then(function () {
        return fetchStyle(styleUrl);
      })
      .then(function (style) {
        return prepareStyle(style, styleUrl);
      })
      .then(function (style) {
        return window.olms.applyBackground(layer, style).then(function () {
          return window.olms.applyStyle(layer, style, {
            transformRequest: transformRequest,
            styleUrl: styleUrl
          });
        });
      });
  }

  return {
    applyTo: applyTo,
    transformRequest: transformRequest,
    resolveMirror: resolveMirror,
    CachingSource: CachingSource,
    downloadPackage: downloadPackage,
    downloadForStyle: downloadForStyle,
    prefetchStyleAssets: prefetchStyleAssets,
    getPackageStatus: getPackageStatus,
    getStylePackageStatus: getStylePackageStatus,
    checkForUpdate: checkForUpdate,
    clearPackage: clearPackage
  };
})();
