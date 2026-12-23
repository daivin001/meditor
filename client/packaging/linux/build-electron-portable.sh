#!/bin/sh
# MEditor Linux Electron 免安装包组装（容器内运行）：
#   Electron 44 运行时（electron-linux-x64.zip 解到包根——Electron 自动发现
#   resources/app/ 作为应用）+ 壳（main/preload + 执行器三件 + upgrade.sh）
#   + 前端 dist（index.html 相对路径改写 + assets/ 整目录）
# 用法：sh /work/src/packaging/linux/build-electron-portable.sh
# 前置：/work/src/electron-linux/electron-linux-x64.zip 已下载；
#       /work/src/dist 已构建（宿主 npm run build 的 vite 产物）；
#       /work/out 为产物目录（release-artifacts/linux）。
set -e
# 版本单源：全量包版本 = electron app 包的 version 字段（与增量链最新版本同步维护，
# 见打包 skill 规则①）；PACK/产物名/使用说明全部从它派生，杜绝硬编码漂移；
# 并与 Tauri 侧 tauri.conf.json 的 version 互检——不一致即中止（Windows/Linux 产物版本必须一致）。
APP_VER=$(python3 -c "import json;print(json.load(open('/work/src/electron-linux/app/package.json'))['version'])")
TAURI_VER=$(python3 -c "import json;print(json.load(open('/work/src/src-tauri/tauri.conf.json'))['version'])")
if [ "$APP_VER" != "$TAURI_VER" ]; then
  echo "FATAL: 全量包版本不一致——electron app package.json=$APP_VER vs tauri.conf.json=$TAURI_VER（三处必须同步，见打包 skill 规则①）" >&2
  exit 1
fi
PACK=/tmp/MEditor-$APP_VER-linux-x64
APP=/work/src/electron-linux/app

# 壳脚本 CRLF 复检（Windows 工作区改写后可能回潮——麒麟 dash 对 CRLF 报
# `set: Illegal option -`，执行器直接不跑；.gitattributes 的 eol=lf 只管 checkout）。
# 注意：CR 字节必须经 printf 生成——POSIX grep 的 `\r` 是字面 r、dash 不认 $'\r'，
# 两种写法都会把含 "$rel" 的行误判成 CRLF（假阳性）。
CR=$(printf '\r')
for sh_file in "$APP/autoupdate.sh" "$APP/upgrade.sh"; do
  if grep -q "$CR" "$sh_file" 2>/dev/null; then
    echo "FATAL: $sh_file 含 CRLF 行尾——先归一为 LF 再打包（麒麟 dash 起不来）" >&2
    exit 1
  fi
done

rm -rf "$PACK" "/work/out/MEditor-$APP_VER-linux-x64-electron.tar.gz"
mkdir -p "$PACK"

# 1) Electron 运行时（python zipfile 解压保目录结构，exec 位显式补）
python3 - "$PACK" <<'PYEOF'
import sys
import zipfile
with zipfile.ZipFile('/work/src/electron-linux/electron-linux-x64.zip') as z:
    z.extractall(sys.argv[1])
PYEOF
chmod +x "$PACK/electron" "$PACK/chrome-sandbox" "$PACK/chrome_crashpad_handler" 2>/dev/null || true

# 2) 应用：main/preload + package.json + 前端 dist（index.html + assets/）
#    vite 默认 base '/' 的绝对引用改写为相对（Electron loadFile file:// 下可用）
#    执行器三件（TCB）：autoupdate.sh / update-verify.mjs / update-pubkey.pem——
#    增量包全部拒装的根基，缺一不可；upgrade.sh 为安装根级手动升级入口
mkdir -p "$PACK/resources/app"
for required in main.js preload.js package.json autoupdate.sh update-verify.mjs update-pubkey.pem; do
  if [ ! -f "$APP/$required" ]; then
    echo "FATAL: 壳文件缺失 $APP/$required" >&2
    exit 1
  fi
  cp "$APP/$required" "$PACK/resources/app/"
done
if [ ! -s "$PACK/resources/app/update-pubkey.pem" ]; then
  echo "FATAL: update-pubkey.pem 缺失/空——先 node packaging/update-keygen.mjs 生成密钥对" >&2
  exit 1
fi
chmod +x "$PACK/resources/app/autoupdate.sh"
if [ -f "$APP/upgrade.sh" ]; then
  cp "$APP/upgrade.sh" "$PACK/upgrade.sh"
  chmod +x "$PACK/upgrade.sh"
else
  echo "FATAL: $APP/upgrade.sh 缺失（手动升级入口必须随全量包安装）" >&2
  exit 1
fi
# 图标：优先 256px，回退 128px（任务栏/桌面/托盘同一份源）
if [ -f /work/src/src-tauri/icons/128x128.png ]; then
  cp /work/src/src-tauri/icons/128x128.png "$PACK/resources/app/icon.png"
