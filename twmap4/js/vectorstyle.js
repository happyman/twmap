// 魯地圖 向量版（PMTiles + ol-mapbox-style）
// 參考：https://rudymap.tw/developers#web-pmtiles
//
// 設計重點：
// 1. ol-mapbox-style 的所有資源（Style / TileJSON Tiles / Sprite）都只經由
//    transformRequest(url, type) 一條路出去，所以這裡是唯一的網路出口。
// 2. 分流器 rudymap.tw/v1/… 會 302 到鏡像站，部分鏡像站沒有 CORS，
//    所以要用 Range 探測挑一個能用的站（見 resolveMirror）。
// 3. ol-mapbox-style 與 pmtiles 都是延遲載入，只有選到這個圖層才會下載。
// 4. 離線封包：使用者可選「下載離線包」，把整份 PMTiles（約 330MB）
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
  var DB_VERSION = 2;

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
  // packages: 封包 metadata（etag/size/chunks 摘要；不再內嵌大 blob）
  // assets:   style JSON / sprite 等小資源 Blob
  // chunks:   離線封包分塊（id = key:idx）— WebKit/iOS 對單筆超大 Blob 的
  //           IndexedDB 寫入會靜默失敗/消失，改成分塊小記錄才可靠
  // ------------------------------------------------------------------
  var CHUNK_SIZE = 8 * 1024 * 1024;  // 8MB per chunk
  var CHUNKS_PER_TX = 4;             // 每個 tx 約 32MB，配額/回滾偵測以 tx 為單位
  var pkgMem = new Map();
  var assetMem = new Map();
  var chunkMem = new Map();
  var localBlobCache = {};  // pkgGet cache for readLocalBytes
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
          if (!db.objectStoreNames.contains('chunks')) {
            db.createObjectStore('chunks', { keyPath: 'id' });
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

  // op(store) 可回傳單一 request 或 request 陣列；逾時預設 8s（分塊寫入傳更長）
  function idbOp(db, storeName, mode, op, timeoutMs) {
    return Promise.race([
      new Promise(function (resolve, reject) {
        var tx;
        var reqs;
        var results;
        var reqError = null;
        try {
          tx = db.transaction(storeName, mode);
          var r = op(tx.objectStore(storeName));
          reqs = Array.isArray(r) ? r : [r];
          results = new Array(reqs.length);
        } catch (e) {
          reject(e);
          return;
        }
        reqs.forEach(function (req, i) {
          if (!req) {
            return;
          }
          req.onsuccess = function () {
            // 先記結果，等 tx.oncomplete 才 resolve：WebKit 對配額不足有時是
            // req success 之後 transaction 才 abort（資料被回滾），若立刻 resolve
            // 就會誤判下載成功。監聽 tx.onabort 才不會 promise 永不 settle（畫面卡「下載中」）。
            results[i] = req.result;
          };
          req.onerror = function (event) {
            // 改由我們 reject；不阻止預設的話 transaction 會 abort，走下面的 onabort
            if (event && typeof event.preventDefault === 'function') {
              event.preventDefault();
            }
            reqError = req.error || makeIdbError('IndexedDB request failed', 'UnknownError');
          };
        });
        tx.oncomplete = function () {
          if (reqError) {
            reject(reqError);
          } else {
            resolve(results.length === 1 ? results[0] : results);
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
      idbTimeout(timeoutMs || 8000)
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

  // 分塊 id 的 key 範圍（key:0 … key:\uffff），用於 count / 批次刪除
  function chunkKeyRange(key) {
    return IDBKeyRange.bound(key + ':', key + ':\uffff', false, false);
  }

  function chunkGet(id) {
    return withStore('chunks',
      function (db) {
        return idbOp(db, 'chunks', 'readonly', function (st) {
          return st.get(id);
        });
      },
      function () {
        return chunkMem.get(id) || null;
      }).then(function (v) {
        return v || null;
      });
  }

  // 一個 tx 寫一批分塊（約 32MB）：配額不足/回滾以批為單位偵測
  function chunkPutBatch(records) {
    return withStore('chunks',
      function (db) {
        return idbOp(db, 'chunks', 'readwrite', function (st) {
          return records.map(function (r) {
            return st.put(r);
          });
        }, 30000);
      },
      function () {
        records.forEach(function (r) {
          chunkMem.set(r.id, r);
        });
      });
  }

  function chunkCount(key) {
    return withStore('chunks',
      function (db) {
        return idbOp(db, 'chunks', 'readonly', function (st) {
          return st.count(chunkKeyRange(key));
        });
      },
      function () {
        var n = 0;
        chunkMem.forEach(function (v, k) {
          if (k.indexOf(key + ':') === 0) {
            n++;
          }
        });
        return n;
      }).then(function (n) {
        return typeof n === 'number' ? n : 0;
      });
  }

  function chunkDeleteAll(key) {
    return withStore('chunks',
      function (db) {
        return idbOp(db, 'chunks', 'readwrite', function (st) {
          return st.delete(chunkKeyRange(key));
        }, 30000);
      },
      function () {
        chunkMem.forEach(function (v, k) {
          if (k.indexOf(key + ':') === 0) {
            chunkMem.delete(k);
          }
        });
      });
  }

  // 清理孤兒分塊：有 chunks 但無 meta record（上次下載中斷的殘骸）
  // 佔著空間又用不到，查狀態時自動清掉
  function cleanupOrphanChunks(key) {
    return pkgGet(key).then(function (rec) {
      if (rec) {
        return; // 有 meta，不清理
      }
      return chunkCount(key).then(function (n) {
        if (n > 0) {
          console.warn('[vectorstyle] 清理孤兒分塊 ' + n + ' 筆: ' + key);
          return chunkDeleteAll(key);
        }
      });
    }).catch(function () { /* 清理失敗不影響主流程 */ });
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

  // 判斷「舊版單一 blob」record 內的 blob 是否可用（僅讀 size 屬性，不存取內容）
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

  // 封包 record 記憶體快取（同 session 只開一次 IDB；新格式 record 不含
  // blob、很輕；舊格式含 blob 亦僅為檔案參照）
  // 不快取被拒絕的 promise，下次呼叫時重試
  function pkgGetCached(key) {
    if (!localBlobCache[key]) {
      var p = pkgGet(key);
      p.catch(function () {
        delete localBlobCache[key];
      });
      localBlobCache[key] = p;
    }
    return localBlobCache[key];
  }

  // blob 切片 → ArrayBuffer（arrayBuffer() 不可用時退回 FileReader）
  function sliceBytes(blob, from, to) {
    var s = blob.slice(from, to);
    if (s && typeof s.arrayBuffer === 'function') {
      return s.arrayBuffer();
    }
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        resolve(reader.result);
      };
      reader.onerror = function () {
        reject(reader.error);
      };
      reader.readAsArrayBuffer(s);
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

  // MapLibre line-width 單位是 point (1/72 inch)，OpenLayers stroke width 是 CSS pixel
  // 96 DPI 下 1 point = 96/72 = 4/3 CSS pixel，需乘以 4/3 轉換
  var LINE_WIDTH_SCALE = 4 / 3;

  // 縮放 line-dasharray 內的所有數值（支援純陣列與 expression）
  function scaleDashArray(arr) {
    if (!Array.isArray(arr)) {
      return;
    }
    // 檢查是否為 expression 格式（第一個元素為字串如 "step", "interpolate"）
    var isExpression = typeof arr[0] === 'string';
    var startIdx = isExpression ? 1 : 0;
    // expression 可能有 nested literal 陣列，遞迴處理
    for (var i = startIdx; i < arr.length; i++) {
      var v = arr[i];
      if (typeof v === 'number') {
        arr[i] = v * LINE_WIDTH_SCALE;
      } else if (Array.isArray(v)) {
        // nested array（如 ["literal", [dash, gap]] 或 step 的值）
        scaleDashArray(v);
      }
    }
  }

  function scaleLineWidths(style) {
    if (!style || !style.layers) {
      return;
    }
    style.layers.forEach(function (layer) {
      if (layer.type === 'line' && layer.paint && typeof layer.paint['line-width'] !== 'undefined') {
        var v = layer.paint['line-width'];
        // 處理 expression (interpolate/step 等) 與純數值
        // 先乘 4/3 (MapLibre point → CSS pixel)，再套用最小寬度
        // 最小寬度 0.4px：在 devicePixelRatio=2 時為 0.8 device px，足以避免虛線感，
        // 同時保留 major(0.67) vs minor(0.27) 等原始比例關係
        var MIN_LINE_WIDTH = 0.4;
        if (typeof v === 'number') {
          layer.paint['line-width'] = Math.max(v * LINE_WIDTH_SCALE, MIN_LINE_WIDTH);
        } else if (Array.isArray(v)) {
          // expression: ["interpolate", ..., zoom, value1, zoom2, value2, ...]
          // 只縮放數值部分
          for (var i = 2; i < v.length; i++) {
            if (typeof v[i] === 'number') {
              v[i] = Math.max(v[i] * LINE_WIDTH_SCALE, MIN_LINE_WIDTH);
            }
          }
        }
      }
      // line-gap-width 也要縮放
      if (layer.type === 'line' && layer.paint && typeof layer.paint['line-gap-width'] !== 'undefined') {
        var g = layer.paint['line-gap-width'];
        if (typeof g === 'number') {
          layer.paint['line-gap-width'] = g * LINE_WIDTH_SCALE;
        } else if (Array.isArray(g)) {
          for (var i = 2; i < g.length; i++) {
            if (typeof g[i] === 'number') {
              g[i] = g[i] * LINE_WIDTH_SCALE;
            }
          }
        }
      }
      // line-dasharray 也要縮放（MapLibre point → CSS pixel）
      if (layer.type === 'line' && layer.paint && typeof layer.paint['line-dasharray'] !== 'undefined') {
        var d = layer.paint['line-dasharray'];
        if (Array.isArray(d)) {
          // 可能是純陣列 [dash, gap, dash, gap...] 或 expression ["step", ...]
          // expression 格式：["step", ["zoom"], ["literal", [dash, gap]], zoom2, ["literal", [dash2, gap2]], ...]
          // 我們需要遞迴縮放所有數值
          scaleDashArray(d);
        }
      }
      // text-halo-width (symbol layer) 也受影響
      if (layer.type === 'symbol' && layer.paint && typeof layer.paint['text-halo-width'] !== 'undefined') {
        var h = layer.paint['text-halo-width'];
        if (typeof h === 'number') {
          layer.paint['text-halo-width'] = h * LINE_WIDTH_SCALE;
        } else if (Array.isArray(h)) {
          for (var i = 2; i < h.length; i++) {
            if (typeof h[i] === 'number') {
              h[i] = h[i] * LINE_WIDTH_SCALE;
            }
          }
        }
      }
      // icon-halo-width
      if (layer.type === 'symbol' && layer.paint && typeof layer.paint['icon-halo-width'] !== 'undefined') {
        var ih = layer.paint['icon-halo-width'];
        if (typeof ih === 'number') {
          layer.paint['icon-halo-width'] = ih * LINE_WIDTH_SCALE;
        } else if (Array.isArray(ih)) {
          for (var i = 2; i < ih.length; i++) {
            if (typeof ih[i] === 'number') {
              ih[i] = ih[i] * LINE_WIDTH_SCALE;
            }
          }
        }
      }
      // circle-radius, circle-stroke-width (circle layer)
      if (layer.type === 'circle' && layer.paint) {
        ['circle-radius', 'circle-stroke-width'].forEach(function (prop) {
          if (typeof layer.paint[prop] !== 'undefined') {
            var cv = layer.paint[prop];
            if (typeof cv === 'number') {
              layer.paint[prop] = cv * LINE_WIDTH_SCALE;
            } else if (Array.isArray(cv)) {
              for (var i = 2; i < cv.length; i++) {
                if (typeof cv[i] === 'number') {
                  cv[i] = cv[i] * LINE_WIDTH_SCALE;
                }
              }
            }
          }
        });
      }
      // fill-extrusion-height (單位是 meter，不需縮放)
      // raster 不需處理
    });
  }

  function comparePackage(local, info) {
    if (!local) {
      return 'not-downloaded';
    }
    // 舊版單一 blob 損毀（0 bytes 或與 record size 不符）→ stale：
    // 線上時 prepareStyle 會觸發背景下載自癒，離線時 UI 也會提示重新下載。
    // 分塊（新格式）沒有 .blob，健康狀況由 packageHealth() 異步檢查。
    if (local.blob && !blobHealthy(local)) {
      return 'stale';
    }
    if (!local.blob && !(local.chunks && local.chunks.count > 0)) {
      return 'stale'; // record 兩種內容都沒有 = 損毀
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
    // 先縮放 line-width 等樣式屬性（MapLibre point → OpenLayers CSS pixel）
    scaleLineWidths(style);
    // 儲存修改後的 style 供除錯
    _lastStyle = style;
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
        if (local) {
          // 舊版 blob 損毀或分塊缺損 → 背景重新下載自癒
          packageHealth(local).then(function (health) {
            if (health === 'corrupt' || comparePackage(local, info) === 'stale') {
              // 本 session 先用本地舊版畫面（不空白），新版背景下載換新
              scheduleBackgroundUpdate(key, info);
            }
          });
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

  // 讀取本地封包 [offset, offset+length) 的內容；讀不到回 null（呼叫端退回網路）
  function readLocalBytes(key, offset, length) {
    if (length <= 0) {
      return Promise.resolve(null);
    }
    return pkgGetCached(key).then(function (rec) {
      if (!rec) {
        return null;
      }
      // 舊版單一 blob record（4.61 前下載的）
      if (rec.blob) {
        if (!blobHealthy(rec)) {
          return null;
        }
        return sliceBytes(rec.blob, offset, offset + length).then(function (ab) {
          return ab.byteLength === length ? ab : null;
        }).catch(function () {
          return null;
        });
      }
      // 新版分塊
      if (rec.chunks && rec.chunks.count > 0) {
        return readChunkedBytes(rec, offset, length);
      }
      return null;
    }).catch(function () {
      return null;
    });
  }

  // 分塊讀取：只抓涵蓋 [offset, offset+length) 的 1-2 塊，不整檔載入
  // 讀取時驗證每塊 blob.size > 0，失敗回 null 讓上層退回網路
  function readChunkedBytes(rec, offset, length) {
    var count = rec.chunks.count;
    var first = Math.floor(offset / CHUNK_SIZE);
    var last = Math.floor((offset + length - 1) / CHUNK_SIZE);
    if (last >= count) {
      return Promise.resolve(null); // 超出本地範圍：資料不完整
    }
    var out = new Uint8Array(length);
    var idx = first;
    function step() {
      if (idx > last) {
        return out.buffer;
      }
      return chunkGet(rec.key + ':' + idx).then(function (crec) {
        if (!crec || !crec.blob || typeof crec.blob.size !== 'number' || crec.blob.size <= 0) {
          return null; // 分塊遺失（iOS 大 blob 靜默消失的寫照）→ 退回網路
        }
        var chunkStart = idx * CHUNK_SIZE;
        var from = Math.max(offset, chunkStart) - chunkStart;
        var to = Math.min(offset + length, chunkStart + crec.blob.size) - chunkStart;
        if (to <= from) {
          return null;
        }
        return sliceBytes(crec.blob, from, to).then(function (ab) {
          out.set(new Uint8Array(ab), Math.max(offset, chunkStart) - offset);
          idx++;
          return step();
        });
      });
    }
    return step();
  }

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
    return readLocalBytes(key, offset, length).then(function (data) {
      if (data) {
        return { data: data, etag: undefined };
      }
      // 本地資料不存在/不完整/讀取失敗 → 網路 Range 退回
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

  function statusFromRecord(rec, blobOk) {
    return {
      downloaded: true,
      // blobOk：呼叫端可用 packageHealth() 的結果傳入；沒傳就做同步判斷
      blobOk: blobOk !== undefined
        ? blobOk
        : (rec.blob ? blobHealthy(rec) : !!(rec.chunks && rec.chunks.count > 0)),
      blobSize: rec.blob
        ? (typeof rec.blob.size === 'number' ? rec.blob.size : null)
        : (rec.chunks ? (rec.chunks.totalSize || null) : null),
      key: rec.key,
      url: rec.url || null,
      size: rec.size || null,
      etag: rec.etag || null,
      lastModified: rec.lastModified || null,
      updatedAt: rec.updateAt || rec.updatedAt || null,
      persisted: isPersisted()
    };
  }

  // 簡化版串流下載 + 邊下邊存分塊（每 8MB 寫一筆，背壓佇列 ≤ 3）。
  // 關鍵改進：
  // 1. 邊下邊寫，記憶體 ~24MB，不會有 iOS 316MB 大 blob 問題
  // 2. 進度回呼即時更新（每 200ms），不會卡在 100%
  // 3. 下載 100% 時分塊已寫完，收尾只剩「驗證分塊數 + 寫 meta」≈ 秒級
  // 4. 失敗時完整清理，不留殘骸
  // 5. 支援 ReadableStream 的瀏覽器走串流路徑，舊瀏覽器退回 blob 路徑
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

      // 清掉舊資料（孤兒分塊、舊格式 record）
      var p = chunkDeleteAll(key).then(function () {
        return pkgDelete(key);
      });

      if (resp.body && typeof resp.body.getReader === 'function') {
        // 串流分塊寫入路徑
        var reader = resp.body.getReader();
        var received = 0;
        var lastReport = 0;
        var chunkIdx = 0;
        var currentChunk = new Uint8Array(CHUNK_SIZE);
        var currentChunkPos = 0;
        var writeQueue = []; // 待寫入的 chunk 記錄佇列
        var writing = false;

        // 把累積的 currentChunk 封成 record 推入佇列
        function flushCurrentChunk() {
          if (currentChunkPos > 0) {
            var blob = new Blob([currentChunk.slice(0, currentChunkPos)], { type: 'application/octet-stream' });
            writeQueue.push({
              id: key + ':' + chunkIdx,
              key: key,
              idx: chunkIdx,
              blob: blob
            });
            chunkIdx++;
            currentChunkPos = 0;
          }
        }

        // 背壓寫入：串序處理佇列，佇列 ≥ 3 暫停讀取
        function processWriteQueue() {
          if (writing || writeQueue.length === 0) {
            return Promise.resolve();
          }
          writing = true;
          var rec = writeQueue.shift();
          return chunkPutBatch([rec]).then(function () {
            writing = false;
            return processWriteQueue();
          }).catch(function (err) {
            writing = false;
            throw err;
          });
        }

        function pump() {
          return reader.read().then(function (result) {
            if (result.done) {
              flushCurrentChunk(); // 最後一塊
              // 等寫入佇列清空
              return processWriteQueue().then(function () {
                // 驗證分塊數 + 寫 meta record
                return chunkCount(key).then(function (n) {
                  var expectedChunks = total ? Math.ceil(total / CHUNK_SIZE) : n;
                  // 最後一塊可能不滿，允許 ±1 差異
                  if (total && Math.abs(n - expectedChunks) > 1) {
                    throw new Error('封包分塊數不符: ' + n + '/' + expectedChunks);
                  }
                  var metaRec = {
                    key: key,
                    url: finalUrl,
                    etag: etag,
                    lastModified: lastModified,
                    size: total,
                    chunks: { count: n, chunkSize: CHUNK_SIZE, totalSize: total },
                    updatedAt: Date.now()
                  };
                  return pkgPut(metaRec).then(function () {
                    return metaRec;
                  });
                });
              });
            }
            var value = result.value;
            received += value.byteLength;
            // 把 value 複製到 currentChunk，滿了就 flush 進佇列
            var src = new Uint8Array(value);
            var srcPos = 0;
            while (srcPos < src.length) {
              var space = CHUNK_SIZE - currentChunkPos;
              var take = Math.min(space, src.length - srcPos);
              currentChunk.set(src.subarray(srcPos, srcPos + take), currentChunkPos);
              currentChunkPos += take;
              srcPos += take;
              if (currentChunkPos === CHUNK_SIZE) {
                flushCurrentChunk();
                // 觸發背壓寫入（不等待，但限制佇列長度）
                processWriteQueue();
                if (writeQueue.length >= 3) {
                  // 等一個寫完再繼續讀取
                  return processWriteQueue().then(pump);
                }
              }
            }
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
        return p.then(function () {
          return pump();
        }).then(function (rec) {
          if (onProgress) {
            try {
              onProgress(rec.size || total, total);
            } catch (e) { /* 同上 */ }
          }
          return rec;
        }).catch(function (err) {
          // 失敗時清乾淨（包含可能已寫的分塊）
          chunkDeleteAll(key).catch(function () { });
          pkgDelete(key).catch(function () { });
          throw err;
        });
      }
      // 舊瀏覽器退路：先抓完整 blob 再分塊
      return p.then(function () {
        return resp.blob().then(function (blob) {
          if (total && blob.size !== total) {
            throw new Error('離線封包下載不完整: ' + blob.size + '/' + total);
          }
          var count = Math.ceil(blob.size / CHUNK_SIZE);
          var batches = [];
          for (var i = 0; i < count; i++) {
            (function (idx) {
              batches.push({
                id: key + ':' + idx,
                key: key,
                idx: idx,
                blob: blob.slice(idx * CHUNK_SIZE, Math.min((idx + 1) * CHUNK_SIZE, blob.size))
              });
            })(i);
          }
          var q = Promise.resolve();
          for (var b = 0; b < batches.length; b += CHUNKS_PER_TX) {
            (function (batch) {
              q = q.then(function () {
                return chunkPutBatch(batch);
              });
            })(batches.slice(b, b + CHUNKS_PER_TX));
          }
          return q.then(function () {
            return chunkCount(key).then(function (n) {
              if (n !== count) {
                throw new Error('封包分塊數不符: ' + n + '/' + count);
              }
              var metaRec = {
                key: key,
                url: finalUrl,
                etag: etag,
                lastModified: lastModified,
                size: blob.size,
                chunks: { count: count, chunkSize: CHUNK_SIZE, totalSize: blob.size },
                updatedAt: Date.now()
              };
              return pkgPut(metaRec).then(function () {
                return metaRec;
              });
            });
          });
        });
      });
    });
  }

  // 分塊寫入 + 完成後驗證。回傳去掉 blob、加了 chunks 摘要的 meta record。
  // 驗證失敗就清掉本包資料並拋錯（讓下載 UI 顯示失敗），絕不「看起來成功」。
  function downloadResolved(info, key, onProgress) {
    if (packageDownloads[key]) {
      return packageDownloads[key];
    }
    var p = downloadFromUrl(info.url, key, info, onProgress).then(function (rec) {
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
  var _lastStyle = null;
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
      if (!rec) {
        // 無 meta record：清理可能存在的孤兒分塊
        return cleanupOrphanChunks(key).then(function () {
          return { downloaded: false, key: key };
        });
      }
      return packageHealth(rec).then(function (health) {
        return statusFromRecord(rec, health === 'ok');
      });
    }, function () {
      // record 讀取失敗（資料庫層損毀）：當「已下載但損毀」而不是 reject，
      // 讓 UI 顯示重新下載（而不是看起來像沒下載過）
      return cleanupOrphanChunks(key).then(function () {
        return statusFromRecord({ key: key }, false);
      });
    });
  }

  // 封包健康檢查（async）：'ok' | 'corrupt'
  // - 舊版單一 blob：size 健檢
  // - 分塊：count 對得上 chunks.count 即可（每塊在 getBytes 讀取時驗證）
  function packageHealth(rec) {
    if (!rec) {
      return Promise.resolve('missing');
    }
    if (rec.blob) {
      return Promise.resolve(blobHealthy(rec) ? 'ok' : 'corrupt');
    }
    if (rec.chunks && rec.chunks.count > 0) {
      return chunkCount(rec.key).then(function (n) {
        return n === rec.chunks.count ? 'ok' : 'corrupt';
      }).catch(function () {
        return 'corrupt';
      });
    }
    return Promise.resolve('corrupt');
  }

  // 比對本地封包與遠端最新版：state = fresh | stale | unknown | not-downloaded
  function checkForUpdate(archiveUrl) {
    var logical = stripPmtilesProtocol(archiveUrl);
    var key = archiveKeyOf(logical);
    return pkgGet(key).catch(function () {
      return null;
    }).then(function (local) {
      if (!local) {
        // 無 meta：清理孤兒分塊
        cleanupOrphanChunks(key).catch(function () { });
      }
      var localStatusPromise = local
        ? packageHealth(local).then(function (h) {
          return statusFromRecord(local, h === 'ok');
        })
        : Promise.resolve(null);
      return resolveMirrorInfo(logical).then(function (info) {
        return localStatusPromise.then(function (lst) {
          var state = lst && lst.blobOk === false ? 'stale' : comparePackage(local, info);
          return {
            state: state,
            downloaded: !!local,
            key: key,
            archiveUrl: logical,
            local: lst,
            remote: {
              url: info.url,
              etag: info.etag || null,
              lastModified: info.lastModified || null,
              size: info.size || null
            }
          };
        });
      }, function (err) {
        return localStatusPromise.then(function (lst) {
          return {
            state: local ? 'unknown' : 'not-downloaded',
            downloaded: !!local,
            key: key,
            archiveUrl: logical,
            local: lst,
            remote: null,
            error: String(err && err.message ? err.message : err)
          };
        });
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
    return chunkDeleteAll(key).then(function () {
      return pkgDelete(key);
    }).then(function () {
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
    clearPackage: clearPackage,
    cleanupOrphanChunks: cleanupOrphanChunks,
    getLastStyle: function () { return _lastStyle; },
    fetchStyle: fetchStyle,
    prepareStyle: prepareStyle
  };
})();