function initialViewFromURL() {
  const params = new URLSearchParams(window.location.search);
  const goto = params.get('goto') || '';
  const view = {
    center: window.appConfig.default_center,
    zoom: window.appConfig.default_zoom,
    goto: goto,
    m1: params.get('m1'),
    m2: params.get('m2'),
    opacity: params.get('opacity'),
    m3: params.get('m3'),
    track: params.get('track'),
    label: params.get('label'),
    rain: params.get('rain'),
    mcover: params.get('mcover'),
    grid: params.get('grid'),
    poifilter: params.get('poifilter')
  };
  if (goto) {
    const parts = goto.split(',');
    if (parts.length === 2) {
      const lat = parseFloat(parts[0]);
      const lon = parseFloat(parts[1]);
      if (isFinite(lat) && isFinite(lon) && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) {
        view.center = [lon, lat];
      }
    }
  }
  const zoom = params.get('zoom');
  if (zoom) {
    const z = parseFloat(zoom);
    if (isFinite(z) && z >= 1 && z <= 21) {
      view.zoom = z;
    }
  }
  return view;
}

// Picker mode: when opened as ?mode=picker&return=<url>, the 出圖 產生 submit
// redirects the callmake params to the `return` URL instead of the generator.
window.__pickerMode = new URLSearchParams(window.location.search).get('mode') || '';
window.__pickerReturn = new URLSearchParams(window.location.search).get('return') || '';

const mapApi = createMapApi(olMapApiAdapter);
const initialView = initialViewFromURL();
const map = mapApi.init({
  target: 'map',
  center: initialView.center,
  zoom: initialView.zoom
});

const markerLayerId = 'markers';
const selectionLayerId = 'selection';
const roadLayerId = 'road';
const losLayerId = 'line_of_sight';
const losLayer = mapApi.addVectorLayer({ id: losLayerId, zIndex: 35 });
const pointPopup = document.getElementById('point-popup');
const pointPopupOverlay = new ol.Overlay({
  element: pointPopup,
  positioning: 'bottom-center',
  // 底部留 40px 給 center pin：圖釘（#center-pin，實測高 36px）尖端錨定在點位上，
  // popup 底部必須至少高於點位 36px，整顆圖釘才不會被 info window 蓋住
  offset: [0, -40],
  stopEvent: true
});
map.addOverlay(pointPopupOverlay);

// Delegated handler: links to /gen/ open in _top when not logged in (OAuth iframe restriction);
// 點按 popup 內的非互動區（文字/空白）則把 popup 移到畫面中央，方便點到右上角的關閉 ×
if (pointPopup) {
  var popupTapStart = null;
  var suppressNextCenterClick = false;

  function isPopupInteractive(target) {
    return !!(target && target.closest &&
      target.closest('a, button, input, select, textarea, label'));
  }

  pointPopup.addEventListener('click', function (e) {
    var a = e.target.closest('a');
    if (a) {
      var href = a.getAttribute('href') || '';
      if (href.indexOf('/gen/') !== -1 && (typeof login_role === 'undefined' || login_role != 1)) {
        e.preventDefault();
        e.stopPropagation();
        window.open(href, '_top');
      }
      return;
    }
    // 連結/按鈕等互動元素維持原有行為，不觸發置中
    if (isPopupInteractive(e.target)) {
      return;
    }
    // pointerup 的 tap 判定已置中，吞掉隨後的合成 click 避免重複動畫
    if (suppressNextCenterClick) {
      suppressNextCenterClick = false;
      return;
    }
    centerPointPopup();
  });

  // Tap 判定（pointerdown/up）：真機上 tap 後的 click 合成不可靠（可能被捲動/拖曳吞掉），
  // 改由 pointerup 直接判定：位移 ≤12px 且停留 ≤600ms 視為點按；捲動/拖曳則不觸發。
  // 非互動區的 pointerdown 同時 stopPropagation，避免 OL 拖曳從 popup 上開始拖地圖。
  pointPopup.addEventListener('pointerdown', function (e) {
    suppressNextCenterClick = false;
    if (isPopupInteractive(e.target)) {
      popupTapStart = null;
      return;
    }
    popupTapStart = { x: e.clientX, y: e.clientY, t: Date.now() };
    e.stopPropagation();
  });
  pointPopup.addEventListener('pointerup', function (e) {
    if (!popupTapStart) {
      return;
    }
    var start = popupTapStart;
    popupTapStart = null;
    if (isPopupInteractive(e.target)) {
      return;
    }
    var moved = Math.hypot(e.clientX - start.x, e.clientY - start.y);
    if (moved <= 12 && Date.now() - start.t <= 600) {
      suppressNextCenterClick = true;
      centerPointPopup();
    }
  });
  pointPopup.addEventListener('pointercancel', function () {
    popupTapStart = null;
  });

  // popup 本身是捲動容器，絕對定位的關閉 × 會跟著內容捲走；
  // 依 scrollTop 補償 top，讓 × 永遠停留在可見的上緣，捲動中也點得到
  pointPopup.addEventListener('scroll', function () {
    var closeBtn = pointPopup.querySelector('.popup-close');
    if (closeBtn) {
      closeBtn.style.top = (pointPopup.scrollTop + 2) + 'px';
    }
  });
}

// 把 popup 平移到畫面正中央：popup 仍錨定在原座標（箭頭/圖釘不變），
// 只調整地圖中心，使 popup 本身落在 viewport 中央，關閉 × 也回到可點範圍
function centerPointPopup() {
  if (!pointPopup || pointPopup.classList.contains('hidden')) {
    return;
  }
  var pos = pointPopupOverlay.getPosition();
  if (!pos) {
    return;
  }
  var size = map.getSize();
  var anchorPx = map.getPixelFromCoordinate(pos);
  if (!size || !anchorPx) {
    return;
  }
  var vw = size[0];
  var vh = size[1];
  var off = pointPopupOverlay.getOffset() || [0, 0];
  // positioning=bottom-center、offset=[0,-40]：popup 水平中心 = anchorX+offX，
  // popup 底部 = anchorY+offY，垂直中心 = 底部 - popup 高度一半
  var desiredX = vw / 2 - off[0];
  var desiredY = vh / 2 + pointPopup.offsetHeight / 2 - off[1];
  var dx = desiredX - anchorPx[0];
  var dy = desiredY - anchorPx[1];
  if (Math.abs(dx) < 2 && Math.abs(dy) < 2) {
    return; // 已經接近中央，避免無謂的動畫
  }
  var newCenter = map.getCoordinateFromPixel([vw / 2 - dx, vh / 2 - dy]);
  if (newCenter) {
    map.getView().animate({ center: newCenter, duration: 300 });
  }
}

// Center pin — 紅色圖釘，跟著點位（info window 錨點）顯示在視窗正下方。
// info window 打開時會被 centerPointPopup() 平移到畫面中央，圖釘必須留在
// 點位上（popup 底部 = 點位上方 40px，36px 高的圖釘正好完整落在中間）
// 才不會被置中的視窗遮住，因此不在 moveend 時把它吸回畫面中央。
var centerPinEl = document.createElement('div');
centerPinEl.id = 'center-pin';
centerPinEl.innerHTML = '<svg width="24" height="32" viewBox="0 0 24 32"><path d="M12 0C5.4 0 0 5.4 0 12c0 9 12 20 12 20s12-11 12-20C24 5.4 18.6 0 12 0z" fill="#dc2626" stroke="#fff" stroke-width="1.5"/><circle cx="12" cy="11" r="4" fill="#fff"/></svg>';
centerPinEl.style.cssText = 'visibility:hidden;position:absolute;pointer-events:none;transform:translate(-50%,-100%);z-index:20;filter:drop-shadow(0 2px 4px rgba(0,0,0,0.4));';
centerPinEl.className = 'center-pin-hidden';
var centerPinOverlay = new ol.Overlay({
  element: centerPinEl,
  positioning: 'center-center',
  stopEvent: false
});
map.addOverlay(centerPinOverlay);

function showCenterPin(lon, lat) {
  centerPinOverlay.setPosition(ol.proj.fromLonLat([lon, lat]));
  centerPinEl.style.visibility = 'visible';
}

function hideCenterPin() {
  centerPinEl.style.visibility = 'hidden';
  centerPinOverlay.setPosition(undefined);
}

// Crosshair — 螢幕中央的紅色十字，表示地圖中心位置
var crosshairEl = document.createElement('div');
crosshairEl.id = 'map-crosshair';
crosshairEl.innerHTML = '<div class="cross-line-h"></div><div class="cross-line-v"></div><div class="cross-dot"></div>';
crosshairEl.setAttribute('role', 'img');
crosshairEl.setAttribute('aria-label', '地圖中心');
crosshairEl.style.cssText = 'position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);z-index:17;pointer-events:none;display:block;';
document.getElementById('map').appendChild(crosshairEl);

// Info popup 開啟時隱藏十字，關閉後恢復顯示
var pointPopupEl = document.getElementById('point-popup');
if (pointPopupEl && typeof MutationObserver !== 'undefined') {
  var crosshairObserver = new MutationObserver(function () {
    var popupVisible = !pointPopupEl.classList.contains('hidden');
    crosshairEl.style.display = popupVisible ? 'none' : 'block';
  });
  crosshairObserver.observe(pointPopupEl, { attributes: true, attributeFilter: ['class'] });
}

// （原本這裡有 updateCenterPin：moveend 時把圖釘吸回地圖中心。
//   info window 改為置中後，地圖中心正好落在視窗背後，圖釘會整顆被遮住，
//   因此改為讓圖釘一直錨定在點位上，跟著 popup 一起移動。）

const layerControlsEl = document.getElementById('layer-controls');
if (layerControlsEl) {
  map.addControl(new ol.control.Control({ element: layerControlsEl }));
}

let markerLabelsEnabled = true;
const markerFilterState = new Set([
  'peak_1st',
  'peak_2nd',
  'peak_3rd',
  'forest_point',
  'forest_unknown',
  'giant_tree',
  'independent_peak',
  'nameless_peak',
  'mountain_hut',
  'shelter',
  'station',
  'police_box',
  'watch_station',
  'tribal_station',
  'water_source',
  'hot_spring',
  'waterfall',
  'stream',
  'lake',
  'rock',
  'point',
  'ruins',
  'terrain_point',
  'valley',
  'hut',
  'camp',
  'dry_ravine',
  'water_pool',
  'old_village',
  'steps',
  'cliff',
  'bridge',
  'workstation'
]);
const allMarkerFeatures = [];
const poiIndex = [];
let poiDataReady = false;

const baseMapSources = Object.fromEntries(
  Object.entries(mapSources).filter(function ([sourceId]) {
    return mapSources[sourceId].category !== 'road';
  }).sort(function ([, sourceA], [, sourceB]) {
    return sourceA.order - sourceB.order;
  })
);
const roadSources = Object.fromEntries(
  Object.entries(mapSources).filter(function ([sourceId]) {
    return mapSources[sourceId].category === 'road';
  }).sort(function ([, sourceA], [, sourceB]) {
    return sourceA.order - sourceB.order;
  })
);

