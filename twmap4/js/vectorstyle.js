// 魯地圖 向量版（PMTiles + ol-mapbox-style）
// 參考：https://rudymap.tw/developers#web-pmtiles
//
// 設計重點：
// 1. ol-mapbox-style 的所有資源（Style / TileJSON / Tiles / Sprite）都只經由
//    transformRequest(url, type) 一條路出去，所以這裡是唯一的網路出口，
//    也是未來「離線快取 / 整份檔案下載」的唯一接縫（Phase 2 只改這裡）。
// 2. 分流器 rudymap.tw/v1/… 會 302 到鏡像站，部分鏡像站沒有 CORS，
//    所以要用 Range 探測挑一個能用的站（見 resolveMirror）。
// 3. ol-mapbox-style 與 pmtiles 都是延遲載入，只有選到這個圖層才會下載。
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

  var olmsPromise = null;
  function loadOlms() {
    if (!olmsPromise) {
      // shim 必須在 olms.js 執行前完成（UMD 載入時就把 ol.* 綁進 factory 參數）
      shimOlGlobals();
      olmsPromise = loadScript(OLMS_URL).then(function () {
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
      pmtilesPromise = loadScript(PMTILES_URL).then(function () {
        if (!window.pmtiles || !window.pmtiles.PMTiles) {
          throw new Error('pmtiles 未註冊 window.pmtiles');
        }
        return window.pmtiles;
      });
    }
    return pmtilesPromise;
  }

  // ------------------------------------------------------------------
  // 簡單快取（Phase 2 換成 Cache Storage）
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
  // 鏡像站解析
  // ------------------------------------------------------------------

  // 用 Range 探測：成功代表「可用 + 支援 CORS + 支援 Range」。
  // CORS 失敗時 fetch 會直接 reject，所以只要看有沒有成功。
  function probeRange(url) {
    return fetch(url, {
      headers: { Range: 'bytes=0-0' },
      cache: 'no-store'
    }).then(
      function (resp) {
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
        var finalUrl = resp.url || url;
        return resp.arrayBuffer().then(function () {
          return finalUrl;
        });
      },
      function () {
        return null;
      }
    );
  }

  // 分流器連不上時的正規做法：讀 /v1/sites，挑 CORS:true 的站
  function fromSitesList(fileUrl) {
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
              return probeRange(src.URL);
            }
          }
        }
        return null;
      })
      .catch(function () {
        return null;
      });
  }

  function resolveFresh(fileUrl, storeKey) {
    var tries = 0;
    function attempt() {
      return probeRange(fileUrl).then(function (resolved) {
        if (resolved) {
          storeSet(storeKey, resolved);
          return resolved;
        }
        tries += 1;
        if (tries < MAX_MIRROR_TRIES) {
          return attempt();
        }
        return fromSitesList(fileUrl).then(function (siteUrl) {
          if (!siteUrl) {
            throw new Error('找不到可用的鏡像站: ' + fileUrl);
          }
          storeSet(storeKey, siteUrl);
          return siteUrl;
        });
      });
    }
    return attempt();
  }

  // 回傳一個「確定能用」的完整檔案 URL（含分流器本身的可能）
  function resolveMirror(fileUrl) {
    var cached = storeGet(fileUrl);
    if (!cached) {
      return resolveFresh(fileUrl, fileUrl);
    }
    return probeRange(cached).then(function (ok) {
      return ok || resolveFresh(fileUrl, fileUrl);
    });
  }

  // ------------------------------------------------------------------
  // 樣式（paper.json）
  // ------------------------------------------------------------------
  function stripPmtilesProtocol(url) {
    // new URL('pmtiles://https://host/x') 會變成 'pmtiles://https//host/x'，
    // 去掉協定後要把 'https//' 還原成 'https://'。
    return String(url)
      .replace(/^\s*pmtiles:\/\//i, '')
      .replace(/^http(s?)\/\//i, 'http$1://');
  }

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
    return fetch(styleUrl, { cache: 'no-cache' }).then(function (resp) {
      if (!resp.ok) {
        throw new Error('樣式讀取失敗: HTTP ' + resp.status + ' ' + styleUrl);
      }
      return resp.json();
    });
  }

  // sprite 探測失敗就換鏡像站，再不行就降級（地圖可畫，只是沒圖示/花紋）
  function checkSprite(style) {
    if (!style.sprite) {
      return Promise.resolve(style);
    }
    var sprite = style.sprite;
    var base = typeof sprite === 'string' ? sprite : sprite[0] && sprite[0].url;
    if (!base) {
      return Promise.resolve(style);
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
          console.warn('[vectorstyle] sprite 無法載入，降級為無圖示/花紋', err);
          delete style.sprite;
          return style;
        }
      );
    });
  }

  function prepareStyle(style, styleUrl) {
    var archiveUrl = archiveUrlOf(style, styleUrl);
    if (!archiveUrl) {
      return Promise.reject(new Error('樣式缺少 pmtiles source: ' + styleUrl));
    }
    return resolveMirror(archiveUrl).then(function (resolved) {
      style.sources.topo.url = 'pmtiles://' + resolved;
      return checkSprite(style);
    });
  }

  // ------------------------------------------------------------------
  // PMTiles（自建 Source：未來離線快取的插入點）
  // ------------------------------------------------------------------
  function CachingSource(url) {
    this.url = url;
  }

  CachingSource.prototype.getKey = function () {
    return this.url;
  };

  // pmtiles 會呼叫這裡取得檔案位元組；Phase 2 在此加入 Cache Storage。
  CachingSource.prototype.getBytes = function (offset, length, signal) {
    var url = this.url;
    return fetch(url, {
      headers: { Range: 'bytes=' + offset + '-' + (offset + length - 1) },
      signal: signal,
      cache: 'default'
    }).then(function (resp) {
      if (!resp.ok) {
        throw new Error('PMTiles 讀取失敗: HTTP ' + resp.status + ' ' + url);
      }
      return resp.arrayBuffer().then(function (data) {
        return { data: data, etag: resp.headers.get('ETag') || undefined };
      });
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
  // ol-mapbox-style 的唯一網路出口
  // ------------------------------------------------------------------
  function transformRequest(url, type) {
    if (/^\s*pmtiles:\/\//i.test(url)) {
      return handlePmtiles(url);
    }
    if (type === 'Style') {
      return fetch(url, { cache: 'no-cache' });
    }
    // Sprite（json）、SpriteImage（要回 Promise<Response>，回 Response 會被忽略）
    return fetch(url);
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
    resolveMirror: resolveMirror
  };
})();
