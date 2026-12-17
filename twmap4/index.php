<?php
session_start(['read_and_close' => true]);
require_once __DIR__ . "/config.inc.php";
require_once __DIR__ . "/lib/functions.inc.php";
$ver = @trim(file_get_contents(__DIR__ . '/VERSION'));
list($st, $info) = login_info();
$login_role = ($st === true) ? 1 : 0;
?>
<!DOCTYPE html>
<html lang="zh-Hant">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0, interactive-widget=resizes-content" />
  <title>地圖瀏覽器 v<?=$ver?></title>
  <link rel="manifest" href="manifest.json?v=<?php echo filemtime(__DIR__ . '/manifest.json'); ?>" />
  <meta name="theme-color" content="#0f172a" />
  <meta name="mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-capable" content="yes" />
  <meta name="apple-mobile-web-app-status-bar-style" content="default" />
  <meta name="apple-mobile-web-app-title" content="TWMap" />
  <link rel="apple-touch-icon" href="icons/twmap_apple_touch.png?v=<?php echo filemtime(__DIR__ . '/icons/twmap_apple_touch.png'); ?>" />
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/npm/ol@10.11.0/ol.css" />
  <link rel="stylesheet" href="css/twmap4.css?v=<?php echo filemtime(__DIR__ . '/css/twmap4.css'); ?>" />