mapApi.addTileLayer({ id: 'bottom-1', ...mapSources.atis, visible: true, zIndex: 0 });
mapApi.addTileLayer({ id: 'bottom-2', ...mapSources.moi_osm_twmap, visible: true, opacity: 0.7, zIndex: 1 });
mapApi.addTileLayer({
  id: roadLayerId,
  ...mapSources.nlsc_names,
  visible: true,
  zIndex: 20
});

mapApi.addTileLayer({
  id: 'tracks',
  ...mapSources.gpx_track,
  visible: true,
  zIndex: 18
});

mapApi.addVectorLayer({ id: markerLayerId, visible: true });
const selectionLayer = mapApi.addVectorLayer({ id: selectionLayerId, visible: true });
const areaselectLayerId = 'areaselect';
const areaselectLayer = mapApi.addVectorLayer({ id: areaselectLayerId, visible: true, zIndex: 30 });

const markerLayer = map.getLayers().getArray().find(function (layer) {
  return layer && layer.get('id') === markerLayerId;
});
const markerSource = markerLayer ? markerLayer.getSource() : null;
if (markerSource && typeof markerSource.getSource === 'function') {
  const clusterSource = new ol.source.Cluster({
    distance: 24,
    source: markerSource
  });
  markerLayer.setSource(clusterSource);
  markerLayer.setStyle(function (feature) {
    const clusterFeatures = feature.get('features');
    if (!clusterFeatures || !clusterFeatures.length) {
      return null;
    }

    if (clusterFeatures.length === 1) {
      return olMapApiAdapter.createMarkerStyle(clusterFeatures[0].getProperties());
    }

    return new ol.style.Style({
      image: new ol.style.Circle({
        radius: 12,
        fill: new ol.style.Fill({ color: 'rgba(15, 23, 42, 0.9)' }),
        stroke: new ol.style.Stroke({ color: '#ffffff', width: 2 })
      }),
      text: new ol.style.Text({
        text: String(clusterFeatures.length),
        font: '600 10px Arial',
        fill: new ol.style.Fill({ color: '#ffffff' }),
        stroke: new ol.style.Stroke({ color: '#0f172a', width: 2 })
      })
    });
  });
}

function shouldDisplayMarker(feature) {
  if (!feature || typeof feature.get !== 'function') {
    return false;
  }

  const iconName = feature.get('iconName') || 'point';
  return markerFilterState.has(iconName);
}

function rebuildVisibleMarkerFeatures() {
  const markerLayerTarget = map.getLayers().getArray().find(function (layer) {
    return layer && layer.get('id') === markerLayerId;
  });
  if (!markerLayerTarget || !markerLayerTarget.getSource) {
    return;
  }

  const source = markerLayerTarget.getSource();
  const baseSource = source && typeof source.getSource === 'function' ? source.getSource() : source;
  if (!baseSource || typeof baseSource.clear !== 'function') {
    return;
  }

  baseSource.clear();
  allMarkerFeatures.forEach(function (feature) {
    if (shouldDisplayMarker(feature)) {
      baseSource.addFeature(feature);
    }
  });
  baseSource.changed();
}

function refreshMarkerFilterState() {
  rebuildVisibleMarkerFeatures();
  syncMarkerLabelState();
}

function markerReloadSingle(opt) {
  if (!opt || !opt.action) {
    return;
  }

  if (opt.action === 'delete') {
    const idx = allMarkerFeatures.findIndex(function (feature) {
      return feature.get('pointId') === opt.id;
    });
    if (idx >= 0) {
      const removed = allMarkerFeatures.splice(idx, 1)[0];
      const layer = map.getLayers().getArray().find(function (candidate) {
        return candidate && candidate.get('id') === markerLayerId;
      });
      if (layer && layer.getSource()) {
        const source = layer.getSource();
        const baseSource = typeof source.getSource === 'function' ? source.getSource() : source;
        if (typeof baseSource.removeFeature === 'function') {
          baseSource.removeFeature(removed);
        }
      }
      rebuildVisibleMarkerFeatures();
    }
    return;
  }

  if (opt.action !== 'update' && opt.action !== 'add') {
    return;
  }

  const url = window.appConfig.pointdata_url + '?id=' + encodeURIComponent(opt.id);
  fetch(url, { cache: 'no-store' })
    .then(function (response) {
      if (!response.ok) {
        throw new Error('point reload failed');
      }
      return response.json();
    })
    .then(function (points) {
      const point = Array.isArray(points) && points.length ? points[0] : null;
      if (!point) {
        return;
      }
      const lon = Number(point.x);
      const lat = Number(point.y);
      if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
        return;
      }

      const existing = allMarkerFeatures.find(function (feature) {
        return feature.get('pointId') === opt.id;
      });
      if (existing) {
        existing.setGeometry(new ol.geom.Point(ol.proj.fromLonLat([lon, lat])));
        existing.setProperties({
          color: pointColor(point),
          title: point.name || '',
          labelText: point.name || '',
          showLabel: markerLabelsEnabled && map.getView().getZoom() >= 12,
          pointId: point.id,
          iconName: getIconName(point),
          pointType: point.type || '',
          pointClass: point.class || '',
          radius: 12
        });
        existing.changed();
      } else {
        const feature = mapApi.addMarker(markerLayerId, lon, lat, {
          color: pointColor(point),
          title: point.name || '',
          labelText: point.name || '',
          showLabel: markerLabelsEnabled && map.getView().getZoom() >= 12,
          pointId: point.id,
          iconName: getIconName(point),
          pointType: point.type || '',
          pointClass: point.class || '',
          radius: 12
        });
        if (feature) {
          allMarkerFeatures.push(feature);
        }
        rebuildVisibleMarkerFeatures();
        syncMarkerLabelState();
      }
    })
    .catch(function (error) {
      console.warn('point reload unavailable:', error.message);
    });
}

/* no need initial markers
const initialMarkers = [
  [121.5654, 25.0330, '#ff0000'],
  [121.5390, 25.0474, '#00aa00'],
  [121.6038, 25.0167, '#0000ff']
];

for (const [lon, lat, color] of initialMarkers) {
  const feature = mapApi.addMarker(markerLayerId, lon, lat, { color });
  if (feature) {
    allMarkerFeatures.push(feature);
  }
}
*/

const typeToIconMap = {
  '一等點': 'peak_1st',
  '二等點': 'peak_2nd',
  '三等點': 'peak_3rd',
  '森林點': 'forest_point',
  '未知森林點': 'forest_unknown',
  '巨木': 'giant_tree',
  '獨立峰': 'independent_peak',
  '無基石山頭': 'nameless_peak',
  '山屋': 'mountain_hut',
  '工寮': 'shelter',
  '駐在所': 'station',
  '警察駐在所': 'police_box',
  '蕃務駐在所': 'tribal_station',
  '水源': 'water_source',
  '溫泉': 'hot_spring',
  '瀑布': 'waterfall',
  '溪流': 'stream',
  '湖泊': 'lake',
  '岩石': 'rock',
  '遺跡': 'ruins',
  '補點': 'terrain_point',
  '圖根點': 'terrain_point',
  '谷地': 'valley',
  '獵寮': 'hut',
  '營地': 'camp',
  '乾溝': 'dry_ravine',
  '黑水池': 'water_pool',
  '積水池': 'water_pool',
  '舊部落': 'old_village',
  '階梯': 'steps',
  '崩壁': 'cliff',
  '吊橋': 'bridge',
  '工作站': 'workstation'
};

function getIconName(point) {
  if (point.type && typeToIconMap[point.type]) {
    return typeToIconMap[point.type];
  }
  if (point.class === '1' || point.class === 1) {
    return 'peak_1st';
  }
  if (point.class === '2' || point.class === 2) {
    return 'peak_2nd';
  }
  if (point.class === '3' || point.class === 3) {
    return 'peak_3rd';
  }
  return 'point';
}

function pointColor(point) {
  if (point.class === '1' || point.class === 1) {
    return '#d32f2f';
  }
  if (point.class === '2' || point.class === 2) {
    return '#f57c00';
  }
  if (point.class === '3' || point.class === 3) {
    return '#1976d2';
  }
  return '#455a64';
}

function loadPointData() {
  const url = window.appConfig.pointdata_url + '?id=ALL';
  fetch(url, { cache: 'no-store' })
    .then(function (response) {
      if (!response.ok) {
        throw new Error('pointdata request failed');
      }
      return response.json();
    })
    .then(function (points) {
      if (!Array.isArray(points)) {
        throw new Error('pointdata response is not an array');
      }
      for (const point of points) {
        const lon = Number(point.x);
        const lat = Number(point.y);
        if (!Number.isFinite(lon) || !Number.isFinite(lat)) {
          continue;
        }
        const feature = mapApi.addMarker(markerLayerId, lon, lat, {
          color: pointColor(point),
          title: point.name || '',
          labelText: point.name || '',
          showLabel: markerLabelsEnabled,
          pointId: point.id,
          iconName: getIconName(point),
          pointType: point.type || '',
          pointClass: point.class || '',
          radius: 12
        });
        if (feature) {
          allMarkerFeatures.push(feature);
        }
        if (point.name) {
          poiIndex.push({
            name: point.name,
            alias: point.alias || '',
            lon: lon,
            lat: lat,
            id: point.id,
            type: point.type || ''
          });
        }
      }
      populateSearchDatalist();
      rebuildVisibleMarkerFeatures();
      syncMarkerLabelState();
      poiDataReady = true;
      console.log('loaded point data:', points.length);
    })
    .catch(function (error) {
      poiDataReady = true;
      console.warn('pointdata unavailable:', error.message);
    });
}

loadPointData();

function twRange(lat, lon) {
  return typeof twProjections.isTaiwan === 'function' ? twProjections.isTaiwan(lat, lon) : 0;
}

function coordBlock(lon, lat) {
  const wgsLat = Number(lat);
  const wgsLon = Number(lon);
  const ll = twRange(wgsLat, wgsLon);
  const rows = ['經緯度: ' + wgsLon.toFixed(5) + ', ' + wgsLat.toFixed(5)];
  rows.push("經緯度(dms): " + twProjections.ConvertDDToDMS(wgsLat) + ', ' + twProjections.ConvertDDToDMS(wgsLon));

  if (twProjections.available()) {
    if (ll === 1) {
      const p67 = twProjections.lonlat2twd67(wgsLon, wgsLat, 0);
      const p97 = twProjections.lonlat2twd97(wgsLon, wgsLat, 0);
      const cadM = twProjections.lonlat2cad(wgsLon, wgsLat, 'm');
      const cadJ = twProjections.lonlat2cad(wgsLon, wgsLat, 'j');
      rows.push(
        '台灣 TWD67 TM2: ' + Math.round(p67.x) + ',' + Math.round(p67.y),
        '台灣 TWD97 TM2: ' + Math.round(p97.x) + '/' + Math.round(p97.y),
        '地籍(公尺): cm:' + cadM.x.toFixed(2) + ',' + cadM.y.toFixed(2),
        '地籍(日制): cj:' + cadJ.x.toFixed(2) + ',' + cadJ.y.toFixed(2)
      );
    } else if (ll === 2 || ll === 3 || ll === 4) {
      const labels = { 2: '澎湖', 3: '金門', 4: '馬祖' };
      const area = labels[ll] || '澎湖';
      const p67 = twProjections.lonlat2twd67(wgsLon, wgsLat, 1);
      const p97 = twProjections.lonlat2twd97(wgsLon, wgsLat, 1);
      rows.push(
        area + ' TWD67 TM2: ' + Math.round(p67.x) + ',' + Math.round(p67.y),
        area + ' TWD97 TM2: ' + Math.round(p97.x) + '/' + Math.round(p97.y)
      );
    }
  }

  
  return rows.map(function (r) {
    return '<div class="popup-coord">' + r + '</div>';
  }).join('');
}

