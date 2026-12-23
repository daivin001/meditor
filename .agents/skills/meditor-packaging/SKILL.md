---
name: meditor-packaging
description: MEditor 客户端打包执行器：打 Windows（Tauri NSIS 安装包）与麒麟 OS（Linux Electron 免安装 tar.gz）两种客户端包，全量与增量（hotfix）两种方式都覆盖——含麒麟免安装链的全部在案坑（沙箱/GPU、index.html 相对路径改写、__TAURI_INTERNALS__ shim（contextIsolation 必须走 contextBridge）、MSYS 路径转换、CRLF 假阳性、kylin 仿真验收、无 WM 环境的关停链断言）。当用户说「打包 meditor / 打个包 / 打增量包 / 打全量包 / 出一个麒麟的包 / Windows 安装包 / hotfix」或提到 MEditor 客户端分发、热修替换时即触发，即使用户没有说"打包"两个字（如「把最新代码给麒麟机器」）。
---

# MEditor 客户端打包（Windows + 麒麟，全量 + 增量）

本 skill 是 `client/` 客户端打包的执行手册（增量链与 ibuddy-mail 同源移植，机器语义逐断言同构）。**动手前先判定四件事**：目标平台（Windows / 麒麟 Linux）、方式（全量 / 增量）、改动面（MEditor 只有 `app` 面：壳 + 前端 dist）、目标机现状（包基线版本）。

## 0. 架构总览（先读懂再打包）

客户端 = **壳 + 前端 dist** 两件套，两条链同构：

| 平台 | 壳 | 产物 |
|---|---|---|
| **麒麟 Linux** | Electron 44.7.2（`electron-linux/`，免安装形态，zip 解到包根、Electron 自动发现 `resources/app/`） | `MEditor-<ver>-linux-x64-electron.tar.gz`（~126MB，解压即跑，零管理员） |
| **Windows** | Tauri 2（`src-tauri/`，NSIS 安装包，无边框自绘窗口钮） | `MEditor_<ver>_x64-setup.exe` |

**前端 dist 两壳同源零改动**——这是本链与 ibuddy 最大的不同：前端是按 Tauri 写的（`@tauri-apps/api`），麒麟 Electron 壳经 `preload.js` 补齐 `__TAURI_INTERNALS__` 契约（invoke/transformCallback/convertFileSrc/metadata/plugins.path + `__TAURI_EVENT_PLUGIN_INTERNALS__`），把 Rust 侧 `src-tauri/src/lib.rs` 的 17 个命令逐一对齐（read_file 的 GB18030 兜底、save_image_asset、http_post_json、run_upload_command、会话暂存、关闭拦截、frontend_ready 启动载荷、单实例路径转发）。**壳改动不得破坏这条 shim 契约**；前端新增 Tauri API 调用时必须同步扩壳（preload/main 各一半）。

关键路径（全部相对 `client/`）：
- 前端 dist：`npm run build` → `dist/`（vite 产物两平台同一份；`/assets/` 绝对引用由组装/stage 改写为 `./dist/assets/`）
- Linux 壳源：`electron-linux/app/{main.js,preload.js,package.json}` + **TCB 三件** `{autoupdate.sh,update-verify.mjs,update-pubkey.pem}` + `upgrade.sh`（执行器/验签器/信任锚/手动升级入口只随全量包安装，缺一 → 增量包全部拒装）
- Electron 运行时：`electron-linux/electron-linux-x64.zip`（44.7.2，已在案复用 ibuddy 链的同款运行时；不在场时从 electron npm 发行包下载 linux-x64 版；**已 gitignore 不入库**）
- Linux 组装脚本：`packaging/linux/build-electron-portable.sh`（容器内运行，meditor.sh 启动器由它生成）
- 容器镜像：`meditor-linux-builder:1`（组装，仅 python3+tar）+ `meditor-kylin-sim:1`（验收，ubuntu:20.04/glibc2.31/Xvfb/xdotool——对标银河麒麟 V10）
- 打包器/验签/执行器：`packaging/{faces.json,make-update.mjs,update-keygen.mjs}` + `packaging/linux/verify-portable.sh` + `electron-linux/app/{autoupdate.sh,update-verify.mjs,upgrade.sh}` + `packaging/rehearse-update.mjs`（演练，176 断言）
- 产物落点：`release-artifacts/linux/`（Windows 产物在 `src-tauri/target2/release/bundle/nsis/`——本仓 CARGO_TARGET_DIR 指向 `target2`）
- 签名私钥：`~/.meditor/update-key.pem`（MEDITOR_UPDATE_KEY；**永不入仓**）；信任锚 `electron-linux/app/update-pubkey.pem`（随应用安装，入仓）
- 数据目录：Linux `~/.local/share/MEditor/`（session.json/themes/upload-command.json + Electron 缓存，卸载即净）；Windows 走 Tauri `%APPDATA%\com.meditor.desktop`（两平台互不相通，各管各的）

