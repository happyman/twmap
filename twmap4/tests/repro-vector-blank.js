// 魯地圖向量版「空白」重現腳本（本地用，不動線上版本）
//
//   node tests/repro-vector-blank.js <chromium|webkit> [mode]
//
// mode:
//   online         預設：有網路，選到 rudy_vector 後觀察是否空白
//   seed-empty     先植入「blob 為空」的離線封包 record，再選圖層
//   seed-truncated 植入「blob 只有前 64KB」的封包 record，再選圖層
//   seed-missing   植入「有 record 但沒有 blob」的封包 record，再選圖層
//   download       真的下載一次離線封包（約 316MB），完成後重新整理再選圖層
//
// 輸出：JSON 報告（stdout）+ 截圖（$OUT_DIR）
'use strict';

const fs = require('fs');
const path = require('path');
const { chromium, webkit } = require('playwright');

const BASE = process.env.BASE || 'http://127.0.0.1:8099/index.php';
const OUT_DIR = process.env.OUT_DIR || '/tmp/opencode/repro';
const PKG_KEY = 'MOI_OSM_Taiwan_TOPO_Rudy.pmtiles';
const PKG_URL = 'https://rudymap.tw/v1/' + PKG_KEY;
const STYLE_URL = 'https://rudymap.tw/v1/rudymap_pmtiles_style/paper.json';

const browserName = process.argv[2] || 'chromium';
const mode = process.argv[3] || 'online';
const blobSpec = mode === 'seed-truncated' ? 'truncated'
  : mode === 'seed-missing' ? 'missing'
  : mode === 'seed-empty' ? 'empty'
  : null;
const waitMs = Number(process.env.WAIT_MS || 20000);

fs.mkdirSync(OUT_DIR, { recursive: true });

function eng(name) {
  if (name === 'webkit') return webkit;
  if (name === 'chromium') return chromium;
  throw new Error('unknown browser: ' + name);
}