function popupLinks(lon, lat, zoom) {
  const wgsLat = Number(lat);
  const wgsLon = Number(lon);
  const isLoggedIn = (typeof login_role !== 'undefined' && login_role == 1);
  const svgIcons = {
    marker: '<svg viewBox="0 0 20 20" width="14" height="14" fill="currentColor"><path d="M10 2C6 2 3 5 3 8c0 4 7 10 7 10s7-6 7-10c0-3-3-6-7-6zm0 8.5c-1.4 0-2.5-1.1-2.5-2.5S8.6 5.5 10 5.5s2.5 1.1 2.5 2.5S11.4 10.5 10 10.5z"/></svg>',
    globe: '<svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5"><circle cx="10" cy="10" r="8"/><path d="M2 10h16M10 2c2 3 3 5 3 8s-1 5-3 8c-2-3-3-5-3-8s1-5 3-8z" stroke-width="1.2"/></svg>',
    cloud: '<svg viewBox="0 0 20 20" width="14" height="14" fill="currentColor"><path d="M10 2C5.6 2 2 5 2 8.5c0 1.5.5 2.8 1.3 4L10 18l6.7-5.5c.8-1.2 1.3-2.5 1.3-4C18 5 14.4 2 10 2z" fill="none" stroke="currentColor" stroke-width="1.5"/><path d="M6 10c1 2 2.5 3 4 4 1.5-1 3-2 4-4-1-1.5-2.5-2.5-4-2.5S7 8.5 6 10z"/></svg>',
    tint: '<svg viewBox="0 0 20 20" width="14" height="14" fill="currentColor"><path d="M10 2l1 5h5l-4 3.5 1.5 5L10 12.5 6.5 15.5 8 10.5 4 7h5z" fill="none" stroke="currentColor" stroke-width="1.2"/><path d="M3 14c0 0 2-1 4-1s2 .5 3 1.5c1-1 2-1.5 3-1.5s4 1 4 1" fill="none" stroke="currentColor" stroke-width="1.2" stroke-linecap="round"/></svg>',
    star: '<svg viewBox="0 0 20 20" width="14" height="14" fill="currentColor"><path d="M10 2l2.5 5 5.5.8-4 3.9.9 5.3L10 14.5 5.1 17l.9-5.3-4-3.9 5.5-.8z"/></svg>'
  };
  const link = function (href, icon, title, label, panel) {
    const iconHtml = '<span class="popup-link-icon">' + (svgIcons[icon] || '') + '</span>';
    if (panel) {
      if (isLoggedIn) {
        return '<a href="#" onClick="showmeerkat(\'' + href + '\',{}); return false;" title="' + title + '">' + iconHtml + ' ' + label + '</a>';
      }
      return '<a href="' + href + '" target="_top" title="' + title + '">' + iconHtml + ' ' + label + '</a>';
    }
    return '<a href="' + href + '" target="_blank" rel="noopener" title="' + title + '">' + iconHtml + ' ' + label + '</a>';
  };
  const links = [
    link('//maps.google.com/maps?q=' + wgsLat.toFixed(5) + ',' + wgsLon.toFixed(5) + '&zoom=' + zoom, 'marker', 'Google Maps', 'Google'),
    link('//maps.nlsc.gov.tw/go/' + (wgsLon.toFixed(5)) + '/' + (wgsLat.toFixed(5)), 'globe', 'NLSC 地圖', 'NLSC'),
    link('//www.windy.com/' + (wgsLat.toFixed(3)) + '/' + (wgsLon.toFixed(3)) + '/meteogram?rain,' + (wgsLat.toFixed(3)) + ',' + (wgsLon.toFixed(3)) + ',' + zoom + ',m:ejkajw7', 'cloud', 'windy', 'windy'),
    link('//wiwari.github.io/accTW/?center=' + (wgsLat.toFixed(3)) + ',' + (wgsLon.toFixed(3)) + '&zoom=' + zoom, 'tint', '集水區觀察員', '集水區'),
    link('//ranger.suann.net/?name=%E5%90%8D%E7%A8%B1&loc=' + (wgsLat.toFixed(3)) + ',' + (wgsLon.toFixed(3)) + '&zoom=' + zoom, 'marker', '巡山員地圖', '巡山員')
  ];
  if (isLoggedIn){
      links.push(link(window.appConfig.promlist_url, 'star', '獨立峰排名', '獨立峰', true));
    } else {
      links.push(link("/gen/main.php?return=twmap3", 'star', '獨立峰排名(登入後使用)', '獨立峰', true));
    }
  return '<div class="popup-links">' + links.join('') + '</div>';
}

function permalink(lon, lat, zoom) {
  const p = new URLSearchParams();
  p.set('goto', Number(lat).toFixed(5) + ',' + Number(lon).toFixed(5));
  p.set('zoom', zoom);
  p.set('m1', document.getElementById('bottom-layer-1-select').value);
  p.set('m2', document.getElementById('bottom-layer-2-select').value);
  p.set('opacity', document.getElementById('bottom-layer-2-opacity').value);
  p.set('m3', document.getElementById('road-layer-select').value);
  p.set('track', document.getElementById('track-toggle-btn').classList.contains('active') ? '1' : '0');
  p.set('label', document.getElementById('marker-label-toggle-btn').classList.contains('active') ? '1' : '0');
  p.set('rain', document.getElementById('rainfall-select').value);
  p.set('mcover', document.getElementById('coverage-select').value);
  p.set('grid', document.getElementById('grid-select').value);
  p.set('poifilter', Array.from(markerFilterState).join(','));
  return window.location.origin + window.location.pathname + '?' + p.toString();
}

function showPermalinkDialog(fullUrl) {
  var dlg = document.getElementById('permalink-dialog');
  var input = document.getElementById('permalink-dialog-url');
  if (!dlg || !input) return;
  input.value = fullUrl;
  dlg.classList.remove('hidden');
  input.select();
}

function closePermalinkDialog() {
  var dlg = document.getElementById('permalink-dialog');
  if (dlg) dlg.classList.add('hidden');
}

function permalinkDialogGo() {
  var url = document.getElementById('permalink-dialog-url').value;
  if (url) window.open(url, '_blank');
}

function permalinkDialogShorten() {
  var input = document.getElementById('permalink-dialog-url');
  var shortenApi = window.appConfig.shorten_url;
  if (!shortenApi || !input) return;
  fetch(shortenApi + '?url=' + encodeURIComponent(input.value))
    .then(function (r) { return r.text(); })
    .then(function (shortUrl) { input.value = shortUrl; input.select(); });
}

function permalinkDialogCopy() {
  var input = document.getElementById('permalink-dialog-url');
  if (!input) return;
  navigator.clipboard.writeText(input.value);
}

function showPointPopup(point, lon, lat) {
  if (!pointPopup) {
    return;
  }

  const title = point.name || '未命名點位';
  const summary = point.story || '<br>未提供詳細資料';
  const zoom = Math.round(map.getView().getZoom());
  const pointMeta = [
    point.type ? '類型: ' + point.type : '',
    point.class ? '類別: ' + point.class : ''
  ].filter(Boolean).join(' · ');

  const adminLink = (typeof login_role !== 'undefined' && login_role == 1) ?
    '<div class="popup-meta"><a href="#" onclick="showmeerkat(\'' + window.appConfig.pointdata_admin_url + '?x=' + Number(lon).toFixed(5) + '&y=' + Number(lat).toFixed(5) + '\',{}); return false;">編輯本點</a></div>' : '';

  const ele = Number(point.ele);
  const losLink = (isFinite(ele) && ele > -1000 && typeof show_line_of_sight === 'function') ?
    '<div class="popup-meta"><a href="#" id="los_link" onClick="show_line_of_sight(' + Number(lon).toFixed(5) + ',' + Number(lat).toFixed(5) + ',' + Math.round(ele) + '); return false;">通視模擬 (' + Math.round(ele) + 'M)</a></div>' : '';

  var plUrl = permalink(lon, lat, zoom);
  pointPopup.innerHTML = [
    '<button class="popup-close" onclick="closePointPopup()" title="關閉">&times;</button>',
    '<div class="popup-header">' + title +
      ' <a class="popup-permalink" href="#" onclick="showPermalinkDialog(\'' + plUrl + '\'); return false;" title="複製縮網址"><svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M8 4H5a1 1 0 0 0-1 1v3" stroke-linecap="round"/><path d="M12 4h3a1 1 0 0 1 1 1v3" stroke-linecap="round"/><path d="M12 16h3a1 1 0 0 0 1-1v-3" stroke-linecap="round"/><path d="M8 16H5a1 1 0 0 1-1-1v-3" stroke-linecap="round"/><rect x="7" y="7" width="6" height="6" rx="0.5"/></svg></a>' +
      '</div>',
    pointMeta ? '<div class="popup-meta">' + pointMeta + '</div>' : '',
    coordBlock(lon, lat),
    '<div class="popup-story">' + summary + '</div>',
    losLink,
    adminLink,
    measureButtonsHtml(lon, lat),
    popupLinks(lon, lat, zoom)
  ].join('');

  pointPopupOverlay.setPosition(ol.proj.fromLonLat([lon, lat]));
  pointPopup.classList.remove('hidden');
  pointPopup.title = '點按移至中央';
  showCenterPin(lon, lat);
  // 置中物件是 info window 本身、不是點位：點在中央時 popup 向上展開常
  // 超出畫面上緣看不到全貌，改為讓 popup 直接落在畫面中央（點位在下方）
  centerPointPopup();
}

function fetchElevAndAdmin(lon, lat, rows) {
  const url = window.appConfig.get_elev_url +
    '?loc=' + Number(lat).toFixed(6) + ',' + Number(lon).toFixed(6);
  return fetch(url, { cache: 'no-store' })
    .then(function (response) {
      if (!response.ok) {
        throw new Error('elev request failed');
      }
      return response.json();
    })
    .then(function (data) {
      let elevation = null;
      if (data && data.ok === true && data.rsp) {
        const lines = [];
        if (typeof data.rsp.elevation === 'number' && data.rsp.elevation > -1000) {
          lines.push('高度: ' + Math.round(data.rsp.elevation) + 'M');
          elevation = data.rsp.elevation;
        }
        if (data.rsp.admin) {
          lines.push(data.rsp.admin);
        }
        if (data.rsp.nature) {
          lines.push(data.rsp.nature);
        }
        if (lines.length) {
          rows.push('<div class="popup-meta">' + lines.join('<br>') + '</div>');
        }
      }
      return elevation;
    })
    .catch(function (error) {
      console.warn('elev unavailable:', error.message);
      return null;
    });
}

