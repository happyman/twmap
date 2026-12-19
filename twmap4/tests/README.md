# twmap4 本地重現測試

用來重現「iOS 選到魯地圖向量版但地圖空白／下載正常但離線無法使用」的本地測試（不動線上版本）。

## 結論（Phase 1：根因重現）

**根因 A（空白地圖）**：IndexedDB 裡的離線封包 record `blob` 為 0 bytes（metadata 的
`etag`/`size` 卻是正確的）時，

1. `vectorstyle.js` 的 `CachingSource.getBytes()` 只判 `if (blob)`，
   0-byte blob 一樣「本地優先」→ `blob.slice().arrayBuffer()` 回 0 bytes
2. PMTiles `getHeader()` 對 0 bytes 的 buffer 建 `DataView` →
   **`Offset is outside the bounds of the DataView`**（WebKit 版：`Out of bounds access`）
3. ol-mapbox-style 建 source 失敗 → `applyStyle` reject → 只 `console.error`
4. 圖層 `getSource() === null` → 畫面只剩 `applyBackground` 的紙色 → **空白**
5. **有網路也不會退回 Range 讀取**（因為 `if (blob)` 永遠為真），且 metadata
   是 fresh → 不會觸發背景更新自癒 → **永久空白**

**根因 B（下載正常但離線無法使用）**：兩個「離線啟動」需要的資源從來沒被保存：

1. **olms.js / pmtiles.js（CDN 函式庫）**：跨網域，service worker 不攔截（sw.js 只處理
   same-origin），`loadScript()` 直接 `<script src>` → 離線時 `載入失敗` →
   向量版永遠無法離線啟動（即使封包已下載）
2. **service worker 的殼層快取**：sw.js 用浮動 promise 寫 `cache.put`（沒有
   `event.waitUntil`）→ WebKit/Safari 在 respondWith 結束後立即回收 SW，
   導航頁面 `index.php` 永遠不會進快取 → 離線重新載入只看到 "TWMap offline" 503
   （子資源 js/css 因頁面持續發請求而偶爾成功，導航頁則永遠失敗）
3. sprite（圖示）與 glyph（文字標籤）只在「線上看過」時才會經 `cachedFetch` 入庫；
   只下載沒看過就離線 → 圖示/標籤全缺

**根因 C（iPad iOS 17「下載完又像沒下載一樣」）**：WebKit/iOS 對**單筆超大 Blob 的
IndexedDB 寫入會靜默失敗/消失** — 4.61 把 316MB blob 整顆塞在一筆 record：
交易顯示成功、資料卻不見（或變 0 bytes），下次查狀態就像沒下載過。
對策 = **分塊儲存**（`chunks` store，8MB × 40 筆，DB v2）+ 寫入後回讀驗證
（分塊數 + 首塊大小），驗證失敗就清乾淨並讓下載 UI 顯示失敗；meta record
不再內嵌 blob（永遠輕量可讀）。分塊讀取只抓涵蓋請求範圍的 1-2 塊。

## 修正內容（Phase 2，皆已驗證）

| 檔案 | 修正 |
|------|------|
| `js/vectorstyle.js` | `getLocalBlob`/`getBytes`：blob 健檢（size>0 且 = rec.size），不健康就退回網路 Range 讀取；`short read` 也退回網路 |
| `js/vectorstyle.js` | `loadScriptCached`：CDN 函式庫先抓文字存 IDB assets 再行內執行，離線從 IDB 還原；下載封包時 `prefetchStyleAssets` 順便抓 libs + sprite(4 檔) + glyph(3 fontstack × 256 range) |
| `js/vectorstyle.js` | **分塊儲存**（根因 C）：`chunks` store（DB v2）8MB 分塊、逐批寫入、回讀驗證；`readLocalBytes` 只抓所需分塊；舊版單一 blob record 保留讀取相容；分塊缺損 → 狀態 corrupt + 讀取退網路 + 背景自癒 |
| `js/vectorstyle.js` | `statusFromRecord` 加 `blobOk`/`blobSize`；`comparePackage` 對不健康 blob 一律回 `stale` → 線上時自動背景重下自癒 |
| `js/vectorstyle.js` | `idbOp` 加 8s 逾時（Promise.race），IDB 卡死不再掛住 UI；`localBlobCache` 不快取被拒絕的 promise |
| `js/olAdapter.js` | `applyTo` 結束後驗收 `getSource()`，仍為 null 就發 `vectorstyle:apply-failed` 事件 |
| `js/app.js` | 聽 `vectorstyle:apply-failed` → 顯示提示並把 bottom-1 切回點陣 `rudy`；`refreshRudyOfflineBtn` 對 `blobOk===false` 顯示「封包資料異常 · 請重新下載」+ 紅閃圓點 |
| `css/twmap4.css` | `corrupt` 狀態紅閃圓點 |
| `sw.js` | `cache.put` 全部包進 `event.waitUntil`（修正 WebKit/Safari 導航頁快取永遠失敗）；`CACHE_NAME` v8 → v9 |
| `VERSION` | 4.61 → 4.62 |

### 驗證矩陣（Phase 3）

