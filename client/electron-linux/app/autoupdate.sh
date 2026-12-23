#!/bin/sh
# MEditor 外置更新器（升级包走「清单 + ed25519 签名」执行体）
#
# 角色（**升级包只带清单+签名，不带可执行脚本**）：
#   - 本脚本 + resources/app/update-verify.mjs = **执行器**，随应用安装，属于可信计算基；
#     绝不由升级包提供（这一条就消灭了「包内脚本注入」整类风险）。
#   - 升级包 = UPDATE-MANIFEST.json（文件清单 + sha256 + 权限位 + seq）+ .sig（ed25519）
#     + 纯 payload。执行器按清单换/删文件与改权限，**不执行包内任何代码**。
#   - 验签用应用自带 node（ELECTRON_RUN_AS_NODE=1 跑 electron 二进制的 node 模式），
#     不依赖系统 openssl / 系统 node。
#
# 为什么独立于主程序：壳内更新需要「先退出、再换装、再重启」——如果换装进程本身是
# 被替换的 Electron/main.js，退出与重启的时序（单实例锁、app.relaunch 绕过启动器）
# 任何一环出问题，用户看到的就是「更新后直接退出」。
# 本脚本由壳在发现 updates/*.tar.gz 后复制到临时目录、以独立会话拉起，壳随即退出；
# 脚本等壳真正退出 → **验签** → 解包 → 逐文件哈希校验 → 换装（带备份，失败整体回滚）
# → 经 meditor.sh 重启。
#
# 用法（由 main.js 调用，勿手工执行）：
#   sh autoupdate.sh --root <安装根> --package <updates/xxx.tar.gz> \
#      --parent-pid <壳 PID> --launcher <安装根/meditor.sh> [--allow-unsigned]
#
# 日志：
#   updates/autoupdate.log  —— 更新器执行轨迹（成功/失败/重启）
#   updates/update-error.log —— 失败档案（保留升级包，可发回分析）
#   updates/launcher.log    —— 重启后的启动器/Electron stderr（启动即失败时唯一痕迹）
set -u

ROOT=''
PKG=''
PARENT_PID=''
LAUNCHER=''
ALLOW_UNSIGNED=0

while [ "$#" -gt 0 ]; do
  case "$1" in
    --root) ROOT=${2:-}; shift 2 ;;
    --package) PKG=${2:-}; shift 2 ;;
    --parent-pid) PARENT_PID=${2:-}; shift 2 ;;
    --launcher) LAUNCHER=${2:-}; shift 2 ;;
    --allow-unsigned) ALLOW_UNSIGNED=1; shift ;;
    *) shift ;;
  esac
done

if [ -z "$ROOT" ] || [ -z "$PKG" ]; then
  echo "autoupdate.sh: --root 与 --package 必填" >&2
  exit 2