function renderLocationPopup(lon, lat, zoom, rows) {
  if (!pointPopup) {
    return;
  }
  var plUrl = permalink(lon, lat, zoom);
  if (typeof login_role !== 'undefined' && login_role == 1) {
    rows.push('<div class="popup-meta"><a href="#" onclick="showmeerkat(\'' + window.appConfig.pointdata_admin_url + '?x=' + Number(lon).toFixed(5) + '&y=' + Number(lat).toFixed(5) + '\',{}); return false;">新增點位</a></div>');
  }
  pointPopup.innerHTML = [
    '<button class="popup-close" onclick="closePointPopup()" title="關閉">&times;</button>',
    '<div class="popup-header">位置資訊' +
      ' <a class="popup-permalink" href="#" onclick="showPermalinkDialog(\'' + plUrl + '\'); return false;" title="複製縮網址"><svg viewBox="0 0 20 20" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.5"><path d="M8 4H5a1 1 0 0 0-1 1v3" stroke-linecap="round"/><path d="M12 4h3a1 1 0 0 1 1 1v3" stroke-linecap="round"/><path d="M12 16h3a1 1 0 0 0 1-1v-3" stroke-linecap="round"/><path d="M8 16H5a1 1 0 0 1-1-1v-3" stroke-linecap="round"/><rect x="7" y="7" width="6" height="6" rx="0.5"/></svg></a>' +
      '</div>',
    coordBlock(lon, lat),
    rows.join(''),
    measureButtonsHtml(lon, lat),
    popupLinks(lon, lat, zoom)
  ].join('');
  pointPopupOverlay.setPosition(ol.proj.fromLonLat([lon, lat]));
  pointPopup.classList.remove('hidden');
  pointPopup.title = '點按移至中央';
  showCenterPin(lon, lat);
  // 與點位 popup 一致：打開時直接讓 info window 置中，不讓上緣溢出畫面
  centerPointPopup();
}

function showLocationInfo(lon, lat) {
  const zoom = Math.round(map.getView().getZoom()) || 0;
  const radius = (20 - zoom) * 10 - 10;
  const rows = [];

  const finish = function () {
    fetchElevAndAdmin(lon, lat, rows).then(function (elevation) {
      if (elevation !== null && typeof show_line_of_sight === 'function') {
        rows.push('<div class="popup-meta"><a href="#" id="los_link" onClick="show_line_of_sight(' + Number(lon).toFixed(5) + ',' + Number(lat).toFixed(5) + ',' + Math.round(elevation) + '); return false;">通視模擬</a></div>');
      }
      renderLocationPopup(lon, lat, zoom, rows);
    });
  };

  if (radius > 0 && radius <= 100) {
    const url = window.appConfig.get_waypoints_url +
      '?x=' + Number(lon).toFixed(5) + '&y=' + Number(lat).toFixed(5) + '&r=' + radius + '&detail=0';
    fetch(url, { cache: 'no-store' })
      .then(function (response) {
        if (!response.ok) {
          throw new Error('waypoints request failed');
        }
        return response.json();
      })
      .then(function (data) {
        const names = [];
        if (data.ok === true && data.rsp) {
          (data.rsp.wpt || []).forEach(function (w) {
            names.push(w.name || w.x + ',' + w.y);
          });
          (data.rsp.trk || []).forEach(function (t) {
            names.push(t.name || '');
          });
        }
        if (names.length) {
          const extras = names.slice(0, 3).map(function (n) {
            return '<span class="popup-wpt">' + n + '</span>';
          });
          rows.push('<div class="popup-meta">附近航點 (半徑 ' + radius + 'M): ' + extras.join('、') + '</div>');
          if (typeof showmeerkat === 'function' && window.appConfig.get_waypoints_url) {
            const extraUrl = window.appConfig.get_waypoints_url +
              '?x=' + Number(lon).toFixed(5) + '&y=' + Number(lat).toFixed(5) + '&r=' + radius + '&detail=1';
            showmeerkat(extraUrl, { width: 600 });
          }
        }
        finish();
      })
      .catch(function (error) {
        console.warn('waypoints unavailable:', error.message);
        finish();
      });
  } else {
    finish();
  }
}

function closePointPopup() {
  if (pointPopup) {
    pointPopup.classList.add('hidden');
    pointPopupOverlay.setPosition(undefined);
    pointPopup.innerHTML = '';
    pointPopup.title = '';
  }
  hideCenterPin();
}

let measureStartCoords = null;
let measureStartOverlay = null;

function measureButtonsHtml(lon, lat) {
  const isActive = measureStartCoords !== null;
  const playIcon = '<svg viewBox="0 0 20 20" width="12" height="12" fill="currentColor"><polygon points="6,4 16,10 6,16"/></svg>';
  const stopIcon = '<svg viewBox="0 0 20 20" width="12" height="12" fill="currentColor"><rect x="5" y="5" width="10" height="10" rx="1"/></svg>';
  return '<div class="popup-measure"> 測量兩點:' +
    '<button onclick="setMeasureStart(' + lon + ',' + lat + ')" title="設定測量起點' + (isActive ? ' (已設定)' : '') + '"' +
    (isActive ? ' class="measure-active"' : '') + '>' + playIcon + ' 起點</button>' +
    '<button onclick="setMeasureEnd(' + lon + ',' + lat + ')" title="設定測量終點"' +
    (!isActive ? ' disabled style="opacity:0.4"' : '') + '>' + stopIcon + ' 終點</button>' +
    '</div>';
}

function setMeasureStart(lon, lat) {
  measureStartCoords = [lon, lat];
  if (!measureStartOverlay) {
    const el = document.createElement('div');
    el.style.cssText = 'width:14px;height:14px;background:#fbbf24;border:2px solid #fff;border-radius:50%;box-shadow:0 0 6px rgba(0,0,0,.5);';
    measureStartOverlay = new ol.Overlay({ element: el, positioning: 'center-center', offset: [0, 0], stopEvent: false });
    map.addOverlay(measureStartOverlay);
  }
  measureStartOverlay.setPosition(ol.proj.fromLonLat([lon, lat]));
  const zoom = Math.round(map.getView().getZoom());
  const coord = coordBlock(lon, lat);
  if (pointPopup) {
    const html = pointPopup.innerHTML;
    pointPopup.innerHTML = html.replace(
      /(<button[^>]*measure-active[^>]*>)/,
      '$1'
    );
  }
}

function setMeasureEnd(lon, lat) {
  if (!measureStartCoords) return;
  const lon1 = measureStartCoords[0], lat1 = measureStartCoords[1];
  const lon2 = lon, lat2 = lat;
  const dist = ol.sphere.getDistance([lon1, lat1], [lon2, lat2]);
  let bearing = Math.atan2(
    Math.sin((lon2 - lon1) * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180),
    Math.cos(lat1 * Math.PI / 180) * Math.sin(lat2 * Math.PI / 180) -
    Math.sin(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) * Math.cos((lon2 - lon1) * Math.PI / 180)
  ) * 180 / Math.PI;
  if (bearing < 0) bearing += 360;

  // Add measurement line to selection layer (like draw tool polyline)
  var coords = [
    ol.proj.fromLonLat([lon1, lat1]),
    ol.proj.fromLonLat([lon2, lat2])
  ];
  var feature = new ol.Feature({
    geometry: new ol.geom.LineString(coords)
  });
  feature.set('color', '#ff0000');
  feature.set('distance', dist);
  feature.set('bearing', bearing);

  if (shapeDrawInstance && typeof shapeDrawInstance.addMeasurementFeature === 'function') {
    shapeDrawInstance.addMeasurementFeature(feature);
  }

  // Trigger info button click to open meerkat panel with this shape
  var infoBtn = document.getElementById('shape-info-btn');
  if (infoBtn) {
    infoBtn.click();
  }

  measureStartCoords = null;
}

let losRunning = false;
let losDisplayXyz = '';

function clearLosLines() {
  if (losLayer && losLayer.getSource && typeof losLayer.getSource().clear === 'function') {
    losLayer.getSource().clear();
  }
}

function show_line_of_sight(lon, lat, z) {
  if (losRunning) {
    return;
  }
  const input = lon + '_' + lat + '_' + z;
  if (losDisplayXyz === input) {
    clearLosLines();
    losDisplayXyz = '';
    return;
  }
  losDisplayXyz = input;
  losRunning = true;
  const losLink = document.getElementById('los_link');
  const origLabel = losLink ? losLink.innerHTML : '';
  if (losLink) {
    losLink.classList.add('los-running');
    losLink.innerHTML = '通視模擬計算中…';
  }
  const url = window.appConfig.viewshed_url +
    '?x=' + Number(lon).toFixed(5) + '&y=' + Number(lat).toFixed(5) + '&z=' + Math.round(z);
  fetch(url, { cache: 'no-store' })
    .then(function (response) {
      if (!response.ok) {
        throw new Error('line of sight request failed');
      }
      return response.json();
    })
    .then(function (data) {
      if (data.ok !== true || !Array.isArray(data.rsp)) {
        console.warn('show_line_of_sight bad response', data);
        return;
      }
      clearLosLines();
      data.rsp.forEach(function (d) {
        const visible = d[0] === true;
        const end = d[1];
        if (!Array.isArray(end) || end.length < 2) {
          return;
        }
        mapApi.addPolyline(losLayerId, [
          [lon, lat],
          [Number(end[0]), Number(end[1])]
        ], { color: visible ? '#FF0000' : '#FF00FF', width: visible ? 2 : 1 });
      });
    })
    .catch(function (error) {
      console.warn('line of sight unavailable:', error.message);
    })
    .finally(function () {
      losRunning = false;
      const link = document.getElementById('los_link');
      if (link) {
        link.classList.remove('los-running');
        link.innerHTML = origLabel;
      }
    });
}


function loadPointDetails(pointId, lon, lat) {
  const url = window.appConfig.pointdata_url + '?id=' + encodeURIComponent(pointId);
  fetch(url, { cache: 'no-store' })
    .then(function (response) {
      if (!response.ok) {
        throw new Error('point detail request failed');
      }
      return response.json();
    })
    .then(function (points) {
      const point = Array.isArray(points) && points.length ? points[0] : null;
      if (!point) {
        return;
      }
      showPointPopup(point, lon, lat);
    })
    .catch(function (error) {
      console.warn('point detail unavailable:', error.message);
      showPointPopup({
        name: '點位資訊',
        story: '<br>無法載入詳細資料。'
      }, lon, lat);
    });
}