**版本号三处一致**：`client/package.json` version / `src-tauri/tauri.conf.json` version / `electron-linux/app/package.json` version（`npm run package` 的 bump-version 脚本五处联动；Linux 组装脚本从 electron app package.json 派生包名并与 tauri.conf **互检不一致即中止**）。**全量包版本号跟随当前最新增量版本**——重出全量时三处同步改，两个不随动项：增量包顶层前缀 `MEditor-0.1.9-linux-x64/` 固定（更新器按安装根操作、与目录名无关）、Electron 运行时 zip（a 位资产）。

## 1. 全量包——麒麟 Linux（Electron 免安装）

**前置**：Docker Desktop 运行中；两镜像已建（首次）：
```bash
cd client
docker build -t meditor-linux-builder:1 -f packaging/linux/Dockerfile packaging/linux
docker build -t meditor-kylin-sim:1 -f packaging/linux/Dockerfile.kylin-sim packaging/linux
```

### 步骤

```bash
cd client

# ① 前端 dist（宿主构建，vite 产物跨平台一致）
npm run build

# ② 版本核对（三处一致；发版先改 package.json + tauri.conf.json + electron-linux/app/package.json）
node -e "for (const f of ['package.json','src-tauri/tauri.conf.json','electron-linux/app/package.json']) console.log(f, require('./'+f).version)"

# ③ 容器内组装（Git Bash 必须 MSYS_NO_PATHCONV=1；/work/out 必须挂 release-artifacts/linux 本身）
DESKTOP="$(pwd -W)"
MSYS_NO_PATHCONV=1 docker run --rm \
  -v "$DESKTOP:/work/src" \
  -v "$DESKTOP/release-artifacts/linux:/work/out" \
  meditor-linux-builder:1 \
  sh /work/src/packaging/linux/build-electron-portable.sh
```

组装脚本内建闸：三处版本互检、壳文件/TCB/图标/dist 缺失即 FATAL、index.html 改写复核（包内不得再有 `/assets/` 绝对引用）、壳脚本 CRLF 复检。产物：`release-artifacts/linux/MEditor-<ver>-linux-x64-electron.tar.gz`。

### 步骤④ 麒麟仿真验收（对标银河麒麟 V10：Ubuntu 20.04 / glibc 2.31 / 非 root / UKUI GTK 栈）

```bash
cd client
MSYS_NO_PATHCONV=1 docker run --rm \
  -v "$(pwd -W):/probe" meditor-kylin-sim:1 \
  sh /probe/packaging/linux/verify-portable.sh MEditor-<ver>-linux-x64-electron.tar.gz
# 结果写 release-artifacts/linux/test-result.txt
```

**22 断言全 YES 才算交付**：`TCB_AUTOUPDATE / TCB_VERIFIER / TCB_ANCHOR`（执行器三件随包）/ `LAUNCHER_LF / UPDATER_LF` / `APP1_ALIVE / WINDOW_FOUND / TITLE_MD1`（CLI .md 打开 → 标题联动 = frontend_ready→set_title 链）/ `DATA_DIR_IN_HOME` / `DI_ENTRY / DI_EXEC / DI_WMCLASS / DI_MIMETYPE / DI_ICON / DI_DESKTOP_COPY / DI_WM_CLASS_LIVE`（桌面集成 + .md 文件关联 + WM_CLASS 匹配）/ `APP2_EXITED_BY_LOCK / TITLE_MD2`（单实例 + 二次启动路径转发）/ `APP1_EXITED_BY_CLOSE / SESSION_SAVED`（Ctrl+W 关停链：关最后页签 → save_session → close_now → 退出）/ `APP3_ALIVE`（重启恢复）/ `SYSTEM_PATH_WRITE=CLEAN`（系统目录零写入）。dbus 报错是容器必有无害警告；`[shell] app ready` 必须出现在 app1.log。