| 情境 | Chromium | WebKit |
|------|----------|--------|
| online（無封包，正常渲染） | ✅ | ✅ |
| seed-empty（fresh metadata + 0-byte blob，線上） | ✅ 網路退回渲染 + 背景自癒（330MB/14s），自癒後離線重套用 ✅ | ✅ |
| seed-truncated（64KB 截斷 blob） | ✅ 退回網路 | ✅ |
| seed-missing（record 無 blob，對照組） | ✅ | ✅ |
| offline + 0-byte blob（真 iOS 最壞情況） | ✅ 顯示「封包資料異常」+ 自動切回點陣 rudy（不再空白） | —（IDB-Blob 限制）|
| 下載 → 離線 → **重新載入** → 選向量版（分塊版） | ✅ 完整渲染（`getBytes` 走本地分塊 `PM` magic；Sprite/SpriteImage/Source/Tiles 快取零失誤；像素統計與單檔版完全一致） | —（IDB-Blob 限制）|
| **分塊消失模擬**（刪 1 塊） | ✅ 狀態 `blobOk:false` → 面板「封包資料異常」紅閃點 → 缺塊範圍退網路 → 選向量版觸發背景自癒（9s 補回 40 塊） | — |
| 舊版 4.61 單一 blob record | ✅ 讀取/狀態/壞記錄退網路全部相容（升級無痛） | ✅（seed-* 即此格式）|
| 離線殼層 reload（SW waitUntil 修正） | ✅ index.php 進快取、離線開頁 ✅ | ✅ 同 |

> WebKit（WPE headless）本建置無法把 Blob 寫入 IndexedDB（`tx.error=null`），
> 「下載 → 離線」全流程只能在 Chromium 驗證；真 iOS Safari 的 Blob 存取正常。

## 環境

```bash
# 1) 本地站（8080 被 nginx 佔用，改用 8099）
cd /home/happyman/projects/dev && php -S 127.0.0.1:8099 -t twmap4 &

# 2) playwright 套件（本地副本）
mkdir -p /tmp/opencode/pw && cd /tmp/opencode/pw && npm init -y && npm i playwright@1.66.1

# 3) WebKit 系統 lib（本機無 root）：apt-get download + dpkg -x 解到 local prefix
#    遞迴安裝式依賴解析迴圈見 git history。
```

### WebKit 在這台機器上的四個環境坑（都已處理）

| 坑 | 症狀 | 處理 |
|----|------|------|
| 缺 `libgallium-*.so` / `libz3.so.4` | ICD dlopen 失敗 → `Could not create EGL display` | 補抓 `mesa-libgallium`、`libz3-4` 解到 prefix |
| glvnd 讀 `__EGL_VENDOR_LIBRARY_DIRS`（雙底線） | `eglGetDisplay` 回 `EGL_BAD_PARAMETER` | `webkit-env.sh` 兩個名字都 export |
| 系統沒裝 `libglib-networking` | WebKit 全部 https 請求 `TLS support is not available` | 解出 `libgiognutls.so` 與系統 dconf 模組合併成 `GIO_MODULE_DIR` |
| `missingDLOPENLibraries()` 用 `ldconfig -p` | 無 root 時誤報缺 lib | patch `/tmp/opencode/pw/node_modules/playwright-core/lib/coreBundle.js`（僅本機）；`MiniBrowser` wrapper 的 `LD_LIBRARY_PATH` 改成接續式（僅本機） |

### WebKit（WPE headless）與真 iOS 的差異 → 測試內補丁

| 差異 | 影響 | 測試補丁 |
|------|------|----------|
| `navigator.onLine === false` | `isOffline()` 誤判 → `fetchStyle` 直接拒絕 | `addInitScript` 補成 `true` |
| **被 SW 控制的頁面發 Range 請求拿到 200 全檔**（未控制時 206） | 鏡像探測被 `PROBE_MAX_BODY` 判不可用 → 走 `/v1/sites` → 本地 origin 撞 CORS | repro 腳本封鎖 `sw.js`（SW 攔截與空白 bug 無關） |
| **無法把 Blob 寫入 IndexedDB**（`tx.error=null`，純物件/ArrayBuffer 可以） | 播種失敗 | 播種「不帶 blob」的 record，`IDBObjectStore.prototype.get` 包成合成 request（原生 `addEventListener` 讀真資料）讀出時注入等價壞 blob |

> Range-loss 順帶一提：真機上若被 SW 控制，`getBytes` 的網路 Range 退回可能下載
> 整份 316MB。此問題獨立於本次 bug，暫記錄不修。

## 用法

```bash
source tests/webkit-env.sh     # WebKit 需要；chromium 可略過
node tests/repro-vector-blank.js <chromium|webkit> [mode]     # OFFLINE=1 可加離線段
```

| mode | 說明 |
|------|------|
| `online` | 預設。有網路，選到 `rudy_vector` 後觀察 |
| `seed-empty` | 植入「metadata 正確（fresh etag/size）但 blob 為 0 bytes」的 record |
| `seed-truncated` | 植入只有前 64KB 的封包 record |
| `seed-missing` | 有 record 但沒有 blob（應正常走網路） |
| `download` | 真的下載一次封包（約 316MB），完成後重新整理再選圖層 |

輸出：stdout 報告 + `$OUT_DIR`（預設 `/tmp/opencode/repro`）的 `*.json` 與 `*.png`
（含 `*-vectoronly.png`：關掉其他 bottom 圖層後的向量層純畫面）。

另有：
- `tests/probe-blob.js`：聚焦探測 app 角度的 record/blob 狀態與連續 TileJSON 讀取
- `tests/sw-debug.js` + `tests/navtest.html`：最小 SW 導航快取實驗（驗證 WebKit
  「浮動 cache.put 不執行 → 導航頁永不快取」的對照組；正式修正見 sw.js 的
  `event.waitUntil`）