let lastFeatureClickTime = 0;

mapApi.onFeatureClick(markerLayerId, function (feature, event) {
  const pointId = feature.get('pointId');
  if (!pointId) {
    return;
  }
  lastFeatureClickTime = Date.now();

  const coordinate = ol.proj.toLonLat(feature.getGeometry().getCoordinates());
  loadPointDetails(pointId, coordinate[0], coordinate[1]);
});

function syncMarkerLabelState() {
  const markerLayerTarget = map.getLayers().getArray().find(function (layer) {
    return layer && layer.get('id') === markerLayerId;
  });
  if (!markerLayerTarget || !markerLayerTarget.getSource) {
    return;
  }

  const zoom = map.getView().getZoom();
  const effectiveShowLabel = markerLabelsEnabled && zoom >= 12;
  const source = markerLayerTarget.getSource();
  const features = source && typeof source.getSource === 'function' ? source.getSource().getFeatures() : source.getFeatures();
  features.forEach(function (feature) {
    feature.set('showLabel', effectiveShowLabel);
    feature.set('labelText', feature.get('title') || feature.get('labelText') || '');
    feature.changed();
  });
}

const labelToggleBtn = document.getElementById('marker-label-toggle-btn');
if (labelToggleBtn) {
  labelToggleBtn.addEventListener('click', function () {
    markerLabelsEnabled = !this.classList.contains('active');
    this.classList.toggle('active');
    this.classList.toggle('disable');
    syncMarkerLabelState();
  });
}

const trackToggleBtn = document.getElementById('track-toggle-btn');
if (trackToggleBtn) {
  trackToggleBtn.addEventListener('click', function () {
    const visible = mapApi.setLayerVisible('tracks', !this.classList.contains('active'));
    if (visible) {
      this.classList.toggle('active');
      this.classList.toggle('disable');
    }
  });
}

var areaSelectEnabled = false;

const areaSelectToggleBtn = document.getElementById('area-select-toggle-btn');
if (areaSelectToggleBtn) {
  areaSelectToggleBtn.addEventListener('click', function () {
    areaSelectEnabled = !areaSelectEnabled;
    this.classList.toggle('active', areaSelectEnabled);
    this.classList.toggle('disable', !areaSelectEnabled);
    if (!areaSelectEnabled) {
      disableAreaSelect();
    }
  });
}

if (window.__pickerMode === 'picker' && areaSelectToggleBtn) {
  areaSelectEnabled = true;
  areaSelectToggleBtn.classList.add('active');
  areaSelectToggleBtn.classList.remove('disable');
}

map.getView().on('change:resolution', function () {
  syncMarkerLabelState();
});

const filterMenuBtn = document.getElementById('filter-menu-btn');
const filterMenu = document.getElementById('filter-menu');
if (filterMenuBtn && filterMenu) {
  filterMenuBtn.addEventListener('click', function () {
    filterMenu.classList.toggle('hidden');
  });
  document.addEventListener('click', function (event) {
    if (!event.target.closest || !event.target.closest('#filter-menu-wrap')) {
      filterMenu.classList.add('hidden');
    }
  });
}

const markerFilterToggleBtns = document.querySelectorAll('.marker-filter-toggle');
const allIconNames = Array.from(markerFilterState);

function updateFilterAllBtn() {
  var btn = document.getElementById('marker-filter-all-btn');
  if (!btn) return;
  var allActive = allIconNames.every(function (v) { return markerFilterState.has(v); });
  btn.textContent = allActive ? '全不選' : '全選';
}

document.getElementById('marker-filter-all-btn').addEventListener('click', function () {
  var allActive = allIconNames.every(function (v) { return markerFilterState.has(v); });
  if (allActive) {
    markerFilterState.clear();
  } else {
    allIconNames.forEach(function (v) { markerFilterState.add(v); });
  }
  markerFilterToggleBtns.forEach(function (btn) {
    var vals = (btn.dataset.values || '').split(',');
    var active = vals.some(function (v) { return markerFilterState.has(v); });
    btn.classList.toggle('active', active);
    btn.classList.toggle('disable', !active);
  });
  updateFilterAllBtn();
  refreshMarkerFilterState();
  saveCurrentView();
});

markerFilterToggleBtns.forEach(function (btn) {
  btn.addEventListener('click', function () {
    const values = (this.dataset.values || this.dataset.value || '').split(',');
    if (!values.length) {
      return;
    }
    if (this.classList.contains('active')) {
      values.forEach(function (value) {
        markerFilterState.delete(value);
      });
      this.classList.remove('active');
      this.classList.add('disable');
    } else {
      values.forEach(function (value) {
        markerFilterState.add(value);
      });
      this.classList.add('active');
      this.classList.remove('disable');
    }
    refreshMarkerFilterState();
    updateFilterAllBtn();
    saveCurrentView();
  });
});

let areaselectInstance = null;

function disableAreaSelect() {
  areaSelectEnabled = false;
  if (areaselectInstance && typeof areaselectInstance.clearSelection === 'function') {
    areaselectInstance.clearSelection();
  }
}

function clickedOnShape(pixel) {
  const target = map.getLayers().getArray().find(function (layer) {
    return layer && layer.get('id') === selectionLayerId;
  });
  if (!target) {
    return false;
  }
  const hit = map.forEachFeatureAtPixel(pixel, function (candidate) {
    return candidate;
  }, {
    layerFilter: function (candidateLayer) {
      return candidateLayer === target;
    },
    hitTolerance: 6
  });
  return !!hit;
}

function clickedOnTrack(pixel) {
  const hit = map.forEachFeatureAtPixel(pixel, function (candidate) {
    return candidate;
  }, {
    layerFilter: function (candidateLayer) {
      var id = candidateLayer.get && candidateLayer.get('id');
      if (id === markerLayerId || id === selectionLayerId || id === areaselectLayerId) return false;
      return candidateLayer instanceof ol.layer.Vector;
    },
    hitTolerance: 6
  });
  return !!hit;
}

mapApi.onClick(function ({ lon, lat, event }) {
  closePointPopup();
  if (mapApi.shapeDrawActive) {
    return;
  }
  if (Date.now() - lastFeatureClickTime < 500) {
    return;
  }
  if (event && event.pixel && clickedOnShape(event.pixel)) {
    return;
  }
  if (event && event.pixel && clickedOnTrack(event.pixel)) {
    showLocationInfo(lon, lat);
    return;
  }
  if (areaselectInstance && typeof areaselectInstance.handleClick === 'function') {
    areaselectInstance.handleClick(lon, lat);
  }
});

mapApi.onContextMenu(function ({ lon, lat, event }) {
  closePointPopup();
  if (event) {
    const pixel = map.getEventPixel(event);
    const target = map.getLayers().getArray().find(function (layer) {
      return layer && layer.get('id') === areaselectLayerId;
    });
    if (target) {
      const hit = map.forEachFeatureAtPixel(pixel, function (candidate) {
        return candidate;
      }, {
        layerFilter: function (candidateLayer) {
          return candidateLayer === target;
        },
        hitTolerance: 6
      });
      if (hit && areaselectInstance && typeof areaselectInstance.exportPoints === 'function') {
        areaselectInstance.exportPoints();
        return;
      }
    }
  }
  showLocationInfo(lon, lat);
});

function bindBottomLayerSelect(selectId, layerId) {
  const select = document.getElementById(selectId);
  for (const source of Object.values(baseMapSources)) {
    const option = document.createElement('option');
    option.value = source.sourceId;
    option.textContent = source.icon + '  ' + source.label;
    select.appendChild(option);
  }

  select.addEventListener('change', function () {
    const source = mapSources[this.value];
    if (source) {
      mapApi.setTileLayerSource(layerId, source);
    }
  });
}

bindBottomLayerSelect('bottom-layer-1-select', 'bottom-1');
bindBottomLayerSelect('bottom-layer-2-select', 'bottom-2');
document.getElementById('bottom-layer-1-select').value = 'atis';
document.getElementById('bottom-layer-2-select').value = 'moi_osm_twmap';

const roadSelect = document.getElementById('road-layer-select');
for (const source of Object.values(roadSources)) {
  const option = document.createElement('option');
  option.value = source.sourceId;
  option.textContent = source.icon + '  ' + source.label;
  roadSelect.appendChild(option);
}
const noRoadOption = document.createElement('option');
noRoadOption.value = 'none';
noRoadOption.textContent = '無道路';
roadSelect.appendChild(noRoadOption);

roadSelect.addEventListener('change', function () {
  const source = roadSources[this.value];
  if (source) {
    mapApi.setTileLayerSource(roadLayerId, source);
  }
  mapApi.setLayerVisible(roadLayerId, this.value !== 'none');
});

roadSelect.value = 'nlsc_names';

// 魯地圖向量版離線封包（圖示按鈕 + 狀態圓點；細節與操作在面板，進度用頂部細條）
const rudyOfflineBtn = document.getElementById('rudy-vector-offline-btn');
const rudyOfflineSheet = document.getElementById('rudy-offline-sheet');
const rudyOfflineStatusEl = document.getElementById('rudy-offline-status');
const rudyOfflineDownloadBtn = document.getElementById('rudy-offline-download-btn');
const rudyOfflineDeleteBtn = document.getElementById('rudy-offline-delete-btn');
const rudyOfflineProgressRow = document.getElementById('rudy-offline-progress-row');
const rudyOfflineProgressText = document.getElementById('rudy-offline-progress-text');
const rudyOfflineSheetFill = document.getElementById('rudy-offline-sheet-progress-fill');
const rudyOfflineTopBar = document.getElementById('rudy-offline-progress');
const rudyOfflineTopFill = document.getElementById('rudy-offline-progress-fill');
const rudyOfflineCloseBtn = document.getElementById('rudy-offline-close');
const rudyOfflineBackdrop = document.getElementById('rudy-offline-backdrop');
let rudyOfflineBusy = false;
let rudyOfflineArchiveUrl = null;
let rudyOfflineDownloaded = false;

function rudyVectorStyleUrl() {
  return mapSources.rudy_vector && mapSources.rudy_vector.style;
}

function formatOfflineSize(bytes) {
  if (!bytes) {
    return '';
  }
  return Math.round(bytes / 1024 / 1024) + 'MB';
}

function formatOfflineDate(ts) {
  if (!ts) {
    return '';
  }
  return new Date(ts).toLocaleDateString('zh-TW', { year: 'numeric', month: 'numeric', day: 'numeric' });
}

function setRudyBtnState(state) {
  if (rudyOfflineBtn) {
    rudyOfflineBtn.dataset.state = state;
    // 圓點語意：無點=已下載且最新、紅=未下載、橘=有新版、紅閃=資料異常（aria-label 同步供讀屏）
    const labels = {
      none: '魯地圖向量版離線圖磚檔（尚未下載）',
      downloaded: '魯地圖向量版離線圖磚檔（已下載）',
      fresh: '魯地圖向量版離線圖磚檔（已下載，已是最新）',
      stale: '魯地圖向量版離線圖磚檔（已下載，有新版可更新）',
      downloading: '魯地圖向量版離線圖磚檔（下載中）',
      corrupt: '魯地圖向量版離線圖磚檔（資料異常，請重新下載）'
    };
    if (labels[state]) {
      rudyOfflineBtn.setAttribute('aria-label', labels[state]);
    }
  }
}