## 2. 全量包——Windows（Tauri NSIS）

```bash
cd client
# bump-version 会把 patch +1 并五处联动；产物版本随它走
npm run package
# 产物：src-tauri/target2/release/bundle/nsis/MEditor_<ver>_x64-setup.exe
```

Windows 无免安装/增量形态——更新 = 重新跑 setup.exe 覆盖安装。Windows 链不需要 Docker。

## 3. 增量包（hotfix）——麒麟

**适用**：目标机已有全量包解压目录，改动面是 `app` 面（壳 + 前端 dist）——MEditor 当前唯一面。**不适用**：换机部署、Electron 运行时/启动器 meditor.sh/使用说明变化——这些归全量包（a 位资产）。

**面模型**（版本号三位 a.b.c + 面管辖；单一来源 `packaging/faces.json`）：
- `app` 面 = `resources/app`（壳 + dist），**c 位（patch）管辖，每包整面携带**；`resources/app/dist` 整目录替换（清旧哈希资产），其余固定名文件同名覆盖 + 墓碑删除
- MEditor **无 b 位管辖面**（minorFaces 空）——升 b 会被面闸拒绝，b 保留作未来扩展位（如引入引擎/模型面）
- a 变 = 全量包（增量器拒出包）；c 变 = app 面必须确有内容变化；三位没变而内容变了也拒（版本号不许撒谎）

**清单/签名/反回滚**：包内 `UPDATE-MANIFEST.json`（逐文件 sha256+mode + faces 库存 + history 链）+ `UPDATE-MANIFEST.sig`（ed25519，对清单原始字节）+ 纯载荷。**升级包零脚本**——执行器三件与 upgrade.sh 只随全量包安装（retained.paths），包内同名文件永远不会被执行。执行器 fail-closed：坏签名/缺签名/降级重放（seq≤已装 → 隔离 `.obsolete.tar.gz` 不是失败）/载荷哈希不符/基线过旧/FACE_GAP/换锚（ANCHOR_MISMATCH）全部拒装。

### 3.1 先判定改动面 → 增量内容

| 改动面 | 面 | 增量包内容（整面） | 目标机替换路径 |
|---|---|---|---|
| 仅前端（页面/样式/编辑器库） | `app` | `resources/app/index.html`（**已改写相对路径**）+ `resources/app/dist/`（整目录替换） | dist 旧哈希资产自动清 |
| Electron 壳（main.js/preload.js） | `app` | `resources/app/main.js` + `preload.js` + `package.json` + `index.html` + `icon.png` + `dist/`（requiredPaths 全件，缺一拒出包） | 同名覆盖 |
| 执行器/信任锚（autoupdate.sh 等） | — | **必须走全量包**（TCB 属「随应用安装」；retained.paths 升级包不携带） | 全量重装 |
| meditor.sh / 使用说明 / Electron 运行时 | — | **必须走全量包**（不在任何面内） | 全量重装 |

### 3.2 组装（宿主直接打，不需要 Docker）