elif [ -f /work/src/src-tauri/icons/icon.png ]; then
  cp /work/src/src-tauri/icons/icon.png "$PACK/resources/app/icon.png"
else
  echo "FATAL: src-tauri/icons 下无图标可用" >&2
  exit 1
fi
# 只放 assets：入口只有 resources/app/index.html 一份（dist/index.html 是 vite 原始
# 产物、绝对引用不可用，历史上白占空间还让排障误以为「外层 index 没更新」）
if [ ! -f /work/src/dist/index.html ] || [ ! -d /work/src/dist/assets ]; then
  echo "FATAL: /work/src/dist 不完整（先在宿主 npm run build）" >&2
  exit 1
fi
mkdir -p "$PACK/resources/app/dist/assets"
cp -r /work/src/dist/assets/. "$PACK/resources/app/dist/assets/"
cp /work/src/dist/index.html "$PACK/resources/app/index.html"
sed -i 's|src="/assets/|src="./dist/assets/|g; s|href="/assets/|href="./dist/assets/|g' "$PACK/resources/app/index.html"
# 改写复核：包内入口不得再引用绝对路径资产（漏改 = 白屏，2026-11-29 同款坑）
if grep -q 'src="/assets/\|href="/assets/' "$PACK/resources/app/index.html"; then
  echo "FATAL: index.html 相对路径改写失败——包内仍有 /assets/ 绝对引用" >&2
  exit 1
fi

cat > "$PACK/使用说明.txt" <<TXT
MEditor — 免安装版（Linux x86_64，适配银河麒麟 V10 / UOS 等国产桌面）

【首次启动（只做一次）】
1. 把 MEditor-${APP_VER}-linux-x64 整个文件夹解压到你的家目录（或任意你有写权限的位置）；
2. 打开终端，进入该文件夹：
     chmod +x meditor.sh electron
     ./meditor.sh
   首启会自动完成桌面集成：
     · 桌面出现「MEditor」图标（双击即启动，.md 文件默认用它打开）；
     · 应用菜单注册（开始菜单搜索「MEditor」）。
3. 「打开」按钮 / Ctrl+O 选一个 .md 文件即可编辑；关窗自动暂存未保存内容，
   下次启动原样恢复（记事本式会话）。

【以后启动】
双击桌面「MEditor」图标，或开始菜单里的 MEditor。
（不必再双击 meditor.sh——脚本文件管理器会弹「选择打开方式」，
 这是文件管理器对 .sh 的默认行为，桌面图标不走这条路。）

【升级（出新版本时）】
方式一（推荐）：把新的升级包（*.tar.gz）放进本目录的 updates/ 子文件夹，
  然后正常重启应用——应用会自动换装并重启（升级包用完自动删除）。
方式二（手动）：终端进入本目录执行：
     sh upgrade.sh <升级包路径>
  或把升级包放进 updates/ 后直接执行：
     sh upgrade.sh
  升级包必须带清单与 ed25519 签名（packaging/make-update.mjs 出包），
  未签名/签名不符/序号不高于已装版本的包一律拒绝换装、原样保留；
  换装中途失败整体回滚，日志在 updates/update-error.log。

【说明】
- 无需管理员权限、不写系统目录；会话/主题/设置保存在 ~/.local/share/MEditor/；
- 桌面图标/菜单项都写在用户目录（~/.local/share），移动包目录后重新启动一次
  即自动刷新路径；包被删除则桌面图标自然失效（无副作用）；
- 再次启动程序会唤出主窗口（单实例，重复开不会双开）；
- .md / .markdown / .mdx 文件关联在首启自动注册（桌面双击直接打开）；
- 系统为 Linux x86_64、glibc >= 2.31 即可运行（Electron 自带 Chromium，
  不依赖 webkit2gtk；国产平台已内置「关沙箱 + 关硬件加速」兜底）。
TXT

# 3) 启动器（桌面集成：desktop .desktop 入口缺才建（尊重手动删除）、applications
#    条目每次刷新（跟随包移动）、图标装 hicolor、.md 文件关联）
cat > "$PACK/meditor.sh" <<'SCRIPT'
#!/bin/sh
DIR="$(cd "$(dirname "$0")" && pwd)"
# 免安装形态无 setuid 依赖：家目录常挂 nosuid（无管理员机器的常态），
# chrome-sandbox setuid 兜底必然失效——Electron 官方沙箱停用开关无条件打开
export ELECTRON_DISABLE_SANDBOX=1