async function main() {
  const logs = [];
  const browser = await eng(browserName).launch();
  const ctx = await browser.newContext({
    viewport: { width: 1280, height: 900 },
    deviceScaleFactor: 1
  });
  const page = await ctx.newPage();

  // ---- WebKit（WPE headless）環境補丁（與真 iOS 的差異，逐一排除）----
  if (browserName === 'webkit') {
    // 1) navigator.onLine=false 會讓 vectorstyle.isOffline() 誤判成離線
    //    （真 iOS Safari 在線上是 true）
    await ctx.addInitScript(() => {
      Object.defineProperty(Object.getPrototypeOf(navigator), 'onLine', {
        get: () => true, configurable: true
      });
    });
    // 2) WebKit 在「被 SW 控制的頁面」發 Range 請求會拿到 200 全檔
    //    （未被控制時正常 206），鏡像探測會被 PROBE_MAX_BODY 判不可用、
    //    最後走 /v1/sites 撞本地 origin 的 CORS。封鎖 sw.js 繞過。
    //    （SW 不是空白 bug 的一環，Chromium 基準測試保留 SW。）
    await ctx.route('**/sw.js', (r) => r.abort());
    // 3) 此 WebKit 建置無法把 Blob 寫入 IndexedDB（tx.error=null），
    //    播種改為「不帶 blob 的 record」，讀出時由鉤子注入等價的壞 blob，
    //    讓 vectorstyle 看到的輸入與 Chromium 播種完全相同。
    //    注意：WebKit 的 IDBRequest.onsuccess 屬性不走 prototype accessor
    //    （覆寫後 handler 永不觸發、頁面會 hang/crash），所以改包
    //    IDBObjectStore.prototype.get，回傳合成 request，內部用原生
    //    addEventListener 讀真資料再交給 app 設的 onsuccess。
    if (blobSpec && blobSpec !== 'missing') {
      await ctx.addInitScript(({ spec, key }) => {
        const TRUNC = 65536;
        function fakeBlob() {
          if (spec === 'empty') {
            return { size: 0, slice: () => ({ arrayBuffer: async () => new ArrayBuffer(0) }) };
          }
          return {
            size: TRUNC,
            slice: (a, b) => {
              const start = Math.max(0, a || 0);
              const end = Math.min(b === undefined ? TRUNC : b, TRUNC);
              const len = Math.max(0, end - start);
              return {
                arrayBuffer: async () => {
                  const u = new Uint8Array(len);
                  u.fill(0x58);
                  return u.buffer;
                }
              };
            }
          };
        }
        try {
          const origGet = IDBObjectStore.prototype.get;
          IDBObjectStore.prototype.get = function (k) {
            const real = origGet.call(this, k);
            const req = { error: null, result: undefined };
            let fired = false;
            Object.defineProperty(req, 'onsuccess', {
              configurable: true,
              get() { return null; },
              set(fn) {
                real.addEventListener('success', () => {
                  if (fired) { return; }
                  fired = true;
                  let rec = real.result;
                  try {
                    if (rec && rec.key === key && !rec.blob) {
                      rec.blob = fakeBlob();
                    }
                  } catch (e) { /* 注入失敗維持原狀 */ }
                  req.result = rec;
                  if (fn) { fn.call(req, {}); }
                }, { once: true });
              }
            });
            Object.defineProperty(req, 'onerror', {
              configurable: true,
              get() { return null; },
              set(fn) {
                real.addEventListener('error', () => {
                  if (fired) { return; }
                  fired = true;
                  req.error = real.error;
                  if (fn) { fn.call(req, {}); }
                }, { once: true });
              }
            });
            return req;
          };
        } catch (e) { /* 改不了就維持原狀 */ }
      }, { spec: blobSpec, key: PKG_KEY });
    }
  }

  const t0 = Date.now();
  const stamp = (s) => `[${((Date.now() - t0) / 1000).toFixed(1)}s] ${s}`;
  page.on('console', (m) => logs.push(stamp(`[console.${m.type()}] ${m.text()}`)));
  page.on('pageerror', (e) => logs.push(stamp(`[pageerror] ${e.message}`)));
  page.on('requestfailed', (r) =>
    logs.push(stamp(`[requestfailed] ${r.url()} :: ${r.failure() && r.failure().errorText}`)));
  page.on('response', (r) => {
    if (r.status() >= 400) logs.push(stamp(`[http ${r.status()}] ${r.url()}`));
  });

  const report = { browser: browserName, mode, base: BASE, steps: [] };
  const step = (name, data) => {
    report.steps.push(Object.assign({ name, at: ((Date.now() - t0) / 1000).toFixed(1) }, data));
    console.log(stamp('STEP ' + name + (data ? ' ' + JSON.stringify(data) : '')));
  };

  await page.goto(BASE, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForFunction(() => {
    const s = document.getElementById('splash-screen');
    return !s || getComputedStyle(s).display === 'none' || s.classList.contains('hidden');
  }, { timeout: 60000 }).catch(() => step('splash-never-hidden'));
  await page.waitForFunction(() => {
    // map 是 script-scope const，初始化前存取會拋 TDZ ReferenceError
    try { return typeof map !== 'undefined' && !!map; } catch (e) { return false; }
  }, { timeout: 30000 });
  step('loaded');

  if (mode.startsWith('seed')) {
    const seed = await page.evaluate(async ({ key, url, spec, includeBlob }) => {
      try {
      const DB = 'twmap4-rudy-offline';
      const open = () => new Promise((res, rej) => {
        const r = indexedDB.open(DB, 1);
        r.onupgradeneeded = () => {
          const db = r.result;
          if (!db.objectStoreNames.contains('packages')) db.createObjectStore('packages', { keyPath: 'key' });
          if (!db.objectStoreNames.contains('assets')) db.createObjectStore('assets', { keyPath: 'key' });
        };
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      const db = await open();

      // 抓遠端新鮮度資訊：讓 record 被 comparePackage 判為 fresh，
      // 不會觸發背景更新自癒 —— 與真 iOS 情境一致（metadata 正確、blob 卻是壞的）
      const meta = { etag: null, lastModified: null, size: null };
      try {
        const resp = await fetch(url, { headers: { Range: 'bytes=0-0' }, cache: 'no-store' });
        meta.etag = resp.headers.get('ETag');
        meta.lastModified = resp.headers.get('Last-Modified');
        const cr = resp.headers.get('Content-Range');
        const m = cr && /\/(\d+)\s*$/.exec(cr);
        if (m) meta.size = Number(m[1]);
        if (resp.body && resp.body.cancel) { try { await resp.body.cancel(); } catch (e) {} }
      } catch (e) { /* 拿不到就退回假值 */ }
      const size = meta.size || 330 * 1024 * 1024;

      let blob = null;
      if (includeBlob) {
        if (spec === 'empty') blob = new Blob([], { type: 'application/octet-stream' });
        if (spec === 'truncated') {
          const head = new Uint8Array(64 * 1024);
          head[0] = 0x4d; head[1] = 0x50; // PMTiles magic 'MP'
          blob = new Blob([head], { type: 'application/octet-stream' });
        }
      }
      const rec = {
        key, url, size,
        etag: meta.etag || 'W/"seed"',
        lastModified: meta.lastModified || new Date().toUTCString(),
        updatedAt: Date.now(), blob
      };
      await new Promise((res, rej) => {
        const tx = db.transaction('packages', 'readwrite');
        tx.objectStore('packages').put(rec);
        tx.oncomplete = res;
        tx.onerror = () => rej(tx.error);
        tx.onabort = () => rej(tx.error);
      });
      db.close();
      return { key, blobSize: blob ? blob.size : null, storedSize: size, etag: rec.etag };
      } catch (e) {
        return { error: String(e && e.message || e), stack: String(e && e.stack || '').slice(0, 300) };
      }
    }, { key: PKG_KEY, url: PKG_URL, spec: blobSpec, includeBlob: browserName !== 'webkit' });
    step('seeded-' + blobSpec, seed);
  }

  // OFFLINE=1：播種後切離線（模擬真 iOS 離線情境；WebKit 需先拿掉 onLine 補丁，
  // 並還原 navigator.onLine 為 false，讓 isOffline() 走離線路徑）
  if (process.env.OFFLINE === '1') {
    await ctx.setOffline(true);
    await page.evaluate(() => {
      try {
        Object.defineProperty(Object.getPrototypeOf(navigator), 'onLine', {
          get: () => false, configurable: true
        });
      } catch (e) { /* 沒補丁過就算了 */ }
    });
    step('went-offline', { onLine: await page.evaluate(() => navigator.onLine) });
  }

  if (mode === 'download') {
    await page.click('#rudy-vector-offline-btn');
    await page.waitForTimeout(500);
    const before = await page.textContent('#rudy-offline-status');
    step('panel-open', { status: before && before.trim() });
    await page.click('#rudy-offline-download-btn');
    // 等到狀態變成下載完成/失敗（最長 15 分鐘）
    try {
      await page.waitForFunction(() => {
        const el = document.getElementById('rudy-offline-status');
        const t = el ? el.textContent : '';
        return /下載完成|下載失敗|儲存扣打|已是最新/.test(t);
      }, { timeout: 15 * 60 * 1000, polling: 2000 });
    } catch (e) {
      step('download-timeout');
    }
    report.downloadStatus = (await page.textContent('#rudy-offline-status') || '').trim();
    step('download-done', { status: report.downloadStatus });
    await page.reload({ waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => {
    // map 是 script-scope const，初始化前存取會拋 TDZ ReferenceError
    try { return typeof map !== 'undefined' && !!map; } catch (e) { return false; }
  }, { timeout: 30000 });
    step('reloaded');
  }

  // 選到魯地圖向量版
  await page.evaluate(() => {
    const sel = document.getElementById('bottom-layer-1-select');
    sel.value = 'rudy_vector';
    sel.dispatchEvent(new Event('change'));
  });
  step('selected-rudy_vector');

  await page.waitForTimeout(waitMs);

  // ---- 直接探測各階段 ----
  const probe = await page.evaluate(async ({ styleUrl, pkgUrl }) => {
    const out = { stages: {} };

    // 1. 樣式 JSON
    try {
      const r = await fetch(styleUrl, { cache: 'no-cache' });
      out.stages.styleFetch = { ok: r.ok, status: r.status, len: (await r.text()).length };
    } catch (e) { out.stages.styleFetch = { error: String(e) }; }

    // 2. olms / pmtiles CDN
    out.stages.libs = {
      ol: typeof window.ol,
      olms: typeof window.olms,
      pmtiles: typeof (window.pmtiles && window.pmtiles.PMTiles),
      vectorStyleApi: typeof window.vectorStyleApi
    };

    // 3. 鏡像解析（分流器 Range 探測）
    try {
      const url = await window.vectorStyleApi.resolveMirror(pkgUrl);
      out.stages.resolveMirror = { ok: true, url };
    } catch (e) { out.stages.resolveMirror = { error: String(e && e.message || e) }; }

    // 4. 離線封包狀態
    try {
      out.stages.packageStatus = await window.vectorStyleApi.getPackageStatus(pkgUrl);
    } catch (e) { out.stages.packageStatus = { error: String(e) }; }

    // 5. TileJSON（會讀本地封包 header + metadata）
    try {
      const resp = await window.vectorStyleApi.transformRequest('pmtiles://' + pkgUrl, 'TileJSON');
      const text = resp && typeof resp.text === 'function' ? await resp.text() : String(resp);
      out.stages.tileJson = { ok: !!(resp && resp.ok), sample: text.slice(0, 300) };
    } catch (e) { out.stages.tileJson = { error: String(e && e.message || e) }; }

    // 6. 一塊實際圖磚
    try {
      const resp = await window.vectorStyleApi.transformRequest(
        'pmtiles://' + pkgUrl + '/14/13734/6478.mvt', 'Tiles');
      const buf = resp && typeof resp.arrayBuffer === 'function' ? await resp.arrayBuffer() : null;
      out.stages.tile = { ok: !!(resp && resp.ok), bytes: buf ? buf.byteLength : null };
    } catch (e) { out.stages.tile = { error: String(e && e.message || e) }; }

    // 7. 圖層狀態
    out.layers = map.getLayers().getArray().map((l) => {
      const id = l.get && l.get('id');
      if (!id) return null;
      let src = null;
      try { src = l.getSource(); } catch (e) { src = 'ERR:' + e.message; }
      return {
        id,
        ctor: l.constructor && l.constructor.name,
        visible: l.getVisible(),
        opacity: l.getOpacity(),
        zIndex: l.getZIndex(),
        source: src === null || src === undefined ? null : (src.constructor && src.constructor.name)
      };
    }).filter(Boolean);

    // 8. canvas 像素統計（判斷是不是只有一片底色）
    out.canvases = Array.from(document.querySelectorAll('#map canvas')).map((c) => {
      try {
        const ctx = c.getContext('2d');
        if (!ctx) return { w: c.width, h: c.height, note: 'no-2d-context' };
        const d = ctx.getImageData(0, 0, c.width, c.height).data;
        const colors = new Set();
        let sampled = 0;
        const stride = 4 * 997;
        for (let i = 0; i < d.length; i += stride) {
          colors.add((d[i] << 16) | (d[i + 1] << 8) | d[i + 2]);
          sampled++;
        }
        return { w: c.width, h: c.height, sampled, uniqueColors: colors.size };
      } catch (e) { return { err: String(e) }; }
    });

    return out;
  }, { styleUrl: STYLE_URL, pkgUrl: PKG_URL });

  report.probe = probe;
  step('probe-done');

  // 手動再套一次樣式，把 olAdapter 的錯誤抓出來（若前面已失敗）
  const manual = await page.evaluate(async ({ styleUrl }) => {
    const layer = map.getLayers().getArray().find((l) => l.get && l.get('id') === 'bottom-1');
    if (!layer) return { error: 'no bottom-1 layer' };
    try {
      await window.vectorStyleApi.applyTo(layer, styleUrl);
      return { applied: true, source: !!layer.getSource() };
    } catch (e) {
      return { applied: false, error: String(e && e.message || e) };
    }
  }, { styleUrl: STYLE_URL });
  report.manualApply = manual;
  await page.waitForTimeout(5000);

  const after = await page.evaluate(() => {
    const layer = map.getLayers().getArray().find((l) => l.get && l.get('id') === 'bottom-1');
    return { hasSource: !!(layer && layer.getSource()), source: layer && layer.getSource() ? layer.getSource().constructor.name : null };
  });
  report.afterManualApply = after;
  step('manual-apply', manual);
  step('after-manual-apply', after);

  const shot = path.join(OUT_DIR, `${browserName}-${mode}.png`);
  await page.screenshot({ path: shot, fullPage: false });
  report.screenshot = shot;

  // 另拍一張「只留向量底圖」的截圖：其他 bottom-N 關掉後，
  // 若向量層沒 source，畫面就是 iOS 回報的紙色空白
  const shotVectorOnly = path.join(OUT_DIR, `${browserName}-${mode}-vectoronly.png`);
  const hidden = await page.evaluate(() => {
    const hiddenIds = [];
    map.getLayers().getArray().forEach((l) => {
      const id = l.get && l.get('id');
      if (id && /^bottom-\d+$/.test(id) && id !== 'bottom-1' && l.getVisible()) {
        l.setVisible(false);
        hiddenIds.push(id);
      }
    });
    return hiddenIds;
  }).catch((e) => ['err:' + e.message]);
  await page.waitForTimeout(1000);
  await page.screenshot({ path: shotVectorOnly, fullPage: false });
  report.screenshotVectorOnly = shotVectorOnly;
  report.hiddenLayersForCleanShot = hidden;
  report.logs = logs;
  fs.writeFileSync(path.join(OUT_DIR, `${browserName}-${mode}.json`), JSON.stringify(report, null, 2));

  console.log('\n===== REPORT =====');
  console.log(JSON.stringify({
    browser: browserName, mode,
    probe: report.probe,
    manualApply: report.manualApply,
    afterManualApply: report.afterManualApply,
    downloadStatus: report.downloadStatus,
    screenshot: shot,
    screenshotVectorOnly: shotVectorOnly,
    logCount: logs.length
  }, null, 2));
  console.log('\n===== LOGS (tail) =====');
  console.log(logs.slice(-60).join('\n'));

  await browser.close();
}

main().catch((e) => {
  console.error('FATAL', e);
  process.exit(1);
});