function setRudyProgress(received, total) {
  const hasPct = !!(total && total > 0);
  const pct = hasPct ? Math.round((received / total) * 100) : 0;
  if (rudyOfflineTopBar) {
    rudyOfflineTopBar.classList.remove('hidden');
    rudyOfflineTopBar.classList.toggle('indeterminate', !hasPct);
    rudyOfflineTopBar.setAttribute('aria-valuenow', String(pct));
  }
  if (rudyOfflineTopFill && hasPct) {
    rudyOfflineTopFill.style.width = pct + '%';
  }
  if (rudyOfflineProgressRow) {
    rudyOfflineProgressRow.classList.remove('hidden');
  }
  if (rudyOfflineSheetFill) {
    rudyOfflineSheetFill.style.width = (hasPct ? pct : 0) + '%';
  }
  if (rudyOfflineProgressText) {
    rudyOfflineProgressText.textContent = hasPct
      ? pct + '%（' + formatOfflineSize(received) + '）'
      : '下載中 ' + formatOfflineSize(received);
  }
}

function clearRudyProgress() {
  if (rudyOfflineTopBar) {
    rudyOfflineTopBar.classList.add('hidden');
    rudyOfflineTopBar.classList.remove('indeterminate');
  }
  if (rudyOfflineTopFill) {
    rudyOfflineTopFill.style.width = '0%';
  }
  if (rudyOfflineProgressRow) {
    rudyOfflineProgressRow.classList.add('hidden');
  }
  if (rudyOfflineSheetFill) {
    rudyOfflineSheetFill.style.width = '0%';
  }
}

function setRudyBusy(busy) {
  rudyOfflineBusy = busy;
  if (rudyOfflineBtn) {
    rudyOfflineBtn.disabled = busy;
    if (busy) {
      setRudyBtnState('downloading');
    }
  }
  if (rudyOfflineDownloadBtn) {
    rudyOfflineDownloadBtn.disabled = busy;
  }
  if (rudyOfflineDeleteBtn) {
    rudyOfflineDeleteBtn.disabled = busy;
  }
}

function refreshRudyOfflineBtn() {
  const styleUrl = rudyVectorStyleUrl();
  if (!rudyOfflineBtn || !styleUrl || !window.vectorStyleApi) {
    return Promise.resolve();
  }
  return window.vectorStyleApi.getStylePackageStatus(styleUrl).then(function (st) {
    rudyOfflineArchiveUrl = st.archiveUrl || rudyOfflineArchiveUrl;
    rudyOfflineDownloaded = !!st.downloaded;
    if (rudyOfflineBusy) {
      return;
    }
    if (!st.downloaded) {
      setRudyBtnState('none');
      if (rudyOfflineStatusEl) {
        rudyOfflineStatusEl.textContent = '尚未下載';
      }
      if (rudyOfflineDeleteBtn) {
        rudyOfflineDeleteBtn.classList.add('hidden');
      }
      if (rudyOfflineDownloadBtn) {
        rudyOfflineDownloadBtn.textContent = '下載離線圖磚檔';
      }
      return;
    }
    // record 存在但 blob 損毀（0 bytes 或大小不符）：明確標示異常，
    // 讓使用者知道要重新下載（線上時 prepareStyle 也會背景下載自癒）
    if (st.blobOk === false) {
      setRudyBtnState('corrupt');
      if (rudyOfflineStatusEl) {
        rudyOfflineStatusEl.textContent = st.blobSize
          ? '封包資料異常（' + formatOfflineSize(st.blobSize) + '）· 請重新下載'
          : '封包資料異常（0 bytes）· 請重新下載';
      }
      if (rudyOfflineDeleteBtn) {
        rudyOfflineDeleteBtn.classList.remove('hidden');
      }
      if (rudyOfflineDownloadBtn) {
        rudyOfflineDownloadBtn.textContent = '重新下載';
      }
      return;
    }
    setRudyBtnState('downloaded');
    if (rudyOfflineStatusEl) {
      rudyOfflineStatusEl.textContent =
        '已下載 · ' + formatOfflineSize(st.size) + ' · ' + formatOfflineDate(st.updatedAt) + ' 更新';
    }
    if (rudyOfflineDeleteBtn) {
      rudyOfflineDeleteBtn.classList.remove('hidden');
    }
    if (rudyOfflineDownloadBtn) {
      rudyOfflineDownloadBtn.textContent = '檢查並更新';
    }
    // 背景確認新鮮度（只探測 1 byte，不下載），讓圓點能提示有新版
    if (typeof navigator === 'undefined' || navigator.onLine !== false) {
      window.vectorStyleApi.checkForUpdate(st.archiveUrl).then(function (chk) {
        if (rudyOfflineBusy || !rudyOfflineDownloaded) {
          return;
        }
        if (chk.state === 'stale') {
          setRudyBtnState('stale');
        } else if (chk.state === 'fresh') {
          setRudyBtnState('fresh');
        }
      }).catch(function () { /* 查不到就維持綠燈 */ });
    }
  }).catch(function () {
    // 狀態查不到（例如離線且無快取樣式）就維持目前圓點
  });
}

// iOS/Safari 在下載期間切換 App 或鎖螢幕會暫停頁面並中斷 fetch（桌面版不會），
// 離開頁面時提醒使用者回到本頁，回來時恢復下載中的狀態提示。
document.addEventListener('visibilitychange', function () {
  if (!rudyOfflineBusy || !rudyOfflineStatusEl) {
    return;
  }
  rudyOfflineStatusEl.textContent = document.visibilityState === 'visible'
    ? '下載中…（請保持頁面開啟，勿切換 App）'
    : '已離開頁面，下載可能中斷，請回到本頁繼續';
});

// 向量樣式套用失敗（例如離線且本地封包損毀）：不再只有 console.error，
// 改為明確提示並把底圖切回點陣魯地圖，避免畫面只剩紙色空白
document.addEventListener('vectorstyle:apply-failed', function (evt) {
  const detail = evt.detail || {};
  const layerId = detail.layerId;
  const select = layerId === 'bottom-1'
    ? document.getElementById('bottom-layer-1-select')
    : layerId === 'bottom-2' ? document.getElementById('bottom-layer-2-select') : null;
  if (select && select.value === 'rudy_vector') {
    select.value = 'rudy';
    select.dispatchEvent(new Event('change'));
    if (rudyOfflineStatusEl) {
      rudyOfflineStatusEl.textContent = '向量版無法套用（資料異常或離線），已切回點陣魯地圖';
    }
  }
});

// 儲存扣打不足的可操作提示（iOS Safari 每站 IndexedDB 預設僅約 50MB）
const RUDY_QUOTA_HELP =
  '儲存扣打不足（圖磚檔約 316MB）\n' +
  'iOS：設定 → Safari → 進階 → 網站資料 → 本站 → 增加儲存空間後重試';

function downloadRudyOffline(archiveUrl) {
  setRudyBusy(true);
  setRudyProgress(0, null);
  if (rudyOfflineStatusEl) {
    rudyOfflineStatusEl.textContent = '下載中…（請保持頁面開啟，勿切換 App）';
  }
  const onProgress = function (received, total) {
    setRudyProgress(received, total);
  };
  const promise = archiveUrl
    ? window.vectorStyleApi.downloadPackage(archiveUrl, onProgress)
    : window.vectorStyleApi.downloadForStyle(rudyVectorStyleUrl(), onProgress);
  return promise.then(function (st) {
    // 下載 100% 後，串流寫入已完成大部分，這裡只剩驗證 + 寫 meta（秒級）
    if (rudyOfflineStatusEl) {
      rudyOfflineStatusEl.textContent = '正在完成…';
    }
    setRudyBusy(false);
    if (rudyOfflineStatusEl) {
      rudyOfflineStatusEl.textContent = '下載完成 ✓';
    }
    if (st && st.storageWarning) {
      // 空間緊張但下載成功：在進度列顯示一次性警告（refreshRudyOfflineBtn
      // 只改 status、不碰進度列），幾秒後自動收起
      if (rudyOfflineProgressRow) {
        rudyOfflineProgressRow.classList.remove('hidden');
      }
      if (rudyOfflineProgressText) {
        rudyOfflineProgressText.textContent = '⚠ ' + st.storageWarning;
      }
      setTimeout(clearRudyProgress, 8000);
    } else {
      clearRudyProgress();
    }
    return refreshRudyOfflineBtn();
  }, function (err) {
    setRudyBusy(false);
    clearRudyProgress();
    const isQuota = !!(err && (err.quotaError ||
      err.name === 'QuotaExceededError' || err.code === 22));
    if (rudyOfflineStatusEl) {
      rudyOfflineStatusEl.textContent = isQuota ? RUDY_QUOTA_HELP : '下載失敗，請重試';
    }
    console.error('[twmap4] 魯地圖向量版離線封包下載失敗', err);
    // 失敗時不呼叫 refreshRudyOfflineBtn，避免錯誤訊息被覆蓋
  });
}

function openRudyOfflineSheet() {
  if (!rudyOfflineSheet) {
    return;
  }
  rudyOfflineSheet.classList.remove('hidden');
  refreshRudyOfflineBtn();
}

function closeRudyOfflineSheet() {
  if (rudyOfflineSheet) {
    rudyOfflineSheet.classList.add('hidden');
  }
}

