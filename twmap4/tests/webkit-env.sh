# WebKit（無 root 環境）啟動用環境變數
#
# 本機沒有 sudo，Playwright 的 WebKit 缺系統 lib，改用
#   apt-get download + dpkg -x 解到 /tmp/opencode/pwdeps/root
# 再用 LD_LIBRARY_PATH 補上；EGL vendor JSON 用 EGL_VENDOR_LIBRARY_DIRS 指過去。
#
# 用法：  source tests/webkit-env.sh && node tests/repro-vector-blank.js webkit online
#
# 重建方式見 tests/README.md

_PW_ROOT="${PW_DEPS_ROOT:-/tmp/opencode/pwdeps/root}"

if [ -d "$_PW_ROOT" ]; then
  export LD_LIBRARY_PATH="$(find "$_PW_ROOT" -type d \( -path '*/usr/lib*' -o -path '*/lib/*' \) | tr '\n' ':')${LD_LIBRARY_PATH:+:$LD_LIBRARY_PATH}"
  # 本機 glvnd 讀的是 __EGL_VENDOR_LIBRARY_DIRS（雙底線），兩個都設保險
  export EGL_VENDOR_LIBRARY_DIRS="$_PW_ROOT/usr/share/glvnd/egl_vendor.d:$_PW_ROOT/etc/glvnd/egl_vendor.d:/usr/share/glvnd/egl_vendor.d:/etc/glvnd/egl_vendor.d"
  export __EGL_VENDOR_LIBRARY_DIRS="$EGL_VENDOR_LIBRARY_DIRS"
  export WEBKIT_DISABLE_DMABUF_RENDERER=1
  # libsoup-3 的 TLS 要靠 GIO 的 GnuTLS 後端（系統沒裝 libglib-networking，
  # 已解到 root，與系統 dconf 模組合併成一個 modules 目錄）
  export GIO_MODULE_DIR="${GIO_MODULE_DIR:-/tmp/opencode/pwdeps/giomodules}"
fi

# playwright 套件（本地副本，已略過 ldconfig -p 的 dlopen 檢查，見 README）
export NODE_PATH="/tmp/opencode/pw/node_modules${NODE_PATH:+:$NODE_PATH}"

unset _PW_ROOT
