// 針對「本地封包讀取」的聚焦探測：確認 app 看得到的 blob 狀態、
// 以及 TileJSON 讀取第一次失敗、第二次卻成功的原因。
//   node tests/probe-blob.js <chromium|webkit> <seed-empty|none>
'use strict';
const { chromium, webkit } = require('playwright');

const BASE = process.env.BASE || 'http://127.0.0.1:8099/index.php';
const PKG_KEY = 'MOI_OSM_Taiwan_TOPO_Rudy.pmtiles';
const PKG_URL = 'https://rudymap.tw/v1/' + PKG_KEY;
const mode = process.argv[3] || 'seed-empty';
const engine = process.argv[2] === 'webkit' ? webkit : chromium;

(async () => {
  const logs = [];
  const browser = await engine.launch();
  const page = await (await browser.newContext({ viewport: { width: 1280, height: 900 } })).newPage();
  page.on('console', (m) => logs.push(`[${m.type()}] ${m.text()}`));
  page.on('pageerror', (e) => logs.push(`[pageerror] ${e.message}`));

  await page.goto(BASE, { waitUntil: 'domcontentloaded' });
  await page.waitForFunction(() => {
    try { return typeof map !== 'undefined' && !!map; } catch (e) { return false; }
  });

  if (mode === 'seed-empty') {
    await page.evaluate(async ({ key, url }) => {
      const db = await new Promise((res, rej) => {
        const r = indexedDB.open('twmap4-rudy-offline', 1);
        r.onupgradeneeded = () => {
          const d = r.result;
          if (!d.objectStoreNames.contains('packages')) d.createObjectStore('packages', { keyPath: 'key' });
          if (!d.objectStoreNames.contains('assets')) d.createObjectStore('assets', { keyPath: 'key' });
        };
        r.onsuccess = () => res(r.result);
        r.onerror = () => rej(r.error);
      });
      const rec = {
        key, url, size: 330 * 1024 * 1024, etag: 'W/"seed"',
        lastModified: new Date().toUTCString(), updatedAt: Date.now(),
        blob: new Blob([], { type: 'application/octet-stream' })
      };
      await new Promise((res, rej) => {
        const tx = db.transaction('packages', 'readwrite');
        tx.objectStore('packages').put(rec);
        tx.oncomplete = res; tx.onerror = () => rej(tx.error); tx.onabort = () => rej(tx.error);
      });
      db.close();
    }, { key: PKG_KEY, url: PKG_URL });
    console.log('seeded empty blob');
  }

  // 先真的套一次樣式（會載入 olms/pmtiles 並觸發 TileJSON 讀取）
  await page.evaluate(() => {
    const sel = document.getElementById('bottom-layer-1-select');
    sel.value = 'rudy_vector';
    sel.dispatchEvent(new Event('change'));
  });
  await page.waitForTimeout(8000);
  const r_afterFirst = await page.evaluate(() => {
    const l = map.getLayers().getArray().find((x) => x.get && x.get('id') === 'bottom-1');
    return { hasSource: !!(l && l.getSource()) };
  });
  console.log('after first apply:', JSON.stringify(r_afterFirst));

  const out = await page.evaluate(async ({ pkgUrl }) => {
    const r = { };
    r.libs = {
      olms: typeof window.olms,
      pmtiles: typeof (window.pmtiles && window.pmtiles.PMTiles)
    };
    // 1. app 角度的 record
    r.record = await new Promise((res) => {
      const rq = indexedDB.open('twmap4-rudy-offline', 1);
      rq.onsuccess = () => {
        const db = rq.result;
        try {
          const tx = db.transaction('packages', 'readonly');
          const g = tx.objectStore('packages').get('MOI_OSM_Taiwan_TOPO_Rudy.pmtiles');
          g.onsuccess = () => {
            const v = g.result;
            res(v ? { found: true, size: v.size, blobSize: v.blob ? v.blob.size : null, blobType: typeof v.blob } : { found: false });
            db.close();
          };
          g.onerror = () => { res({ found: false, err: String(g.error) }); db.close(); };
        } catch (e) { res({ found: false, err: String(e) }); }
      };
      rq.onerror = () => res({ found: false, err: 'open failed' });
    });

    // 2. 直接模擬 CachingSource 的本地讀取
    r.localRead = await new Promise((res) => {
      const rq = indexedDB.open('twmap4-rudy-offline', 1);
      rq.onsuccess = () => {
        const db = rq.result;
        const tx = db.transaction('packages', 'readonly');
        const g = tx.objectStore('packages').get('MOI_OSM_Taiwan_TOPO_Rudy.pmtiles');
        g.onsuccess = async () => {
          const v = g.result;
          if (!v || !v.blob) { res({ blob: null }); db.close(); return; }
          try {
            const buf = await v.blob.slice(0, 16384).arrayBuffer();
            res({ blobSize: v.blob.size, sliceBytes: buf.byteLength });
          } catch (e) { res({ blobSize: v.blob.size, sliceError: String(e) }); }
          db.close();
        };
        g.onerror = () => { res({ err: String(g.error) }); db.close(); };
      };
    });

    // 3. 連續三次 TileJSON 讀取
    r.tileJson = [];
    for (let i = 0; i < 3; i++) {
      try {
        const resp = await window.vectorStyleApi.transformRequest('pmtiles://' + pkgUrl, 'TileJSON');
        const text = await resp.text();
        r.tileJson.push({ try: i + 1, ok: resp.ok, len: text.length, head: text.slice(0, 60) });
      } catch (e) {
        r.tileJson.push({ try: i + 1, error: String(e && e.message || e) });
      }
      await new Promise((s) => setTimeout(s, 1500));
    }
    return r;
  }, { pkgUrl: PKG_URL });

  console.log(JSON.stringify(out, null, 2));
  console.log('--- logs ---');
  console.log(logs.join('\n'));
  await browser.close();
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