</head>
<body>
  <div id="splash-screen">
    <img src="icons/twmap.png" alt="TWMap" />
    <div class="splash-spinner"></div>
  </div>
  <div id="app-shell">
    <div id="toolbar">
      <a id="about-btn" href="javascript:void(0);" title="關於" class="navbar-brand">
        <img src="icons/twmap_icon.png" alt="TWMap" class="navbar-icon" />
        <span class="navbar-text">地圖瀏覽器 v<?=$ver?></span>
      </a>

      <div id="search-box">
        <button id="search-icon-btn" type="button" title="搜尋"><img src="icon/search.svg" width="16" height="16" alt=""></button>
        <input id="tags" type="text" placeholder="搜尋山頭、地標或座標" list="search-datalist" autocomplete="off" />
        <datalist id="search-datalist"></datalist>
        <button id="goto" type="button">到</button>
      </div>

      <button id="track-toggle-btn" type="button" class="active" title="山友登山軌跡 (z10-19)">行跡</button>

      <div id="filter-menu-wrap">
        <button id="filter-menu-btn" type="button" title="篩選點位類型">點位</button>
        <div id="filter-menu" class="hidden">
          <button id="marker-label-toggle-btn" type="button" class="active" title="名稱標籤">標籤</button>
          <button id="marker-filter-all-btn" type="button" title="全選/全不選">全不選</button>
          <button type="button" class="marker-filter-toggle active" data-values="peak_1st">一等</button>
          <button type="button" class="marker-filter-toggle active" data-values="peak_2nd">二等</button>
          <button type="button" class="marker-filter-toggle active" data-values="peak_3rd">三等</button>
          <button type="button" class="marker-filter-toggle active" data-values="forest_point,forest_unknown">森林</button>
          <button type="button" class="marker-filter-toggle active" data-values="nameless_peak">山峰</button>
          <button type="button" class="marker-filter-toggle active" data-values="independent_peak">獨立峰</button>
          <button type="button" class="marker-filter-toggle active" data-values="mountain_hut">山屋</button>
          <button type="button" class="marker-filter-toggle active" data-values="station">駐在所</button>
          <button type="button" class="marker-filter-toggle active" data-values="police_box">警察</button>
          <button type="button" class="marker-filter-toggle active" data-values="tribal_station">蕃務</button>
          <button type="button" class="marker-filter-toggle active" data-values="water_source">水源</button>
          <button type="button" class="marker-filter-toggle active" data-values="hot_spring">溫泉</button>
          <button type="button" class="marker-filter-toggle active" data-values="point,shelter,giant_tree,rock,waterfall,stream,lake,ruins,valley,camp,dry_ravine,water_pool,old_village,steps,cliff,bridge,hut,terrain_point,workstation">其他</button>
        </div>
      </div>

      <button id="install-app-btn" type="button" class="hidden" title="加入主畫面">
        <img src="icon/install.svg" width="16" height="16" alt="" />
      </button>
      <div id="toolbar-right">
        <button id="area-select-toggle-btn" type="button" class="disable" title="出圖 (啟用後地圖點擊直接選範圍)">出圖</button>
        <label for="rainfall-select">雨量</label>
        <select id="rainfall-select" aria-label="氣象疊圖">
          <option value="none" selected>氣象圖</option>
          <option value="radar">雷達回波</option>
          <option value="radar_n">降雨雷達(北)</option>
          <option value="radar_c">降雨雷達(中)</option>
          <option value="radar_s">降雨雷達(南)</option>
          <option value="sat_vis">衛星圖(可見光)</option>
          <option value="sat_ir">衛星圖(紅外線)</option>
          <option value="sat_true">衛星圖(真實色)</option>
          <option value="now">累積雨量(今日)</option>
          <option value="o1d">累積雨量(昨日)</option>
          <option value="o2d">累積雨量(前日)</option>
          <option value="f12h">降水預報(12h)</option>
          <option value="f24h">降水預報(24h)</option>
          <option value="f36h">降水預報(36h)</option>
          <option value="f48h">降水預報(48h)</option>
        </select>

        <label for="coverage-select">訊號</label>
        <select id="coverage-select" aria-label="訊號涵蓋圖">
          <option value="none" selected>訊號</option>
          <option value="cht">中華電</option>
          <option value="twn">台哥大</option>
          <option value="fet">遠傳</option>
        </select>

        <label for="grid-select">格線</label>
        <select id="grid-select" aria-label="格線疊圖">
        <option value="TWD67" selected>TWD67</option>
        <option value="TWD67PH">67澎湖</option>
        <option value="TWD67_EXT">67 EXT</option>
        <option value="TWD97">TWD97</option>
        <option value="TWD97PH">97澎湖</option>
        <option value="TWD97_EXT">97 EXT</option>
        <option value="WGS84">經緯度</option>
        <option value="None">無格線</option>
      </select>
      </div>
      <button id="mobile-menu-btn" type="button" title="更多選項">&#8942;</button>
    </div>

    <div id="map-wrap">
      <div id="rudy-offline-progress" class="hidden" role="progressbar" aria-label="魯地圖向量版離線圖磚檔下載進度" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><div id="rudy-offline-progress-fill"></div></div>
      <div id="map" aria-label="地圖"></div>
      <div id="drop-container"><div id="drop-silhouette"></div></div>
      <div id="point-popup" class="hidden" aria-live="polite"></div>
      <div class="permalink-dialog hidden" id="permalink-dialog">
        <div class="permalink-dialog-backdrop" onclick="closePermalinkDialog()"></div>
        <div class="permalink-dialog-box">
          <div class="permalink-dialog-title">複製連結 <button class="permalink-dialog-close" onclick="closePermalinkDialog()">&times;</button></div>
          <input id="permalink-dialog-url" type="text" readonly />
          <div class="permalink-dialog-actions">
            <button onclick="permalinkDialogGo()">Go</button>
            <button onclick="permalinkDialogShorten()">Shorten</button>
            <button onclick="permalinkDialogCopy()">Copy</button>
          </div>
        </div>
      </div>
      <div class="permalink-dialog hidden" id="install-help-dialog">
        <div class="permalink-dialog-backdrop" id="install-help-backdrop" onclick="closeInstallHelp()"></div>
        <div class="permalink-dialog-box">
          <div class="permalink-dialog-title">加入地圖瀏覽器 <button class="permalink-dialog-close" id="install-help-close" onclick="closeInstallHelp()">&times;</button></div>
          <div class="install-help-text">
            <p>手機：請在瀏覽器點擊「分享」→「加入主畫面」。</p>
            <p>桌機：請點擊上方「加入主畫面」按鈕。</p>
          </div>
        </div>
      </div>
      <div id="buttons" aria-label="繪圖工具">
        <div id="draw-type" class="draw-type">
          <button type="button" class="draw-type-toggle" data-type="Polygon" title="畫多邊形"><img src="icon/draw-polygon.svg" width="16" height="16" alt=""></button>
          <button type="button" class="draw-type-toggle" data-type="Rectangle" title="畫矩形"><img src="icon/draw-rectangle.svg" width="16" height="16" alt=""></button>
          <button type="button" class="draw-type-toggle" data-type="Circle" title="畫圓形"><img src="icon/draw-circle.svg" width="16" height="16" alt=""></button>
          <button type="button" class="draw-type-toggle" data-type="LineString" title="畫線段"><img src="icon/draw-line.svg" width="16" height="16" alt=""></button>
        </div>
        <span class="buttons-sep"></span>
        <button id="shape-delete-btn" type="button" title="刪除所選形狀"><img src="icon/delete.svg" width="16" height="16" alt=""></button>
        <button id="shape-clear-btn" type="button" title="刪除全部形狀"><img src="icon/delete-all.svg" width="16" height="16" alt=""></button>
        <button id="shape-info-btn" type="button" title="顯示所選形狀資訊"><img src="icon/info.svg" width="16" height="16" alt=""></button>
      </div>
      <div id="params" aria-label="出圖範圍"></div>
      <div id="msg" aria-live="off" hidden></div>
      <div id="map-attribution" aria-label="圖資資訊"></div>
      <button id="fullscreen-btn" type="button" title="全螢幕" aria-label="全螢幕"><img src="icon/fullscreen-enter.svg" width="16" height="16" alt=""></button>
      <button id="geolocate-btn" type="button" title="定位到我" aria-label="定位到我"><img src="icon/geolocate.svg" width="16" height="16" alt=""></button>
      <div id="layer-controls">
        <label for="bottom-layer-1-select">第一層</label>
        <select id="bottom-layer-1-select" aria-label="第一層圖資">
        </select>
        <label for="bottom-layer-2-opacity">透明度</label>
        <input id="bottom-layer-2-opacity" type="range" min="0" max="1" step="0.05" value="0.7" aria-label="第二層透明度" />
        <label for="bottom-layer-2-select">第二層</label>
        <select id="bottom-layer-2-select" aria-label="第二層圖資">
        </select>
        <label for="road-layer-select">道路</label>
        <select id="road-layer-select" aria-label="道路圖層">
        </select>
        <button id="rudy-vector-offline-btn" type="button" aria-label="魯地圖向量版離線圖磚檔" title="魯地圖向量版離線圖磚檔（下載到本機，離線也能瀏覽）" data-state="unknown"><svg class="offline-btn-icon" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true"><path d="M12 3v10m0 0l-4-4m4 4l4-4M4 17v2a2 2 0 002 2h12a2 2 0 002-2v-2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg><span class="offline-btn-dot" aria-hidden="true"></span></button>
      </div>
      <div class="rudy-offline-sheet hidden" id="rudy-offline-sheet" role="dialog" aria-modal="true" aria-labelledby="rudy-offline-title">
        <div class="rudy-offline-backdrop" id="rudy-offline-backdrop"></div>
        <div class="rudy-offline-panel">
          <div class="rudy-offline-head">
            <h2 id="rudy-offline-title">魯地圖向量版離線圖磚檔</h2>
            <button type="button" id="rudy-offline-close" aria-label="關閉">✕</button>
          </div>
          <p id="rudy-offline-status">尚未下載</p>
          <p class="rudy-offline-note">把完整地圖資料下載到本機（約 330MB），之後無網路也能瀏覽向量版。</p>
          <div class="rudy-offline-progress-row hidden" id="rudy-offline-progress-row">
            <div class="rudy-offline-progress-track"><div id="rudy-offline-sheet-progress-fill"></div></div>
            <span id="rudy-offline-progress-text">0%</span>
          </div>
          <div class="rudy-offline-actions">
            <button type="button" id="rudy-offline-download-btn">下載離線圖磚檔</button>
            <button type="button" id="rudy-offline-delete-btn" class="hidden">刪除圖磚檔</button>
          </div>
        </div>
      </div>
    </div>

    <div id="meerkat-wrap" class="hidden" aria-label="TWMap 面板">
      <div class="meerkat-header">
        <span class="meerkat-title">TWMap</span>
        <button id="meerkat-close" type="button" title="關閉面板" aria-label="關閉面板"><img src="icon/delete.svg" width="14" height="14" alt=""></button>
      </div>
      <iframe id="meerkatiframe" title="TWMap 面板" src="about:blank"></iframe>
    </div>

    <div id="areaselect-modal-overlay" class="hidden"></div>
    <div id="inputtitleform" class="hidden">
      <br>請輸入地圖標題: <br><br><input id="inputtitle" type="text" size="20" />
      <br>
      <select id="datum">
        <option value="TWD67">TWD67 紅色框</option>
        <option value="TWD97" selected>TWD97 綠色框</option>
      </select>
      <br>
      <input type="button" id="inputtitlebtn" value="送出" />
      <input type="button" id="inputtitlebtn2" value="取消" />
    </div>
  </div>

  <script>
    var login_role = <?= $login_role ?>;
    window.appConfig = <?php echo json_encode($CONFIG, JSON_UNESCAPED_UNICODE); ?>;
    window.twmap4IconVersions = {
      peak_1st: <?php echo filemtime(__DIR__ . '/icons/peak_1st.png'); ?>,
      peak_2nd: <?php echo filemtime(__DIR__ . '/icons/peak_2nd.png'); ?>,
      peak_3rd: <?php echo filemtime(__DIR__ . '/icons/peak_3rd.png'); ?>,
      forest_point: <?php echo filemtime(__DIR__ . '/icons/forest_point.png'); ?>,
      forest_unknown: <?php echo filemtime(__DIR__ . '/icons/forest_unknown.png'); ?>,
      giant_tree: <?php echo filemtime(__DIR__ . '/icons/giant_tree.png'); ?>,
      independent_peak: <?php echo filemtime(__DIR__ . '/icons/independent_peak.png'); ?>,
      nameless_peak: <?php echo filemtime(__DIR__ . '/icons/nameless_peak.png'); ?>,
      mountain_hut: <?php echo filemtime(__DIR__ . '/icons/mountain_hut.png'); ?>,
      hut: <?php echo filemtime(__DIR__ . '/icons/hut.png'); ?>,
      shelter: <?php echo filemtime(__DIR__ . '/icons/shelter.png'); ?>,
      station: <?php echo filemtime(__DIR__ . '/icons/station.png'); ?>,
      police_box: <?php echo filemtime(__DIR__ . '/icons/police_box.png'); ?>,
      watch_station: <?php echo filemtime(__DIR__ . '/icons/watch_station.png'); ?>,
      tribal_station: <?php echo filemtime(__DIR__ . '/icons/tribal_station.png'); ?>,
      water_source: <?php echo filemtime(__DIR__ . '/icons/water_source.png'); ?>,
      hot_spring: <?php echo filemtime(__DIR__ . '/icons/hot_spring.png'); ?>,
      waterfall: <?php echo filemtime(__DIR__ . '/icons/waterfall.png'); ?>,
      stream: <?php echo filemtime(__DIR__ . '/icons/stream.png'); ?>,
      lake: <?php echo filemtime(__DIR__ . '/icons/lake.png'); ?>,
      rock: <?php echo filemtime(__DIR__ . '/icons/rock.png'); ?>,
      ruins: <?php echo filemtime(__DIR__ . '/icons/ruins.png'); ?>,
      terrain_point: <?php echo filemtime(__DIR__ . '/icons/terrain_point.png'); ?>,
      valley: <?php echo filemtime(__DIR__ . '/icons/valley.png'); ?>,
      camp: <?php echo filemtime(__DIR__ . '/icons/camp.png'); ?>,
      dry_ravine: <?php echo filemtime(__DIR__ . '/icons/dry_ravine.png'); ?>,
      water_pool: <?php echo filemtime(__DIR__ . '/icons/water_pool.png'); ?>,
      old_village: <?php echo filemtime(__DIR__ . '/icons/old_village.png'); ?>,
      steps: <?php echo filemtime(__DIR__ . '/icons/steps.png'); ?>,
      cliff: <?php echo filemtime(__DIR__ . '/icons/cliff.png'); ?>,
      bridge: <?php echo filemtime(__DIR__ . '/icons/bridge.png'); ?>,
      workstation: <?php echo filemtime(__DIR__ . '/icons/workstation.png'); ?>,
      point: <?php echo filemtime(__DIR__ . '/icons/point.png'); ?>
    };
  </script>

  <script src="https://cdn.jsdelivr.net/npm/ol@10.11.0/dist/ol.js"></script>
  <script src="https://cdnjs.cloudflare.com/ajax/libs/proj4js/2.15.0/proj4.js"></script>
  <script src="js/projections.js?v=<?php echo filemtime(__DIR__ . '/js/projections.js'); ?>"></script>
  <script src="js/mapApi.js?v=<?php echo filemtime(__DIR__ . '/js/mapApi.js'); ?>"></script>
  <script src="js/olAdapter.js?v=<?php echo filemtime(__DIR__ . '/js/olAdapter.js'); ?>"></script>
  <script src="js/layers.js?v=<?php echo filemtime(__DIR__ . '/js/layers.js'); ?>"></script>
  <script src="js/vectorstyle.js?v=<?php echo filemtime(__DIR__ . '/js/vectorstyle.js'); ?>"></script>
  <script src="js/overlays.js?v=<?php echo filemtime(__DIR__ . '/js/overlays.js'); ?>"></script>
  <script src="js/shapedraw4.js?v=<?php echo filemtime(__DIR__ . '/js/shapedraw4.js'); ?>"></script>
  <script src="js/areaselect.js?v=<?php echo filemtime(__DIR__ . '/js/areaselect.js'); ?>"></script>
  <script src="js/meerkat.js?v=<?php echo filemtime(__DIR__ . '/js/meerkat.js'); ?>"></script>
  <script src="js/app.js?v=<?php echo filemtime(__DIR__ . '/js/app.js'); ?>"></script>
  <script src="js/pwa.js?v=<?php echo filemtime(__DIR__ . '/js/pwa.js'); ?>"></script>
  <script src="js/mapinfo.js?v=<?php echo filemtime(__DIR__ . '/js/mapinfo.js'); ?>"></script>
  <script src="js/coverage.js?v=<?php echo filemtime(__DIR__ . '/js/coverage.js'); ?>"></script>
  <script src="js/gpxdrop.js?v=<?php echo filemtime(__DIR__ . '/js/gpxdrop.js'); ?>"></script>
  <script src="js/showmapgpx.js?v=<?php echo filemtime(__DIR__ . '/js/showmapgpx.js'); ?>"></script>
</body>
</html>
