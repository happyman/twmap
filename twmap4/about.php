<?php
session_start(['read_and_close' => true]);
require_once(__DIR__ . "/lib/functions.inc.php");
require_once(__DIR__ . "/config.inc.php");
list($st, $info) = login_info();

if ($st === false) {
  $greetings = "歡迎光臨";
  $login_link = sprintf(
    '<a href="%s" target="_top">登入</a>',
    $CONFIG['site_twmap_html_root'] . "main.php?return=twmap3"
  );
  $role_text = "";
} else {
  $greetings = sprintf(
    "歡迎 %s <img src='%s' title='uid=%d' style='height:20px;vertical-align:middle;' />",
    $info['user_nickname'], $info['user_icon'], $_SESSION['uid']
  );
  $login_link = sprintf(
    '<a href="%s" target="_top">登出</a>',
    $CONFIG['site_twmap_html_root'] . "logout.php?return=twmap3"
  );
  if (is_admin()) {
    $role_text = sprintf("管理者 (%d) (%s)", $_SESSION['uid'], php_uname('n'));
  } else {
    $role_text = sprintf("使用者 (%d)", $_SESSION['uid']);
  }
}

$ver = @trim(file_get_contents(__DIR__ . '/VERSION'));
$login_role = ($st === true) ? 1 : 0;
?>
<!DOCTYPE html>
<html lang="zh-Hant">
<head>
  <meta charset="UTF-8">
  <meta name="apple-mobile-web-app-capable" content="yes">
  <title>關於地圖瀏覽器 v<?= $ver ?></title>
  <style>
    body { font-family: Arial, "Microsoft JhengHei", sans-serif; max-width: 600px; margin: 2rem auto; line-height: 1.6; color: #0f172a; }
    h2 { text-align: center; }
    .user-bar { text-align: right; font-size: 13px; margin-bottom: 0.5rem; }
    .user-bar a { color: #0369a1; text-decoration: none; }
    .user-bar a:hover { text-decoration: underline; }
    .role { color: #475569; font-size: 12px; }
    .instructions { margin: 1rem 0; padding: 1rem; background: #f3f4f6; border-radius: 6px; }
    .instructions li { margin-bottom: 0.5rem; }
  </style>
  <script>
    var login_role = <?= $login_role ?>;
    <?php if ($st === true): ?>
    var login_uid = <?= $_SESSION['uid'] ?>;
    <?php endif; ?>
    document.addEventListener('DOMContentLoaded', function () {
      if (window.parent && window.parent !== window && typeof window.parent.toggle_user_role === 'function') {
        window.parent.toggle_user_role(login_role);
      }
    });
  </script>
</head>
<body>
  <div class="user-bar">
    <?php echo $login_link;
    if ($role_text): ?>
      <span class="role"><?= $role_text ?></span>
    <?php endif; ?>
  </div>

  <h2><?= $greetings ?></h2>

  <div class="instructions">
    <strong>功能說明：</strong>
    <ul>
      <li>產生地圖參數：
	  參數中有 mode=picker 或按下上方列 "出圖" 之後，左鍵點選會產生圖框，按下「產生」按鈕可將參數送往地圖產生器。
          於選框中按下右鍵，可匯出範圍內點位。</li>
      <li>搜尋山頭、地標或座標：輸入關鍵字後點「到」或按 Enter</li>
       <ul><li>lat,lng :緯度,緯度 (用小數點方式)
                                <li>TWD67 TM2座標  : x,y
                                <li>TWD97 TM2座標  : x/y
                                <li>地籍座標(間): cj: x.x,y.y
                                <li>地籍座標(公尺) cm: x.x,y.y
        </ul>
      <li>行跡下載：於行跡處按下右鍵，可下載或展示該行跡。</li>
      <li>測量形狀：使用繪圖工具（多邊形/圓形/線段/矩形）繪製後，可測量長度面積</li>
      <li>兩點測量：於A點位選單選取起點，再於B點位選終點，顯示距離/方向角</li>
      <li>GPX展示：可拖曳 GPX 檔案到地圖上顯示</li>
      <?php if ($st === true): ?>
        <li>上載行跡：<a href="<?= $CONFIG['site_twmap_html_root'] ?>api/uploadpage.php">上載 GPX</a></li>
      <?php else: ?>
      <li>上載行跡：需登入後方可使用</li>
      <?php endif; ?>
      <li>離線瀏覽魯地圖: 下載整包<a href='https://rudymap.tw/developers#web-pmtiles' target=_blank>魯地圖 pmtiles</a> 檔可於離現時使用 "魯地圖 向量版".
    </ul>

    <strong>軟體資訊：</strong>
    <ul>
      <li>使用 OpenLayers 10.3.1 + OpenStreetMap 、各式魯地圖圖層 + 台灣歷史百年地圖 + NLSC 等圖層</li>
      <li>版本：v<?= $ver ?></li> 從 v4.0 開始, AI 代理 kicks in.
      <?php if ($st === true): ?>
        <li>使用者 ID：<?= $_SESSION['uid'] ?></li>
      <?php endif; ?>
    </ul>
  </div>
</body>
</html>