if (rudyOfflineBtn) {
  rudyOfflineBtn.addEventListener('click', openRudyOfflineSheet);
  if (rudyOfflineCloseBtn) {
    rudyOfflineCloseBtn.addEventListener('click', closeRudyOfflineSheet);
  }
  if (rudyOfflineBackdrop) {
    rudyOfflineBackdrop.addEventListener('click', closeRudyOfflineSheet);
  }
  document.addEventListener('keydown', function (e) {
    if (e.key === 'Escape') {
      closeRudyOfflineSheet();
    }
  });

  if (rudyOfflineDownloadBtn) {
    rudyOfflineDownloadBtn.addEventListener('click', function () {
      if (rudyOfflineBusy || !window.vectorStyleApi) {
        return;
      }
      const styleUrl = rudyVectorStyleUrl();
      if (!styleUrl) {
        return;
      }
      setRudyBusy(true);
      if (rudyOfflineStatusEl) {
        rudyOfflineStatusEl.textContent = '檢查中…';
      }
      window.vectorStyleApi.getStylePackageStatus(styleUrl).then(function (st) {
        rudyOfflineArchiveUrl = st.archiveUrl || rudyOfflineArchiveUrl;
        rudyOfflineDownloaded = !!st.downloaded;
        if (!st.downloaded) {
          setRudyBusy(false);
          return downloadRudyOffline(null);
        }
        return window.vectorStyleApi.checkForUpdate(st.archiveUrl).then(function (chk) {
          if (chk.state === 'fresh') {
            setRudyBusy(false);
            setRudyBtnState('fresh');
            if (rudyOfflineStatusEl) {
              rudyOfflineStatusEl.textContent = '已是最新版本 ✓';
            }
            return;
          }
          if (chk.state === 'stale') {
            setRudyBusy(false);
            setRudyBtnState('stale');
            return downloadRudyOffline(chk.archiveUrl);
          }
          setRudyBusy(false);
          if (rudyOfflineStatusEl) {
            rudyOfflineStatusEl.textContent = '無法檢查遠端版本，維持目前圖磚檔';
          }
        });
      }).catch(function () {
        setRudyBusy(false);
        if (rudyOfflineStatusEl) {
          rudyOfflineStatusEl.textContent = '檢查失敗，請重試';
        }
        refreshRudyOfflineBtn();
      });
    });
  }

  if (rudyOfflineDeleteBtn) {
    rudyOfflineDeleteBtn.addEventListener('click', function () {
      if (rudyOfflineBusy || !window.vectorStyleApi) {
        return;
      }
      if (!window.confirm('刪除魯地圖向量版離線圖磚檔？（約 330MB）')) {
        return;
      }
      const doClear = function (archiveUrl) {
        if (!archiveUrl) {
          return;
        }
        setRudyBusy(true);
        window.vectorStyleApi.clearPackage(archiveUrl).then(function () {
          setRudyBusy(false);
          rudyOfflineDownloaded = false;
          setRudyBtnState('none');
          if (rudyOfflineStatusEl) {
            rudyOfflineStatusEl.textContent = '尚未下載';
          }
          rudyOfflineDeleteBtn.classList.add('hidden');
          if (rudyOfflineDownloadBtn) {
            rudyOfflineDownloadBtn.textContent = '下載離線圖磚檔';
          }
          // 如果目前選的是向量版，重新套用樣式以從網路載入（本地資料已刪）
          const bottom1Select = document.getElementById('bottom-layer-1-select');
          if (bottom1Select && bottom1Select.value === 'rudy_vector') {
            const layer = mapApi.getLayerInstance && mapApi.getLayerInstance('bottom-1');
            if (layer && window.vectorStyleApi) {
              window.vectorStyleApi.applyTo(layer, rudyVectorStyleUrl()).catch(function (err) {
                console.error('[app] 刪除離線包後重新載入向量版失敗', err);
              });
            }
          }
        }).catch(function () {
          setRudyBusy(false);
        });
      };
      if (rudyOfflineArchiveUrl) {
        doClear(rudyOfflineArchiveUrl);
      } else {
        window.vectorStyleApi.getStylePackageStatus(rudyVectorStyleUrl()).then(function (st) {
          doClear(st.archiveUrl);
        });
      }
    });
  }

  for (const selectId of ['bottom-layer-1-select', 'bottom-layer-2-select']) {
    const sel = document.getElementById(selectId);
    if (sel) {
      sel.addEventListener('change', refreshRudyOfflineBtn);
    }
  }
  refreshRudyOfflineBtn();
}

function bindLayerOpacity(inputId, layerId) {
  const input = document.getElementById(inputId);
  input.addEventListener('input', function () {
    mapApi.setLayerOpacity(layerId, parseFloat(this.value));
  });
}

bindLayerOpacity('bottom-layer-2-opacity', 'bottom-2');

function populateSearchDatalist() {
  const datalist = document.getElementById('search-datalist');
  if (!datalist) {
    return;
  }
  datalist.textContent = '';
  const seen = new Set();
  for (const poi of poiIndex) {
    if (seen.has(poi.name)) {
      continue;
    }
    seen.add(poi.name);
    const option = document.createElement('option');
    option.value = poi.name;
    datalist.appendChild(option);
  }
}

function resolvePoi(query) {
  const q = String(query || '').trim();
  if (!q) {
    return null;
  }
  for (const poi of poiIndex) {
    if (poi.name === q || poi.alias === q) {
      return poi;
    }
  }
  const lower = q.toLowerCase();
  for (const poi of poiIndex) {
    if (poi.name && poi.name.toLowerCase() === lower) {
      return poi;
    }
    if (poi.alias && poi.alias.toLowerCase() === lower) {
      return poi;
    }
  }
  return null;
}

const gotoBtn = document.getElementById('goto');

function parseCoordinateInput(query) {
  // cadastral meter / jia
  const cm = query.match(/^cm:\s*(-?\d+\.?\d*)\s*,\s*(-?\d+\.?\d+)$/i);
  const cj = query.match(/^cj:\s*(-?\d+\.?\d*)\s*,\s*(-?\d+\.?\d+)$/i);

  // TWD97 TM2 with slash: X/Y
  const postw97 = query.match(/^([-\d]+)\s*\/\s*([-\d]+)$/);
  // WGS84 lat,lon with decimals: lat,lon or lat lon
  const posxy = query.match(/^(-?\d+\.?\d*)\s*[, ]\s*(-?\d+\.\d+)$/);
  // TWD67 TM2 integers only with comma/space: X,Y
  const postw67 = query.match(/^(-?\d+)\s*[, ]\s*(-?\d+)$/);

  if (cm) {
    return twProjections.twd672lonlat(twProjections.cad2twd67(cm[1], cm[2], 'm')[0], twProjections.cad2twd67(cm[1], cm[2], 'm')[1], 0);
  }
  if (cj) {
    return twProjections.twd672lonlat(twProjections.cad2twd67(cj[1], cj[2], 'j')[0], twProjections.cad2twd67(cj[1], cj[2], 'j')[1], 0);
  }
  if (postw97) {
    return twProjections.twd972lonlat(postw97[1], postw97[2], 0);
  }
  if (posxy) {
    // lat,lon order
    return { x: parseFloat(posxy[2]), y: parseFloat(posxy[1]) };
  }
  if (postw67) {
    return twProjections.twd672lonlat(postw67[1], postw67[2], 0);
  }
  return null;
}

gotoBtn.addEventListener('click', function () {
  const query = document.getElementById('tags').value.trim();
  if (!query) {
    return;
  }

  const coord = parseCoordinateInput(query);
  if (coord) {
    const p = twProjections.isTaiwan(coord.y, coord.x);
    if (p === 0) {
      console.warn('not in Taiwan/Penghu range');
    } else {
      mapApi.setView([coord.x, coord.y], 14);
      showLocationInfo(coord.x, coord.y);
    }
    return;
  }

  const poi = resolvePoi(query);
  if (poi) {
    mapApi.setView([poi.lon, poi.lat], 14);
    if (poi.id && typeof loadPointDetails === 'function') {
      loadPointDetails(poi.id, poi.lon, poi.lat);
    }
    return;
  }

  if (typeof showmeerkat === 'function' && window.appConfig.poisearch_url) {
    showmeerkat(window.appConfig.poisearch_url + '?name=' + encodeURIComponent(query), { width: 600 });
  }
});

document.getElementById('tags').addEventListener('keydown', function (e) {
  if (e.key === 'Enter' && this.value.trim()) {
    e.preventDefault();
    gotoBtn.click();
  }
});

var shapeDrawInstance = new ShapeDraw4({
  mapApi: mapApi,
  selectionLayer: selectionLayer,
  selectionLayerId: selectionLayerId,
  drawTypeBtns: document.querySelectorAll('#draw-type .draw-type-toggle'),
  deleteBtn: document.getElementById('shape-delete-btn'),
  clearBtn: document.getElementById('shape-clear-btn'),
  infoBtn: document.getElementById('shape-info-btn')
});

areaselectInstance = new AreaSelect({
  mapApi: mapApi,
  layer: areaselectLayer,
  paramsEl: document.getElementById('params'),
  getGate: function () {
    if (mapApi.shapeDrawActive) {
      return true;
    }
    if (mapApi.lastShapeDrawnTime && Date.now() - mapApi.lastShapeDrawnTime < 500) {
      return true;
    }
    if (Date.now() - lastFeatureClickTime < 500) {
      return true;
    }
    if (!areaSelectEnabled) {
      return true;
    }
    return false;
  }
});

const gridSelect = document.getElementById('grid-select');
if (gridSelect) {
  const redrawGrid = function () {
    showGrid(gridSelect.value);
  };
  gridSelect.addEventListener('change', redrawGrid);
  map.on('moveend', redrawGrid);
  map.on('change:size', redrawGrid);
  setTimeout(redrawGrid, 0);
}

const rainfallSelect = document.getElementById('rainfall-select');
if (rainfallSelect) {
  rainfallSelect.addEventListener('change', function () {
    showCWBRainfall(this.value);
  });
  showCWBRainfall(rainfallSelect.value);
}

const coverageSelect = document.getElementById('coverage-select');
if (coverageSelect) {
  coverageSelect.addEventListener('change', function () {
    coverage_overlay(this.value);
  });
}

const VIEW_STORAGE_KEY = 'twmap4_view';

function saveCurrentView() {
  try {
    const center = ol.proj.toLonLat(map.getView().getCenter());
    const zoom = map.getView().getZoom();
    localStorage.setItem(VIEW_STORAGE_KEY, JSON.stringify({
      lon: center[0],
      lat: center[1],
      zoom: zoom,
      m1: document.getElementById('bottom-layer-1-select').value,
      m2: document.getElementById('bottom-layer-2-select').value,
      opacity: document.getElementById('bottom-layer-2-opacity').value,
      m3: document.getElementById('road-layer-select').value,
      track: document.getElementById('track-toggle-btn').classList.contains('active') ? '1' : '0',
      label: document.getElementById('marker-label-toggle-btn').classList.contains('active') ? '1' : '0',
      rain: document.getElementById('rainfall-select').value,
      mcover: document.getElementById('coverage-select').value,
      grid: document.getElementById('grid-select').value,
      poifilter: Array.from(markerFilterState).join(',')
    }));
  } catch (e) {
    // localStorage unavailable
  }
}

map.on('moveend', saveCurrentView);

// Save UI state on control changes
var _saveTimer = null;
function debouncedSave() {
  if (_saveTimer) clearTimeout(_saveTimer);
  _saveTimer = setTimeout(saveCurrentView, 300);
}
['bottom-layer-1-select', 'bottom-layer-2-select', 'bottom-layer-2-opacity',
 'road-layer-select', 'rainfall-select', 'coverage-select', 'grid-select'
].forEach(function (id) {
  var el = document.getElementById(id);
  if (el) el.addEventListener('change', debouncedSave);
});
document.getElementById('bottom-layer-2-opacity').addEventListener('input', debouncedSave);
document.getElementById('track-toggle-btn').addEventListener('click', debouncedSave);
document.getElementById('marker-label-toggle-btn').addEventListener('click', debouncedSave);