fi
ROOT=$(cd "$ROOT" 2>/dev/null && pwd) || {
  echo "autoupdate.sh: 安装根不存在: $ROOT" >&2
  exit 2
}
# 绝对路径直接用（Linux /...；Git Bash 演练场的 C:\... 也能命中）；相对路径按安装根解析。
if [ ! -f "$PKG" ]; then
  case "$PKG" in
    /*) : ;;
    *) PKG="$ROOT/$PKG" ;;
  esac
fi

UPDATE_DIR="$ROOT/updates"
LOG_FILE="$UPDATE_DIR/autoupdate.log"
ERROR_LOG="$UPDATE_DIR/update-error.log"
LAUNCH_LOG="$UPDATE_DIR/launcher.log"
INSTALLED_SEQ="$UPDATE_DIR/.installed-seq"
WORK=''
BACKUP_DIR=''
FILES=0
STAGE='wait'

# 执行器自身（随应用安装）：清单校验器 + 信任锚（公钥）
VERIFY_JS="$ROOT/resources/app/update-verify.mjs"
PUBKEY="$ROOT/resources/app/update-pubkey.pem"
# 执行器版本：清单 minUpdater 超过它 → 拒绝（要求先手动换装全量包）
# v3 = 面模型（faces）落地：清单带每面目标内容规格，装机侧逐文件对账，
#      对不上即「本机缺中间版本」，给精确补包指引。
UPDATER_VERSION=3

TAB=$(printf '\t')

mkdir -p "$UPDATE_DIR" 2>/dev/null || true

log() {
  printf '%s [autoupdate] %s\n' "$(date '+%Y-%m-%d %H:%M:%S' 2>/dev/null || date)" "$*" >>"$LOG_FILE" 2>/dev/null || true
}

log "start root=$ROOT package=$PKG parent=${PARENT_PID:-none} launcher=${LAUNCHER:-none} allowUnsigned=$ALLOW_UNSIGNED"

# ---------------------------------------------------------------- 等主进程退出
# 单实例锁与文件占用都在主进程退出后才可靠释放；最多等 20 秒（僵尸态直接放行）。
# （MEditor 无引擎 sidecar——Electron 渲染/GPU 子进程随主进程退出，无孤儿清理面。）
if [ -n "$PARENT_PID" ]; then
  i=0
  while kill -0 "$PARENT_PID" 2>/dev/null; do
    i=$((i + 1))
    if [ "$i" -ge 200 ]; then
      log "parent $PARENT_PID still alive after 20s — continue anyway"
      break
    fi
    if [ -r "/proc/$PARENT_PID/stat" ]; then
      state=$(awk '{print $3}' "/proc/$PARENT_PID/stat" 2>/dev/null || true)
      [ "$state" = "Z" ] && break
    fi
    sleep 0.1 2>/dev/null || sleep 1
  done
  log "parent $PARENT_PID exited"
fi

# ---------------------------------------------------------------- 启动/重启
# 独立会话拉起（setsid/nohup 优先）——更新器退出后应用继续运行；stderr 落
# launcher.log（Electron 在 main.js 之前就失败时唯一痕迹）。
run_detached() {
  if command -v setsid >/dev/null 2>&1; then
    setsid "$@" >>"$LAUNCH_LOG" 2>&1 &
  elif command -v nohup >/dev/null 2>&1; then
    nohup "$@" >>"$LAUNCH_LOG" 2>&1 &
  else
    ("$@" >>"$LAUNCH_LOG" 2>&1 &)
  fi
}

start_app() {
  skip=$1
  if [ -z "$LAUNCHER" ] || [ ! -f "$LAUNCHER" ]; then
    log "launcher missing: ${LAUNCHER:-none} — not restarting"
    return 0
  fi
  if [ "$skip" = "1" ]; then
    MEDITOR_SKIP_UPDATE=1
    export MEDITOR_SKIP_UPDATE
  else
    unset MEDITOR_SKIP_UPDATE 2>/dev/null || true
  fi
  log "restarting via $LAUNCHER (skipUpdate=$skip)"
  cd "$ROOT" 2>/dev/null || return 0
  if [ -x "$LAUNCHER" ]; then
    run_detached "$LAUNCHER"
  else
    run_detached sh "$LAUNCHER"
  fi
  return 0
}

# ---------------------------------------------------------------- 失败收口
# 失败：整体回滚（已替换文件还原、新建文件删除）→ 写失败档案 → 保留升级包 →
# 以 skipUpdate=1 重启旧应用（避免同一次启动里反复应用坏包；下次正常启动可重试）。
# shellcheck disable=SC2317
fail() {
  stage=$1
  msg=$2
  log "failed at $stage: $msg"
  {
    echo '==== MEditor 升级失败档案 ===='
    echo "时间: $(date '+%Y-%m-%dT%H:%M:%S%z' 2>/dev/null || date)"
    echo "升级包: $PKG"
    echo "失败阶段: $stage"
    echo "错误: $msg"
    echo "安装根: $ROOT"
    echo "平台: $(uname -s 2>/dev/null) $(uname -m 2>/dev/null)  updater=autoupdate.sh v$UPDATER_VERSION"
    echo "更新器日志: $LOG_FILE"
    echo "已应用文件数: $FILES"
    echo "shell 日志: $ROOT/shell.log"
    echo '==== 保留升级包，未做任何删除；修复问题后可重启重试 ===='
    echo ''
  } >>"$ERROR_LOG" 2>/dev/null || true
  rollback
  [ -n "$WORK" ] && rm -rf "$WORK" 2>/dev/null || true
  start_app 1
  exit 1
}

# ---------------------------------------------------------------- 备份/回滚
# 整目录替换白名单：前端 dist（vite 哈希资产）是「全量受管」——每次更新按目录整体
# 替换（旧哈希文件不保留），避免 index.html 与 assets 两代混存。
# 其它目录（resources、resources/app 根下散文件）仍是合入语义（保留包里没有的文件）。
# 注意：清单声明的 replaceDirs 会在换装时并入本白名单（见 ④ 阶段）——白名单是「按目录
# 整体受管」的唯一语义源，别让它和清单两套口径。
REPLACE_DIRS=' resources/app/dist '
is_replace_dir() {
  case "$REPLACE_DIRS" in
    *" $1 "*) return 0 ;;
  esac
  return 1
}

backup_path() {
  local rel=$1 dest=$2
  if [ -e "$dest" ] || [ -L "$dest" ]; then
    mkdir -p "$BACKUP_DIR/$(dirname "$rel")" 2>/dev/null || return 1
    mv -f "$dest" "$BACKUP_DIR/$rel" 2>/dev/null || return 1
  else
    mkdir -p "$BACKUP_DIR" 2>/dev/null || return 1
    printf '%s\n' "$rel" >>"$BACKUP_DIR/.created" 2>/dev/null || return 1
  fi
  return 0
}

# 整目录替换：旧目录整体移入备份（同分区 rename，不复制大文件）→ 新目录原样重建。
# 回滚时先删新目录再从备份整目录移回（.replaced 清单驱动）。
replace_dir() {
  local src=$1 dest=$2 rel=$3
  if [ -e "$dest" ] || [ -L "$dest" ]; then
    mkdir -p "$BACKUP_DIR/$(dirname "$rel")" 2>/dev/null || return 1
    mv -f "$dest" "$BACKUP_DIR/$rel" 2>/dev/null || return 1
    echo "$rel" >>"$BACKUP_DIR/.replaced" 2>/dev/null || return 1
  fi
  mkdir -p "$dest" 2>/dev/null || return 1
  copy_tree "$src" "$dest" || return 1
  return 0
}

rollback() {
  [ -n "$BACKUP_DIR" ] && [ -d "$BACKUP_DIR" ] || return 0
  log "rolling back $FILES replaced file(s)"
  if [ -f "$BACKUP_DIR/.created" ]; then
    while IFS= read -r rel; do
      [ -n "$rel" ] && rm -f "$ROOT/$rel" "$ROOT/$rel.new" 2>/dev/null || true
    done <"$BACKUP_DIR/.created"
  fi
  # 整目录替换的先手：删新目录，把备份目录整棵移回（其下文件不再走逐文件恢复）
  if [ -f "$BACKUP_DIR/.replaced" ]; then
    while IFS= read -r rel; do
      [ -z "$rel" ] && continue
      rm -rf "$ROOT/$rel" 2>/dev/null || true
      mkdir -p "$ROOT/$(dirname "$rel")" 2>/dev/null || true
      mv -f "$BACKUP_DIR/$rel" "$ROOT/$rel" 2>/dev/null || true
    done <"$BACKUP_DIR/.replaced"
  fi
  find "$BACKUP_DIR" -mindepth 1 \( -type f -o -type l \) 2>/dev/null | while IFS= read -r b; do
    rel=${b#"$BACKUP_DIR"/}
    [ "$rel" = ".created" ] && continue
    [ "$rel" = ".replaced" ] && continue
    mkdir -p "$ROOT/$(dirname "$rel")" 2>/dev/null || true
    rm -f "$ROOT/$rel.new" 2>/dev/null || true
    mv -f "$b" "$ROOT/$rel" 2>/dev/null || true
  done
  rm -rf "$BACKUP_DIR" 2>/dev/null || true
  return 0
}

# ---------------------------------------------------------------- 文件级换装
copy_tree() {
  local src_dir=$1 dest_dir=$2
  local p name dest rel target
  for p in "$src_dir"/* "$src_dir"/.[!.]* "$src_dir"/..?*; do
    if [ ! -e "$p" ] && [ ! -L "$p" ]; then
      continue
    fi
    name=${p##*/}
    dest="$dest_dir/$name"
    rel=${dest#"$ROOT"/}
    case "$dest" in
      "$ROOT"/*) : ;;
      *)
        log "skip path outside root: $dest"
        continue
        ;;
    esac
    if [ -L "$p" ]; then
      # 软链按软链原样重建（cp 会把软链拍成普通文件）
      target=$(readlink "$p" 2>/dev/null) || return 1
      backup_path "$rel" "$dest" || return 1
      ln -s "$target" "$dest" 2>/dev/null || return 1
    elif [ -d "$p" ]; then
      if is_replace_dir "$rel"; then
        replace_dir "$p" "$dest" "$rel" || return 1
      else
        mkdir -p "$dest" 2>/dev/null || return 1
        copy_tree "$p" "$dest" || return 1
      fi
    else
      backup_path "$rel" "$dest" || return 1
      cp -p "$p" "$dest.new" 2>/dev/null || return 1
      mv -f "$dest.new" "$dest" 2>/dev/null || return 1
      FILES=$((FILES + 1))
    fi
  done
  return 0
}

# ---------------------------------------------------------------- node 运行器
# 验签/哈希校验用应用自带 node：electron 二进制以 ELECTRON_RUN_AS_NODE=1 跑纯 node 模式
# （无窗口/沙箱依赖，麒麟上与图形态同可用）；演练场（Git Bash 宿主）回落 PATH 上的 node。
run_node() {
  if [ -x "$ROOT/electron" ]; then
    ELECTRON_RUN_AS_NODE=1 "$ROOT/electron" "$@"
    return $?
  fi
  node "$@"
}

# ---------------------------------------------------------------- 主流程
STAGE='prepare'
if [ ! -f "$PKG" ]; then
  log "package missing: $PKG — nothing to do"
  start_app 1
  exit 1
fi
WORK=$(mktemp -d "${TMPDIR:-/tmp}/meditor-update.XXXXXX" 2>/dev/null) || fail prepare 'mktemp failed'
BACKUP_DIR="$UPDATE_DIR/.autoupdate-backup-$$"
mkdir -p "$BACKUP_DIR" 2>/dev/null || fail prepare "cannot create backup dir: $BACKUP_DIR"

# ---------------------------------------------------------------- ① 验签（先于任何载荷解包）
# 只取清单与签名两个成员——**不整包解**（未验签的字节不进暂存区）。
STAGE='signature'
META_DIR="$WORK/meta"
mkdir -p "$META_DIR" 2>/dev/null || fail signature 'cannot create meta dir'
MEMBERS=$(tar --force-local -tzf "$PKG" 2>/dev/null | grep -E '(^|/)UPDATE-MANIFEST\.(json|sig)$' || true)
MANIFEST=''
SIG=''
for m in $MEMBERS; do
  tar --force-local -xzf "$PKG" -C "$META_DIR" "$m" >>"$LOG_FILE" 2>&1 \
    || fail signature "cannot extract manifest member: $m"
done
MANIFEST=$(find "$META_DIR" -name 'UPDATE-MANIFEST.json' -type f 2>/dev/null | head -1)
SIG=$(find "$META_DIR" -name 'UPDATE-MANIFEST.sig' -type f 2>/dev/null | head -1)

if [ -z "$MANIFEST" ] || [ -z "$SIG" ]; then
  if [ "$ALLOW_UNSIGNED" = "1" ]; then
    log 'WARNING: unsigned package accepted (--allow-unsigned) — 应急通道，跳过签名校验'
    MANIFEST=''
  else
    fail signature '包内缺 UPDATE-MANIFEST.json/.sig：未签名升级包一律拒绝换装（应急可用 --allow-unsigned 手动放行）'
  fi
fi

OPS="$WORK/ops.txt"
PKG_SEQ=''
if [ -n "$MANIFEST" ]; then
  [ -f "$VERIFY_JS" ] || fail signature "缺少执行器 $VERIFY_JS（老安装：请手动换装一次全量包以引入清单校验器）"
  [ -f "$PUBKEY" ] || fail signature "缺少信任锚 $PUBKEY（老安装：请手动换装一次全量包）"
  STAGE='signature'
  OUT=$(run_node "$VERIFY_JS" sig --manifest "$MANIFEST" --sig "$SIG" --pubkey "$PUBKEY" \
    --ops-out "$OPS" --installed-seq "$INSTALLED_SEQ" --updater-version "$UPDATER_VERSION" \
    --root "$ROOT" 2>&1)
  RC=$?
  log "signature check rc=$RC: $OUT"
  if [ "$RC" -ne 0 ]; then
    case "$RC" in
      12) # DOWNGRADE：seq <= installed seq —— 包已过期，隔离而非留存（避免每次启动重复失败）
        PKG_SEQ=$(sed -n 's/.*"seq"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$MANIFEST" 2>/dev/null | head -1)
        log "downgrade refused, seq=$PKG_SEQ installed=$(cat "$INSTALLED_SEQ" 2>/dev/null) — quarantining as .obsolete.tar.gz"
        if mv -f "$PKG" "${PKG%.tar.gz}.obsolete.tar.gz" 2>/dev/null; then
          start_app 0   # 隔离成功：本次重启即可再扫（不会重入）
        else
          # 隔离失败（只读目录等）：必须带 skip 重启，否则同一包会无限重入本分支
          log "quarantine failed: $PKG — restarting with skipUpdate=1"
          start_app 1
        fi
        exit 0
        ;;
      15) # BASE_TOO_OLD：基线过旧 → 保留包、写失败档案、提示安装中间版本
        fail signature "基线过旧（rc=$RC）：$OUT"
        ;;
      16) # FACE_GAP：本机某面内容与清单目标不符（缺中间版本）→ 精确提示缺哪面/哪版
        fail signature "$OUT"
        ;;
      17) # ANCHOR_MISMATCH：增量包想换信任锚 → 拒装，提示换全量包
        fail signature "$OUT"
        ;;
      *) # 其它校验失败（坏签名/坏清单/路径越界/哈希不符/执行器过旧）：保留包、写档案
        fail signature "签名/清单校验未通过（rc=$RC）：$OUT"
        ;;
    esac
  fi
  PKG_SEQ=$(awk -F"$TAB" '$1=="META" && $2=="seq" {print $3}' "$OPS" 2>/dev/null)
  log "signature OK seq=$PKG_SEQ"
fi

# ---------------------------------------------------------------- ② 解包（载荷）
# 载荷解到独立子目录：meta/ 已在 WORK 下，混在一起会让「唯一顶层目录」校验误判。
STAGE='extract'
PAYLOAD_DIR="$WORK/payload"
mkdir -p "$PAYLOAD_DIR" 2>/dev/null || fail extract 'cannot create payload dir'
if ! tar --force-local -xzf "$PKG" -C "$PAYLOAD_DIR" >>"$LOG_FILE" 2>&1; then
  # 老 tar 不认 --force-local（非 GNU）时去掉重试；麒麟/乌班图 GNU tar 不会走到这里
  if ! tar -xzf "$PKG" -C "$PAYLOAD_DIR" >>"$LOG_FILE" 2>&1; then
    fail extract "tar extract failed (see $LOG_FILE)"
  fi
fi
TOP=''
COUNT=0
for p in "$PAYLOAD_DIR"/* "$PAYLOAD_DIR"/.[!.]* "$PAYLOAD_DIR"/..?*; do
  if [ -e "$p" ] || [ -L "$p" ]; then
    COUNT=$((COUNT + 1))
    TOP=$p
  fi
done
if [ "$COUNT" -ne 1 ] || [ ! -d "$TOP" ]; then
  fail extract "unexpected archive layout (top-level entries: $COUNT)"
fi
log "extracted $TOP"

# ---------------------------------------------------------------- ③ 暂存哈希校验
# 逐文件 sha256 与清单比对——清单与载荷必须完全一致（防半截下载/传输损坏/清单漂移）。
if [ -n "$MANIFEST" ]; then
  STAGE='verify'
  OUT=$(run_node "$VERIFY_JS" stage --manifest "$MANIFEST" --sig "$SIG" --pubkey "$PUBKEY" \
    --stage "$TOP" 2>&1)
  RC=$?
  log "stage verify rc=$RC: $OUT"
  if [ "$RC" -ne 0 ]; then
    fail verify "暂存校验未通过（rc=$RC）：$OUT"
  fi
fi

# ---------------------------------------------------------------- ④ 按清单换装
STAGE='install'
if [ -n "$MANIFEST" ]; then
  while IFS="$TAB" read -r kind a b c; do
    [ -z "$kind" ] && continue
    case "$kind" in
      META) : ;;
      REPLACE_DIR)
        [ -d "$TOP/$a" ] || fail install "整目录替换目标缺失：$a"
        # 把清单声明的整目录替换并入运行时白名单：copy_tree 递归时对同名目录用同一语义
        # （白名单是「按目录整体受管」的唯一语义源，别让它和清单两套口径）
        REPLACE_DIRS="$REPLACE_DIRS $a "
        replace_dir "$TOP/$a" "$ROOT/$a" "$a" || fail install "整目录替换失败：$a"
        ;;
      DELETE)
        [ -e "$ROOT/$a" ] || [ -L "$ROOT/$a" ] || continue
        backup_path "$a" "$ROOT/$a" || fail install "备份失败：$a"
        rm -f "$ROOT/$a" || fail install "删除失败：$a"
        ;;
      FILE)
        [ -f "$TOP/$a" ] || fail install "载荷缺文件：$a"
        backup_path "$a" "$ROOT/$a" || fail install "备份失败：$a"
        cp -p "$TOP/$a" "$ROOT/$a.new" || fail install "复制失败：$a"
        mv -f "$ROOT/$a.new" "$ROOT/$a" || fail install "落盘失败：$a"
        chmod "$b" "$ROOT/$a" 2>/dev/null || true
        FILES=$((FILES + 1))
        ;;
    esac
  done <"$OPS"
else
  # 应急通道（--allow-unsigned）：无清单 → 沿用旧语义整树合入
  copy_tree "$TOP" "$ROOT" || fail install "file copy failed (appliedFiles=$FILES)"
fi
log "installed $FILES file(s) from $(basename "$PKG")"

# 安装后自洽校验：落盘后的 entry 与 assets 必须成对（防陈旧 index 指向已删旧资源）。
STAGE='verify'
INSTALLED_INDEX="$ROOT/resources/app/index.html"
if [ -f "$INSTALLED_INDEX" ]; then
  refs=$(grep -o '[.]/dist/assets/[^"]*' "$INSTALLED_INDEX" 2>/dev/null || true)
  for ref in $refs; do
    [ -f "$ROOT/resources/app/$ref" ] || fail verify "installed index.html references missing asset: $ref"
  done
fi

# ---------------------------------------------------------------- ⑤ 收尾
STAGE='cleanup'
if [ -n "$PKG_SEQ" ]; then
  printf '%s\n' "$PKG_SEQ" >"$INSTALLED_SEQ" 2>/dev/null || true
  [ -n "$MANIFEST" ] && cp -f "$MANIFEST" "$UPDATE_DIR/last-applied-manifest.json" 2>/dev/null || true
  # 写入本机面状态（供后续轮次/诊断/更新服务器批量补包）：{seq, version, faces:{name:{digest,files}}}
  if [ -n "$MANIFEST" ]; then
    INSTALLED_FACES="$UPDATE_DIR/.installed-faces.json"
    run_node "$VERIFY_JS" state --manifest "$MANIFEST" --sig "$SIG" --pubkey "$PUBKEY" \
      --out "$INSTALLED_FACES" 2>&1 | tee -a "$LOG_FILE"
  fi
fi
# 清掉可能落在安装根的清单/签名（老执行器是整树拷贝，会把包顶层的清单一起搬下来；
# 清单只在暂存区有意义，根目录留着只会让人误以为那是可改的信任材料）
rm -f "$ROOT/UPDATE-MANIFEST.json" "$ROOT/UPDATE-MANIFEST.sig" 2>/dev/null || true
# 成功 → 删除升级包（升级成功后自动删除升级文件）。删除失败时改名成 .applied.tar.gz
# （壳的扫描器明确跳过该后缀），避免下次启动把旧包重复应用一遍。
if ! rm -f "$PKG" 2>/dev/null; then
  mv -f "$PKG" "${PKG%.tar.gz}.applied.tar.gz" 2>/dev/null || log "package cleanup failed: $PKG"
fi
rm -rf "$BACKUP_DIR" 2>/dev/null || true
[ -n "$WORK" ] && rm -rf "$WORK" 2>/dev/null || true
log "applied $(basename "$PKG") ($FILES files) — package removed, restarting"
start_app 0
exit 0
