#!/bin/sh
# MEditor · 升级脚本（手动升级入口，随应用安装——升级包只带「清单 + 签名 + 载荷」，
# **不带可执行脚本**：执行器随应用安装，属可信计算基，绝不从升级包取）
#
# 用法（三种）：
#   sh upgrade.sh                        # 用 <安装根>/updates/ 里字典序最早的 *.tar.gz
#   sh upgrade.sh <包路径>               # 指定升级包（自动认安装根）
#   sh upgrade.sh <包路径> --root <安装根>  # 显式指定安装根
#
# 语义与「updates/ 自动通道」**完全同一条链**：执行的是**安装根里的**
# resources/app/autoupdate.sh（老安装缺执行器 → 提示先换装一次全量包）。
# 失败整体回滚、保留升级包并写 <安装根>/updates/update-error.log；成功删包并经
# <安装根>/meditor.sh 重启。
#
# 纪律：行尾必须 LF（Windows 工作区写 CRLF → 麒麟 /bin/sh 首行 set -u 即报
# `set: Illegal option -`，升级器根本没跑——本脚本与 autoupdate.sh 同受此约束）。
set -u

DIR="$(cd "$(dirname "$0")" && pwd)"
ROOT=''
PKG=''
while [ "$#" -gt 0 ]; do
  case "$1" in
    --root) ROOT="${2:-}"; shift 2 ;;
    --help|-h)
      sed -n '2,18p' "$0"
      exit 0
      ;;
    *)
      if [ -z "$PKG" ]; then PKG="$1"; fi
      shift
      ;;
  esac
done

# 安装根自动判定：包被解压在安装根内（父目录有 resources/app 或 meditor.sh）
if [ -z "$ROOT" ]; then
  if [ -f "$DIR/../resources/app/main.js" ] || [ -f "$DIR/../meditor.sh" ]; then
    ROOT="$(cd "$DIR/.." && pwd)"
  fi
fi
if [ -z "$ROOT" ]; then
  echo '用法：sh upgrade.sh <包路径> --root <安装根目录>' >&2
  echo '（安装根 = 解压后的 MEditor-<版本>-linux-x64 目录，内含 meditor.sh）' >&2
  exit 2
fi
if [ ! -f "$ROOT/meditor.sh" ]; then
  echo "安装根不对：$ROOT（缺 meditor.sh）" >&2
  exit 2
fi

if [ -z "$PKG" ]; then
  PKG="$(ls -1 "$ROOT/updates"/*.tar.gz 2>/dev/null | sort | head -1)"
  if [ -z "$PKG" ]; then
    echo "未找到升级包（$ROOT/updates/*.tar.gz）" >&2
    exit 2
  fi
fi
if [ ! -f "$PKG" ]; then
  echo "升级包不存在：$PKG" >&2
  exit 2
fi

# 执行器：必须从安装根取（执行器随应用安装，属于可信计算基；绝不从升级包取）
# 这一条就是消灭「包内脚本注入」整类风险的核心纪律。
UPDATER="$ROOT/resources/app/autoupdate.sh"
if [ ! -f "$UPDATER" ]; then
  echo '升级执行器缺失（安装根缺 resources/app/autoupdate.sh，请先换装一次全量包）' >&2
  exit 2
fi

# 应用仍在运行 → 等它退出（换装期占用会让替换结果不可信；20s 不退则中止）
if command -v pgrep >/dev/null 2>&1; then
  RUNNING="$(pgrep -f "$ROOT/electron" 2>/dev/null || true)"
  if [ -n "$RUNNING" ]; then
    echo "[upgrade] 检测到应用仍在运行——请先退出应用；本脚本等待 20 秒…"
    i=0
    while [ "$i" -lt 20 ]; do
      sleep 1
      i=$((i + 1))
      RUNNING="$(pgrep -f "$ROOT/electron" 2>/dev/null || true)"
      [ -z "$RUNNING" ] && break
    done
    if [ -n "$RUNNING" ]; then
      echo '应用未退出，升级中止（避免占用期间换装）' >&2
      exit 3
    fi
  fi
fi

echo "[upgrade] 安装根：$ROOT"
echo "[upgrade] 升级包：$PKG"
echo "[upgrade] 执行器：$UPDATER"
exec /bin/sh "$UPDATER" --root "$ROOT" --package "$PKG" --launcher "$ROOT/meditor.sh"