```bash
cd client
# 版本号 a.b.c 按改动面走：改 app → 升 c。seq 全局严格递增（YYYYMMDDNN），
# 可查目标机 updates/.installed-seq 或本表 §5 台账确认当前值
TAG=<版本>-<主题>-<YYYYMMDD>   # 文件名带版本号：MEditor-hotfix-<版本>-<主题>-<日期>.tar.gz
STAGE=release-artifacts/linux/.stage/MEditor-0.1.9-linux-x64   # ★ 顶层前缀固定，不随版本变

# stage（Node 落盘——不要用 bash cp/sed 触壳文件路径，安全闸会拦）
node -e "
const fs = require('fs'), path = require('path');
const client = process.cwd();
const app = path.join('<STAGE 绝对路径>', 'resources', 'app');
fs.rmSync(path.dirname(path.dirname(app)), { recursive: true, force: true });
fs.mkdirSync(path.join(app, 'dist', 'assets'), { recursive: true });
for (const f of ['main.js', 'preload.js', 'package.json']) fs.copyFileSync(path.join(client, 'electron-linux', 'app', f), path.join(app, f));
fs.copyFileSync(path.join(client, 'src-tauri', 'icons', '128x128.png'), path.join(app, 'icon.png'));
const indexHtml = fs.readFileSync(path.join(client, 'dist', 'index.html'), 'utf8')
  .replaceAll('src=\"/assets/', 'src=\"./dist/assets/').replaceAll('href=\"/assets/', 'href=\"./dist/assets/');
if (indexHtml.includes('src=\"/assets/')) throw new Error('index.html 改写失败');
fs.writeFileSync(path.join(app, 'index.html'), indexHtml);
fs.cpSync(path.join(client, 'dist', 'assets'), path.join(app, 'dist', 'assets'), { recursive: true });
"

# ★ 签名 + 出包（未签名包一律被执行器拒装）
SEQ=<YYYYMMDDNN>
MEDITOR_UPDATE_KEY=~/.meditor/update-key.pem \
node packaging/make-update.mjs \
  --stage "$STAGE" \
  --out "release-artifacts/linux/MEditor-hotfix-$TAG.tar.gz" \
  --version 0.1.10 --seq $SEQ \
  --replace-dir resources/app/dist \
  --prev-manifest <上一版包内 UPDATE-MANIFEST.json，首版可省>
sha256sum "release-artifacts/linux/MEditor-hotfix-$TAG.tar.gz"   # 交付时随附校验值
# 私钥丢了/换机器 → node packaging/update-keygen.mjs --force 重新生成（老安装需手动换一次全量包换锚）
```

`--prev-manifest` 三件事：① 自动继承上一版 delete（墓碑累积，跳版本也删得干净）；② 面摘要/版本位闸核对（c 变 app 必变、面半吊子拒出包、a 变拒出包）；③ 上一版有、本版既没随包也没 `--delete` 的文件 → 拒出包（退出码 5，强制包自足）。取上一版清单：`tar xzOf <上包> 'MEditor-0.1.9-linux-x64/UPDATE-MANIFEST.json' > /tmp/prev-manifest.json`。

### 3.3 交付话术（给用户的替换步骤模板——默认走自动更新通道）

```bash
# 把升级包放进安装根的 updates/ 目录（没有就新建），重启应用即自动换装
APP=~/MEditor-0.1.9-linux-x64    # 按实际路径
mkdir -p "$APP/updates"
cp MEditor-hotfix-<tag>.tar.gz "$APP/updates/"
# 然后正常重启：./meditor.sh（或桌面图标）
# 应用会短暂退出并交给独立更新器（autoupdate.sh）换装，随后自动重新拉起：
#   成功 → 删除升级包；失败 → 整体回滚、保留升级包，在 updates/update-error.log
#   写失败档案（可发回分析），autoupdate.log / launcher.log 可查执行与启动痕迹
```

兜底（更新通道失败时手工替换）：`sh upgrade.sh <升级包路径>`（安装根内，走同一条验签链）。

### 3.4 增量包验收

增量包不重跑 kylin 仿真（那是对全量包的）；验收 = **演练**：

```bash
cd client
node packaging/rehearse-update.mjs release-artifacts/linux/MEditor-hotfix-<tag>.tar.gz
```

176 断言（构造场景 + 待验真包）全过才算交付：壳形态静态断言（移交分支/fail-closed/先验签后解包）/ 成功换装（整目录替换清旧/文件级合入/seq 落账/删包/经启动器重启）/ 坏签名・非信任密钥・缺签名・哈希不符・布局违规・缺入口・坏入口・老安装缺 TCB 拒装 / 降级重放隔离 / 中途失败整体回滚 / 启动器缺席不崩 / 陈旧 entry 自愈 / 跳版本自足・基线过旧・墓碑继承 / 打包闸（自足性 + 面半吊子 + 版本位×内容核对三态）/ 面基线核对（干净机落状态・FACE_GAP 精确提示・锚不一致拒装）/ **真包真锚试装**（N：清单验签+零脚本+路径越界核对；P：模拟安装根真换装成功——证明交付的这个包今天就能装）。

**打前自检三件**：① 壳脚本 LF（组装/演练对包内脚本 CR 有断言；`.gitattributes` 已固化 `*.sh eol=lf`）；② index.html 改写复核（stage 后 grep 不得有 `src="/assets/`）；③ 字节一致性（`tar xzOf <包> <路径> | sha256sum` vs 源构建产物对拍——vite 缓存、旧 dist 混入靠这步兜住）。