function gotoLandmark() {
  if (!poiDataReady) {
    setTimeout(gotoLandmark, 250);
    return;
  }
  const names = (window.appConfig && window.appConfig.feature_locations) ||
    ["三角錐山", "南二子山北峰", "敷島山", "大檜山", "武陵山", "佐久間山", "錐錐谷", "丹錐山", "霧頭山", "出雲山", "西巴杜蘭", "公山", "大分山"];
  const name = names[Math.floor(Math.random() * names.length)];
  const poi = typeof resolvePoi === 'function' ? resolvePoi(name) : null;
  if (poi && Number.isFinite(poi.lon) && Number.isFinite(poi.lat)) {
    mapApi.setView([poi.lon, poi.lat], 14);
    if (poi.id && typeof loadPointDetails === 'function') {
      loadPointDetails(poi.id, poi.lon, poi.lat);
    }
  } else {
    mapApi.setView(window.appConfig.default_center, window.appConfig.default_zoom);
  }
}

function gotoFeatureLocation() {
  if (!mapApi || !mapApi.setView || !navigator.geolocation) {
    gotoLandmark();
    return;
  }
  let got = 0;
  const done = function () {
    if (got) {
      return;
    }
    got = 1;
    if (!mapApi.__geoApplied) {
      gotoLandmark();
    }
  };
  navigator.geolocation.getCurrentPosition(
    function (position) {
      got = 1;
      mapApi.__geoApplied = 1;
      mapApi.setView([position.coords.longitude, position.coords.latitude], 14);
    },
    done,
    { timeout: 4000, maximumAge: 60000 }
  );
  setTimeout(done, 5000);
}

let restoredView = null;
try {
  const saved = localStorage.getItem(VIEW_STORAGE_KEY);
  if (saved) {
    const data = JSON.parse(saved);
    if (data && Number.isFinite(data.lon) && Number.isFinite(data.lat) && Number.isFinite(data.zoom)) {
      restoredView = data;
    }
  }
} catch (e) {
  restoredView = null;
}

if (initialView.goto) {
  const isCoord = initialView.goto.match(/^[-\d.]+[,\s]\s*[-\d.]+$/);
  if (isCoord) {
    mapApi.setView(initialView.center, initialView.zoom);
    showLocationInfo(initialView.center[0], initialView.center[1]);
  } else {
    mapApi.setView(initialView.center, initialView.zoom);
    document.getElementById('tags').value = initialView.goto;
    function runGotoWhenReady() {
      if (poiDataReady) {
        gotoBtn.click();
      } else {
        setTimeout(runGotoWhenReady, 250);
      }
    }
    runGotoWhenReady();
  }
} else if (restoredView) {
  mapApi.setView([restoredView.lon, restoredView.lat], restoredView.zoom);
} else {
  gotoFeatureLocation();
}

// Restore UI state from URL params or localStorage (deferred until all scripts loaded)
window.addEventListener('load', function restoreURLState() {
  var hasURLParams = initialView.m1 || initialView.m2 || initialView.m3 || initialView.opacity ||
    initialView.track || initialView.label || initialView.rain || initialView.mcover ||
    initialView.grid || initialView.poifilter;
  var src = hasURLParams ? initialView : restoredView;
  if (!src) return;
  var s;
  s = document.getElementById('bottom-layer-1-select');
  if (src.m1 && s) { s.value = src.m1; s.dispatchEvent(new Event('change')); }
  s = document.getElementById('bottom-layer-2-select');
  if (src.m2 && s) { s.value = src.m2; s.dispatchEvent(new Event('change')); }
  s = document.getElementById('bottom-layer-2-opacity');
  if (src.opacity && s) { s.value = src.opacity; s.dispatchEvent(new Event('input')); }
  s = document.getElementById('road-layer-select');
  if (src.m3 && s) { s.value = src.m3; s.dispatchEvent(new Event('change')); }
  s = document.getElementById('track-toggle-btn');
  if (src.track !== null && src.track !== undefined && s) { if (s.classList.contains('active') !== (src.track === '1')) s.click(); }
  s = document.getElementById('marker-label-toggle-btn');
  if (src.label !== null && src.label !== undefined && s) { if (s.classList.contains('active') !== (src.label === '1')) s.click(); }
  s = document.getElementById('rainfall-select');
  if (src.rain && s) { s.value = src.rain; if (typeof showCWBRainfall === 'function') showCWBRainfall(src.rain); }
  s = document.getElementById('coverage-select');
  if (src.mcover && s) { s.value = src.mcover; if (typeof coverage_overlay === 'function') coverage_overlay(src.mcover); }
  s = document.getElementById('grid-select');
  if (src.grid && s) { s.value = src.grid; s.dispatchEvent(new Event('change')); }
  if (src.poifilter) {
    var types = src.poifilter.split(',');
    markerFilterState.clear();
    types.forEach(function (t) { markerFilterState.add(t); });
    document.querySelectorAll('.marker-filter-toggle').forEach(function (btn) {
      var vals = (btn.dataset.values || '').split(',');
      var active = vals.some(function (v) { return markerFilterState.has(v); });
      btn.classList.toggle('active', active);
      btn.classList.toggle('disable', !active);
    });
    if (typeof refreshMarkerFilterState === 'function') refreshMarkerFilterState();
    if (typeof syncMarkerLabelState === 'function') syncMarkerLabelState();
    if (typeof updateFilterAllBtn === 'function') updateFilterAllBtn();
  }
});

// Mobile toolbar: search expand/collapse
var searchIconBtn = document.getElementById('search-icon-btn');
var searchBox = document.getElementById('search-box');
if (searchIconBtn) {
  searchIconBtn.addEventListener('click', function () {
    searchBox.classList.toggle('expanded');
    if (searchBox.classList.contains('expanded')) {
      document.getElementById('tags').focus();
    }
  });
}
// Close search on ESC or click outside
document.addEventListener('keydown', function (e) {
  if (e.key === 'Escape' && searchBox && searchBox.classList.contains('expanded')) {
    searchBox.classList.remove('expanded');
  }
});
document.addEventListener('click', function (e) {
  if (searchBox && searchBox.classList.contains('expanded') && !searchBox.contains(e.target)) {
    searchBox.classList.remove('expanded');
  }
});

// Mobile toolbar: dots menu toggle
var mobileMenuBtn = document.getElementById('mobile-menu-btn');
var toolbarRight = document.getElementById('toolbar-right');
if (mobileMenuBtn) {
  mobileMenuBtn.addEventListener('click', function (e) {
    e.stopPropagation();
    toolbarRight.classList.toggle('open');
  });
  toolbarRight.addEventListener('click', function (e) {
    e.stopPropagation();
  });
  document.addEventListener('click', function () {
    toolbarRight.classList.remove('open');
  });
}

const fullscreenBtn = document.getElementById('fullscreen-btn');
if (fullscreenBtn) {
  fullscreenBtn.addEventListener('click', function () {
    if (!document.fullscreenElement) {
      document.documentElement.requestFullscreen().catch(function () {});
    } else {
      document.exitFullscreen();
    }
  });
  document.addEventListener('fullscreenchange', function () {
    var img = fullscreenBtn.querySelector('img');
    if (img) {
      img.src = document.fullscreenElement ? 'icon/fullscreen-exit.svg' : 'icon/fullscreen-enter.svg';
    }
  });
}

// Compass control — canvas-based, needle rotates with map
var compassEl = document.createElement('div');
compassEl.id = 'compass-btn';
compassEl.title = '回到北方';
var compassCanvas = document.createElement('canvas');
compassCanvas.width = compassCanvas.height = 32;
compassEl.appendChild(compassCanvas);
var compassCtx = compassCanvas.getContext('2d');
var compassR = 16;

function drawCompass(rot) {
  compassCtx.clearRect(0, 0, 32, 32);
  compassCtx.save();
  compassCtx.translate(compassR, compassR);
  compassCtx.rotate(rot);
  // North needle (red)
  compassCtx.fillStyle = '#dc2626';
  compassCtx.beginPath();
  compassCtx.moveTo(0, -compassR + 3);
  compassCtx.lineTo(-4, 0);
  compassCtx.lineTo(4, 0);
  compassCtx.closePath();
  compassCtx.fill();
  // South needle (gray)
  compassCtx.fillStyle = '#94a3b8';
  compassCtx.beginPath();
  compassCtx.moveTo(0, compassR - 3);
  compassCtx.lineTo(-4, 0);
  compassCtx.lineTo(4, 0);
  compassCtx.closePath();
  compassCtx.fill();
  // Center dot
  compassCtx.fillStyle = '#fff';
  compassCtx.beginPath();
  compassCtx.arc(0, 0, 2.5, 0, Math.PI * 2);
  compassCtx.fill();
  compassCtx.strokeStyle = '#334155';
  compassCtx.lineWidth = 1;
  compassCtx.stroke();
  compassCtx.restore();
}

drawCompass(0);
compassEl.addEventListener('click', function () {
  map.getView().animate({ rotation: 0, duration: 250 });
});
map.getView().on('change:rotation', function () {
  drawCompass(map.getView().getRotation());
});
document.getElementById('map').appendChild(compassEl);

const geolocateBtn = document.getElementById('geolocate-btn');
if (geolocateBtn) {
  geolocateBtn.addEventListener('click', function () {
    if (!mapApi || !mapApi.setView || !navigator.geolocation) {
      console.warn('geolocation unavailable');
      return;
    }
    navigator.geolocation.getCurrentPosition(
      function (position) {
        mapApi.setView([position.coords.longitude, position.coords.latitude], 14);
      },
      function (err) {
        console.warn('geolocation failed:', err && err.message ? err.message : err);
      },
      { timeout: 8000, maximumAge: 60000 }
    );
  });
}

if (typeof login_role === 'undefined') var login_role = 0;
function toggle_user_role(cur_role) {
  login_role = cur_role || 0;
  var aboutBtn = document.getElementById('about-btn');
  if (!aboutBtn) return;
  var icon = aboutBtn.querySelector('.navbar-icon');
  var text = aboutBtn.querySelector('.navbar-text');
  if (!icon || !text) return;
  if (login_role == 1) {
    if (!aboutBtn.querySelector('.user-icon')) {
      var img = document.createElement('img');
      img.src = 'icon/user.svg';
      img.width = 14;
      img.height = 14;
      img.className = 'user-icon';
      img.style.cssText = 'margin-right:3px;vertical-align:middle;';
      aboutBtn.insertBefore(img, icon);
    }
  } else {
    var existing = aboutBtn.querySelector('.user-icon');
    if (existing) existing.remove();
  }
}
if (login_role == 1) toggle_user_role(login_role);

document.addEventListener('keydown', function (e) {
  if (e.key === 'Escape') {
    if (pointPopup && !pointPopup.classList.contains('hidden')) {
      closePointPopup();
    } else if (typeof closeMeerkat === 'function') {
      var meerkatWrap = document.getElementById('meerkat-wrap');
      if (meerkatWrap && !meerkatWrap.classList.contains('hidden')) {
        closeMeerkat();
      }
    }
  }
});

window.addEventListener('load', function () {
  var splash = document.getElementById('splash-screen');
  if (splash) {
    splash.classList.add('fade-out');
    setTimeout(function () { splash.remove(); }, 700);
  }
});
