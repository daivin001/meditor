#!/bin/sh
# MEditor 免安装包仿真验收（容器内运行）——对标「无管理员权限的麒麟桌面」：
#   非 root 用户（uid 1000）家目录解压 → chmod +x → ./meditor.sh，
#   断言：TCB 三件随包 / 进程存活 / 窗口真开 / CLI .md 打开联动标题（frontend_ready→
#   set_title 链）/ 单实例（二次启动退出+路径转发换标题）/ 关闭拦截链（WM close →
#   meditor://close-requested → 会话落盘 → 退出）/ 重启恢复 / 桌面集成落盘 / 系统目录零写入。
# 用法（宿主，Git Bash 须 MSYS_NO_PATHCONV=1）：
#   MSYS_NO_PATHCONV=1 docker run --rm \
#     -v "$(pwd -W):/probe" meditor-kylin-sim:1 sh /probe/packaging/linux/verify-portable.sh <tar.gz 文件名>
# 结果写 /probe/test-result.txt（即宿主 release-artifacts/linux/ 同目录）。
set -x

PKG="$1"
# 包路径解析：裸文件名时兼容两种挂载布局——/probe/<包名>（挂 release-artifacts/linux）
# 与 /probe/release-artifacts/linux/<包名>（挂 client 仓库根，脚本经 packaging/linux/ 可达）
case "$PKG" in
  /*) : ;;
  *)
    if [ ! -f "/probe/$PKG" ] && [ -f "/probe/release-artifacts/linux/$PKG" ]; then
      PKG="release-artifacts/linux/$PKG"
    fi
    ;;
esac
# 顶层目录自动探测（版本单源派生后包目录名随版本变——不再硬编码）
PKGDIR=$(tar tzf "/probe/$PKG" 2>/dev/null | head -1 | cut -d/ -f1)
if [ -z "$PKGDIR" ]; then
  echo "FATAL: 包不存在或无法读取: /probe/$PKG" >&2
  exit 2
fi
# 结果落产物目录（与包同处，宿主 release-artifacts/linux/test-result.txt）；
# 挂载点没有该目录时回退挂载根
RESULT_DIR=/probe
[ -d /probe/release-artifacts/linux ] && RESULT_DIR=/probe/release-artifacts/linux
RESULT="$RESULT_DIR/test-result.txt"
: > "$RESULT"

# —— 非 root 用户（模拟无管理员账号）——
id worker >/dev/null 2>&1 || useradd -m -u 1000 -s /bin/sh worker

tar xzf "/probe/$PKG" -C /home/worker
chown -R worker:worker "/home/worker/$PKGDIR"

# —— 可信计算基：执行器 + 清单验签器 + 信任锚必须随包安装 ——
# 三者齐了升级包才可能被接受；缺一 → 所有增量包一律拒装（老安装只能手动换全量包）。
AUTOUPDATE_SH=NO; VERIFIER=NO; ANCHOR=NO
[ -x "/home/worker/$PKGDIR/resources/app/autoupdate.sh" ] && AUTOUPDATE_SH=YES
[ -f "/home/worker/$PKGDIR/resources/app/update-verify.mjs" ] && VERIFIER=YES
[ -s "/home/worker/$PKGDIR/resources/app/update-pubkey.pem" ] && ANCHOR=YES

# —— 壳脚本行尾（麒麟 dash 对 CRLF 报 `set: Illegal option -`——执行器直接不跑）——
# CR 字节经 printf 生成（POSIX grep 的 `\r` 是字面 r、dash 不认 $'\r'——两种写法
# 都会把含 "$rel" 的行误判成 CRLF，假阳性入册）。
VCR=$(printf '\r')
LAUNCHER_LF=YES
grep -q "$VCR" "/home/worker/$PKGDIR/meditor.sh" 2>/dev/null && LAUNCHER_LF=NO
UPDATER_LF=YES
grep -q "$VCR" "/home/worker/$PKGDIR/resources/app/autoupdate.sh" 2>/dev/null && UPDATER_LF=NO

# —— CLI 打开样例（frontend_ready 载荷链路断言用）——
printf '# MEDITOR-VERIFY-TOKEN\n\nhello from verify\n' > /home/worker/verify-sample.md
printf '# SECOND-SAMPLE-TOKEN\n\nsecond doc\n' > /home/worker/verify-second.md
chown worker:worker /home/worker/verify-sample.md /home/worker/verify-second.md

# —— 系统目录写入哨兵（SYSTEM_PATH_WRITE 断言基线）——
touch /tmp/meditor-verify-marker

# —— 手动拉 Xvfb（DISPLAY=:99 固定，供 xdotool 断言窗口）——
Xvfb :99 -screen 0 1600x1000x24 &
XVFB_PID=$!
sleep 2
export DISPLAY=:99

# —— 解压者本人 chmod（无 root 操作）+ 首次启动（带 CLI .md 参数）——
# 注意：su - 是登录壳会清环境，DISPLAY/DBus 会话必须在会话内显式重设
su - worker -c "export DISPLAY=:99; eval \"\$(dbus-launch --sh-syntax)\"; cd ~/$PKGDIR && chmod +x meditor.sh electron 2>/dev/null; ./meditor.sh ~/verify-sample.md > /tmp/app1.log 2>&1 & echo \$! > /tmp/app1.pid"
sleep 20

APP1_ALIVE=NO
if kill -0 "$(cat /tmp/app1.pid)" 2>/dev/null; then APP1_ALIVE=YES; fi

# 窗口真开（标题含产品名——初始 <title> 或 set_title 后的「… — MEditor」）
WINDOW=NO
xdotool search --name "MEditor" >/dev/null 2>&1 && WINDOW=YES

# CLI .md 打开联动标题：refreshChrome → set_title「verify-sample.md — MEditor」
TITLE_MD1=NO
TITLE1=""
j=0
while [ $j -lt 15 ]; do
  WID=$(xdotool search --name "MEditor" 2>/dev/null | head -1)
  TITLE1=$(xdotool getwindowname "$WID" 2>/dev/null)
  case "$TITLE1" in *verify-sample*) break ;; esac
  j=$((j + 1))
  sleep 2
done
case "$TITLE1" in *verify-sample*) TITLE_MD1=YES ;; esac

# —— 数据目录在 home（会话/主题/设置的落位约定）——
DATA_DIR_IN_HOME=NO
[ -d /home/worker/.local/share/MEditor ] && DATA_DIR_IN_HOME=YES

# —— 桌面集成：首启自动装桌面图标/菜单项 + .md 文件关联 ——
DI_ENTRY=NO
[ -f /home/worker/.local/share/applications/meditor.desktop ] && DI_ENTRY=YES
DI_EXEC=NO
grep -qF "Exec=\"/home/worker/$PKGDIR/meditor.sh\" %F" \
  /home/worker/.local/share/applications/meditor.desktop 2>/dev/null && DI_EXEC=YES
DI_WMCLASS=NO
grep -q '^StartupWMClass=meditor$' /home/worker/.local/share/applications/meditor.desktop 2>/dev/null && DI_WMCLASS=YES
DI_MIMETYPE=NO
grep -q 'text/markdown' /home/worker/.local/share/applications/meditor.desktop 2>/dev/null && DI_MIMETYPE=YES
DI_ICON=NO
[ -f /home/worker/.local/share/icons/hicolor/256x256/apps/meditor.png ] && DI_ICON=YES
DI_DESKTOP_COPY=NO
[ -f /home/worker/Desktop/meditor.desktop ] || [ -f "/home/worker/桌面/meditor.desktop" ] && DI_DESKTOP_COPY=YES
# 窗口 WM_CLASS 与 StartupWMClass 一致（任务栏归组/固定图标的前提）
DI_WM_CLASS_LIVE=NO
WID=$(xdotool search --name "MEditor" 2>/dev/null | head -1)
if [ -n "$WID" ] && xdotool search --class meditor 2>/dev/null | grep -qx "$WID"; then
  DI_WM_CLASS_LIVE=YES
fi

# —— 单实例 + 二次启动路径转发：app2 带 md2 启动 → 锁互斥退出 + app1 标题切到 md2 ——
su - worker -c "export DISPLAY=:99; cd ~/$PKGDIR; ./meditor.sh ~/verify-second.md > /tmp/app2.log 2>&1 & echo \$! > /tmp/app2.pid"
sleep 8
APP2_EXITED_BY_LOCK=NO
if ! kill -0 "$(cat /tmp/app2.pid)" 2>/dev/null; then APP2_EXITED_BY_LOCK=YES; fi
TITLE_MD2=NO
j=0
while [ $j -lt 10 ]; do
  WID=$(xdotool search --name "MEditor" 2>/dev/null | head -1)
  TITLE2=$(xdotool getwindowname "$WID" 2>/dev/null)
  case "$TITLE2" in *verify-second*) break ;; esac
  j=$((j + 1))
  sleep 2
done
case "$TITLE2" in *verify-second*) TITLE_MD2=YES ;; esac

# —— 关闭链：Ctrl+W 关掉全部页签 → 最后一个页签走「记事本式关闭」
#     （save_session → close_now 销毁）→ 进程退出。
#     （容器里无窗口管理器：xdotool windowclose 的 WM_DELETE 消息无人派发，用键盘
#      路径驱动同一关停协议——win-close 按钮与 WM close 也汇入同一条 close_now 链。）
APP1_PID=$(cat /tmp/app1.pid)
WID=$(xdotool search --name "MEditor" 2>/dev/null | head -1)
if [ -n "$WID" ]; then
  # Chromium 忽略 XSendEvent 合成按键——先 XSetInputFocus 再走 XTEST 全局注入
  xdotool windowfocus "$WID" 2>/dev/null
  xdotool key ctrl+w 2>/dev/null
  sleep 2
  WID=$(xdotool search --name "MEditor" 2>/dev/null | head -1)
  if [ -n "$WID" ]; then
    xdotool windowfocus "$WID" 2>/dev/null
    xdotool key ctrl+w 2>/dev/null
  fi
fi
k=0
while [ $k -lt 30 ]; do
  kill -0 "$APP1_PID" 2>/dev/null || break
  k=$((k + 1))
  sleep 1
done
APP1_EXITED_BY_CLOSE=YES
if kill -0 "$APP1_PID" 2>/dev/null; then APP1_EXITED_BY_CLOSE=NO; fi
SESSION_SAVED=NO
# 关停顺序：转发打开的 second 页签是活动页签先被关；最后存活的 sample 页签进快照
[ -f /home/worker/.local/share/MEditor/session.json ] \
  && grep -q 'MEDITOR-VERIFY-TOKEN' /home/worker/.local/share/MEditor/session.json 2>/dev/null && SESSION_SAVED=YES

# —— Xvfb 存活探测（关闭链后偶发退出会连累重启断言；死了就拉起新的兜底）——
if ! kill -0 "$XVFB_PID" 2>/dev/null; then
  Xvfb :99 -screen 0 1600x1000x24 &
  XVFB_PID=$!
  sleep 2
fi

# —— 重启恢复：app3 无参启动 → 进程存活（会话恢复路径走通）——
su - worker -c "export DISPLAY=:99; cd ~/$PKGDIR; ./meditor.sh > /tmp/app3.log 2>&1 & echo \$! > /tmp/app3.pid"
sleep 18
APP3_ALIVE=NO
if kill -0 "$(cat /tmp/app3.pid)" 2>/dev/null; then APP3_ALIVE=YES; fi

# —— 系统目录零写入（免安装纪律：不写 /usr /etc /opt /var 等系统区）——
SYSTEM_PATH_WRITE=CLEAN
LEAK=$(find /usr /etc /opt /srv /var -newer /tmp/meditor-verify-marker -type f 2>/dev/null \
  | grep -v '/var/log/' | grep -v '/var/lib/systemd' | head -5)
[ -n "$LEAK" ] && SYSTEM_PATH_WRITE="$LEAK"

# —— 收尾 ——
kill "$(cat /tmp/app3.pid)" 2>/dev/null
kill "$XVFB_PID" 2>/dev/null

{
  echo "TCB_AUTOUPDATE=$AUTOUPDATE_SH"
  echo "TCB_VERIFIER=$VERIFIER"
  echo "TCB_ANCHOR=$ANCHOR"
  echo "LAUNCHER_LF=$LAUNCHER_LF"
  echo "UPDATER_LF=$UPDATER_LF"
  echo "APP1_ALIVE=$APP1_ALIVE"
  echo "WINDOW_FOUND=$WINDOW"
  echo "TITLE_MD1=$TITLE_MD1"
  echo "DATA_DIR_IN_HOME=$DATA_DIR_IN_HOME"
  echo "DI_ENTRY=$DI_ENTRY"
  echo "DI_EXEC=$DI_EXEC"
  echo "DI_WMCLASS=$DI_WMCLASS"
  echo "DI_MIMETYPE=$DI_MIMETYPE"
  echo "DI_ICON=$DI_ICON"
  echo "DI_DESKTOP_COPY=$DI_DESKTOP_COPY"
  echo "DI_WM_CLASS_LIVE=$DI_WM_CLASS_LIVE"
  echo "APP2_EXITED_BY_LOCK=$APP2_EXITED_BY_LOCK"
  echo "TITLE_MD2=$TITLE_MD2"
  echo "APP1_EXITED_BY_CLOSE=$APP1_EXITED_BY_CLOSE"
  echo "SESSION_SAVED=$SESSION_SAVED"
  echo "APP3_ALIVE=$APP3_ALIVE"
  echo "SYSTEM_PATH_WRITE=$SYSTEM_PATH_WRITE"
  echo "---- app1.log tail ----"
  tail -20 /tmp/app1.log 2>/dev/null
} >> "$RESULT" 2>&1

cat "$RESULT"