## 4. 版本台账（立册即维护，每次签包前后必须对账）

**规则**：①版本 a.b.c——只动前端/壳升 c；MEditor 无 b 面（升 b 会被拒）；a 变走全量。**全量包版本号跟随当前最新增量版本**（三处同步）。②seq 全局严格递增，跨批对账——出包前先查本表 + `release-artifacts/linux/` 现存包内 `UPDATE-MANIFEST.json` 的 seq 最大值。③version 倒退 = 机器拒收。**台账只进不删，权威口径 = 包内 UPDATE-MANIFEST.json（文件名会骗人，清单不会）**。

| version | seq | 日期 | 包 | 携带面 | 备注 |
|---|---|---|---|---|---|
| 0.1.9 | — | 2026-12-17 | 全量（electron tar.gz 126,028,326B · sha256 见产物目录） | 全部 | 麒麟链首个全量基线；增量包顶层前缀自此固定为 `MEditor-0.1.9-linux-x64/`；kylin 仿真 22/22 断言全绿 |
| 0.1.10 | 2026121701 | 2026-12-17 | rehearsal（3,153,xxxB · sha256 `03eccedc…fe9c6`） | app | **演练标定包**——与 0.1.9 全量同内容（首次演练用真包真锚走通 N/P）；作为台账首条占位，正式功能热修从下一 seq 起 |
| 0.1.10 | 2026122001 | 2026-12-20 | hotfix（2,924,830B · sha256 `2150d55f…41f7`） | app | **正式功能热修**：公式块/行内公式源码输入框光标不可见修复（`ProseMirror-hideselection` 的 `caret-color: transparent` 被 textarea/input 继承）。面摘要 `c69d5383…` → `ce0dedee…`，dist 整目录替换，演练 176/176 全绿。Windows 安装包同版 0.1.10（`MEditor_0.1.10_x64-setup.exe`，sha256 `d52f7c21…5385`） |

## 5. 在案坑（每条都有实证，打包前过一遍）