# ---- 桌面集成：启动器在 Electron 之前跑（shell 环境必达、不依赖壳健康），
# 幂等 best-effort——任何失败不阻断启动。
ensure_desktop_entry() {
  HOME_DIR="${HOME:-$(cd ~ 2>/dev/null && pwd)}"
  [ -z "$HOME_DIR" ] && return 0
  XDG_DATA="${XDG_DATA_HOME:-$HOME_DIR/.local/share}"
  XDG_CONFIG="${XDG_CONFIG_HOME:-$HOME_DIR/.config}"
  # 桌面目录解析：user-dirs.dirs 优先，回退 ~/桌面、~/Desktop
  DESKTOP_DIR=""
  if [ -f "$XDG_CONFIG/user-dirs.dirs" ]; then
    XDD=$(sed -n 's/^XDG_DESKTOP_DIR="\?\$HOME\/\([^"]*\)"\?$/\1/p' "$XDG_CONFIG/user-dirs.dirs" 2>/dev/null | head -1)
    [ -n "$XDD" ] && DESKTOP_DIR="$HOME_DIR/$XDD"
  fi
  if [ -z "$DESKTOP_DIR" ] && [ -d "$HOME_DIR/桌面" ]; then
    DESKTOP_DIR="$HOME_DIR/桌面"
  fi
  if [ -z "$DESKTOP_DIR" ]; then
    DESKTOP_DIR="$HOME_DIR/Desktop"
  fi
  ICON_SRC="$DIR/resources/app/icon.png"
  [ -f "$ICON_SRC" ] || return 0
  # 图标入 hicolor（每次刷新跟随包）
  mkdir -p "$XDG_DATA/icons/hicolor/128x128/apps" "$XDG_DATA/icons/hicolor/256x256/apps" 2>/dev/null
  cp -f "$ICON_SRC" "$XDG_DATA/icons/hicolor/128x128/apps/meditor.png" 2>/dev/null
  cp -f "$ICON_SRC" "$XDG_DATA/icons/hicolor/256x256/apps/meditor.png" 2>/dev/null
  # .desktop 正文（Exec=启动器绝对路径，带空格路径按 freedesktop Exec 规则双引号包裹；
  # MimeType 注册 .md 关联——桌面双击 .md 直接进编辑器）
  ENTRY_BODY='[Desktop Entry]
Type=Application
Version=1.0
Name=MEditor
GenericName=Markdown 编辑器
Comment=基于 @meditor/editor 的 Markdown 桌面编辑器
Exec="'"$DIR"'/meditor.sh" %F
Icon=meditor
Terminal=false
StartupNotify=true
StartupWMClass=meditor
Categories=Office;TextEditor;Utility;
Keywords=markdown;editor;md;编辑器;笔记;
MimeType=text/markdown;text/x-markdown;'
  # applications 条目：每次刷新（跟随包移动）
  mkdir -p "$XDG_DATA/applications" 2>/dev/null
  printf '%s\n' "$ENTRY_BODY" > "$XDG_DATA/applications/meditor.desktop.new" 2>/dev/null \
    && mv -f "$XDG_DATA/applications/meditor.desktop.new" "$XDG_DATA/applications/meditor.desktop" 2>/dev/null
  chmod 644 "$XDG_DATA/applications/meditor.desktop" 2>/dev/null
  # 桌面副本：缺才建（尊重用户手动删除）
  mkdir -p "$DESKTOP_DIR" 2>/dev/null
  if [ ! -f "$DESKTOP_DIR/meditor.desktop" ]; then
    printf '%s\n' "$ENTRY_BODY" > "$DESKTOP_DIR/meditor.desktop.new" 2>/dev/null \
      && mv -f "$DESKTOP_DIR/meditor.desktop.new" "$DESKTOP_DIR/meditor.desktop" 2>/dev/null
    chmod 755 "$DESKTOP_DIR/meditor.desktop" 2>/dev/null
  fi
  # GNOME「允许启动」信任标记（best-effort；UKUI/其他 DE 无此要求，失败忽略）
  command -v gio >/dev/null 2>&1 && {
    gio set "$XDG_DATA/applications/meditor.desktop" metadata::trusted true 2>/dev/null
    gio set "$DESKTOP_DIR/meditor.desktop" metadata::trusted true 2>/dev/null
  }
  # 应用菜单数据库刷新（best-effort——部分任务栏实现按缓存建右键菜单）
  command -v update-desktop-database >/dev/null 2>&1 && \
    update-desktop-database "$XDG_DATA/applications" 2>/dev/null
  return 0
}
ensure_desktop_entry || true

# "$@" 透传：CLI .md 路径（文件关联双击）必须到达 main.js
exec "$DIR/electron" "$@"
SCRIPT
chmod +x "$PACK/meditor.sh"

# 4) tar（--owner/--group=0 非 root 解压无告警）
tar --owner=0 --group=0 -czf "/work/out/MEditor-$APP_VER-linux-x64-electron.tar.gz" -C "$(dirname "$PACK")" "$(basename "$PACK")"
ls -la /work/out/*.tar.gz
echo "=== pack 内容 ==="
ls "$PACK" | head -14