1. **ELECTRON_DISABLE_SANDBOX 无条件打开**：免安装形态 chrome-sandbox 无 setuid 位（家目录常挂 nosuid），沙箱必炸。启动器 `export ELECTRON_DISABLE_SANDBOX=1` + 壳内 `app.commandLine.appendSwitch('no-sandbox')` + `app.disableHardwareAcceleration()` + `disable-gpu-compositing`（国产平台 GPU 初始化即退的经典坑）+ `--class meditor`（WM_CLASS 归组）。**壳改动不得移除这四件**。
2. **MSYS 路径转换**：Git Bash 里 docker run 的挂载参数会被 MSYS 改写——所有 docker 命令前缀 `MSYS_NO_PATHCONV=1`，宿主路径用 `$(pwd -W)`。
3. **增量包 index.html 相对路径改写**：vite 产物 `/assets/` 绝对引用，Electron `loadFile` file:// 下找不到——必须改写为 `./dist/assets/`。组装脚本有改写复核闸；stage 手工组装时用上面的 Node 片段（含改写失败即抛错）。
4. **MSYS_NO_PATHCONV 与包路径解析**：verify-portable.sh 支持裸文件名（兼容挂 release-artifacts/linux 与挂 client 根两种布局）——挂载点不同导致 `PKGDIR` 探测为空 = 全断言假 NO（2026-12-17 首轮验收实证）。结果文件写 `release-artifacts/linux/test-result.txt`。
5. **POSIX grep 的 `\r` 是字面 r、dash 不认 `$'\r'`**：CRLF 检测必须用 `CR=$(printf '\r'); grep -q "$CR"`——两种"顺手写法"都会把含 `$rel` 的行误判成 CRLF（假阳性 FATAL，2026-12-17 组装首跑实证；文件本身是干净的 LF）。
6. **安全闸拦截 bash 写壳文件**：用 Bash 的 sed/cp 改 `electron-linux/app/*`、`packaging/**` 会被拦——壳文件与脚本一律走 Write/Edit；打包 stage 这类构建产物用 `node -e` 落盘。
7. **contextIsolation 下 preload 不能直接赋值 `window.__TAURI_INTERNALS__`**（落在隔离世界，页面主世界看不见）——必须 `contextBridge.exposeInMainWorld`。前端 `isTauri()` 判 `'__TAURI_INTERNALS__' in window`，shim 缺席 = 一切回退浏览器态（图片恒内嵌、文件打不开）。
8. **拖拽区语义差**：Tauri `data-tauri-drag-region` 只作用于标注元素本身；Chromium 的 `-webkit-app-region: drag` 会连子树一起拖——shim 里必须 `[data-tauri-drag-region] * { -webkit-app-region: no-drag }`，否则页签/菜单/窗口钮被拖拽吞掉点击。
9. **kylin 仿真无窗口管理器**：`xdotool windowclose` 的 WM_DELETE 消息无人派发（窗口关不掉，不是缺陷）；关停链断言走 Ctrl+W（XTEST 全局注入 + 先 `windowfocus`——Chromium 忽略 XSendEvent 合成按键）关掉全部页签触发记事本式退出。**会话快照断言要认「最后存活的页签」**：转发打开的第二个文件是活动页签先被关，快照留的是第一个文件（2026-12-17 SESSION_SAVED 首轮假 NO 实证）。
10. **关停顺序**：`close_now` → `win.destroy()` → window-all-closed → quit；`win.close()` 才走拦截链（close-requested → 前端 save_session → close_now）。页面未就绪（did-finish-load 前）不拦截——避免启动即关的死锁。
11. **run_upload_command 的命令模板由壳侧配置持有**（`upload-command.json`），不经 IPC 逐次传命令体——与 Rust 侧同一安全口径，别在 shim 里开「逐次传命令」的参数面。
12. **tsdown/vite 缓存陷阱**：改了源码但 `npm run build` 秒完成时，核对 `dist/` mtime 与内容（grep 新函数名）；交付前字节一致性对拍（rehearsal N 场景核对包内=仓内逐字节）。
13. **打包前先核对源码→产物新鲜度**：`git status` 看未提交改动，`ls -la` 对比 mtime，凡源码比产物新就重跑构建。MEditor 无引擎 chunk 成组问题（ibuddy 坑④不适用），但 vite 哈希资产每次构建全量更名——**增量包必须带齐 dist/assets 整目录**（整目录替换语义清旧，两代混存 = 陈旧 entry 白屏）。
14. **b 位当前禁用**：`faces.json` minorFaces 为空——想升 b 位（0.1.x → 0.2.x）会被面闸拒绝（退出码 7）。这是设计：b 保留给未来引擎/模型面；引入新面时三处同步（faces.json + update-verify 夹具 + rehearse X 场景的幻影面改真面）。
15. **CSP/协议面**：Tauri 版 CSP 由 tauri.conf 管；Electron 版 file:// 页面无 CSP，图片走 `convertFileSrc → file://` 直载（shim 内实现）。前端若新增 asset:// 协议依赖（如 fetch 本地文件），Electron 侧需要注册 privileged scheme—— presently XHR/fetch file:// 被 Chromium 拦，`read_file_bytes` invoke 是唯一合规读取通道。
16. **执行器宿主兼容**：autoupdate.sh 验签用 `ELECTRON_RUN_AS_NODE=1 $ROOT/electron`（麒麟上无系统 node 依赖）；演练场（Git Bash 宿主）electron 不在场回落 PATH node——rehearse 在 Windows 宿主跑的根基。

## 6. 交付清单模板

每次打完包，向用户报告：产物路径 + 字节数 + SHA-256 + 基线要求（全量/增量各写什么）+ 目标机替换步骤 + 验收结果（全量包附 kylin 仿真 22 断言表；增量包附演练 176 断言结论）。诚实留档：已知限制（如 Windows 无免安装形态、无升级服务器通道）、未覆盖面。

## 7. 已知边界（v1 未移植，需要时再立项）

- **升级服务器 / latest.json / 一步到位选包**（ibuddy 的 make-latest.mjs + update-plan.mjs + 客户端检查端点）：MEditor 无引擎端点面，自动更新通道 = updates/ 目录 + upgrade.sh 手动入口；要上静态分发时按 ibuddy §3.6 移植。
- **Linux deb / Android APK**：走 Tauri 官方交叉链，与本 skill 的桌面两条链独立。
- **托盘/开机自启**：MEditor 无托盘语义（关窗=退出，会话自动暂存），启动器不注册 autostart——与 Windows 版行为一致，别照抄 ibuddy。
