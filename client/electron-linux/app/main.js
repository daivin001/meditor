/**
 * main.js — MEditor Linux 壳(Electron 免安装形态)
 *
 * 前端 dist 与 Windows Tauri 版同源零改动:本壳经 preload.js 补齐 Tauri API 契约
 * (__TAURI_INTERNALS__ shim),并把 Rust 侧(src-tauri/src/lib.rs)的命令面逐一对齐:
 *   文件读写(UTF-8 优先 GB18030 兜底)/ stat / 主题目录扫描 / 会话暂存 /
 *   图片落盘(save_image_asset)/ 图床上传(http_post_json + 自定义命令)/
 *   资源管理器定位(壳内升级为 shell.showItemInFolder,Linux 可用)/
 *   关闭拦截(meditor://close-requested → 前端暂存会话 → close_now)/
 *   启动载荷(frontend_ready:CLI .md 路径 + 未保存页签会话)/
 *   单实例(二次启动转发 .md 路径 meditor://open-file + 唤窗)。
 *
 * 麒麟在案坑(ibuddy 同源实证,壳改动不得移除):
 *   - ELECTRONDisableSandbox/no-sandbox:免安装形态 chrome-sandbox 无 setuid 位
 *     (家目录常挂 nosuid),沙箱必炸;
 *   - disableHardwareAcceleration + disable-gpu-compositing:国产平台(海光/兆芯)
 *     GPU 初始化即退 → 黑屏,软件渲染纯 UI 场景无压力;
 *   - --class meditor:WM_CLASS 与 .desktop StartupWMClass 一致(任务栏归组/可钉)。
 *
 * 自动更新(增量链):启动早期扫 <安装根>/updates/*.tar.gz,把 autoupdate.sh 复制到
 * 临时目录以独立会话拉起并随即退出(外置更新器在壳完全退出后验签→换装→经 meditor.sh
 * 重启)。执行器三件(autoupdate.sh/update-verify.mjs/update-pubkey.pem)只随全量包
 * 安装,壳只从 __dirname 取——绝不从升级包取;进程内换装通道**不提供**(fail-closed)。
 */
const { app, BrowserWindow, ipcMain, dialog, shell, Menu, screen } = require('electron');
const { spawn, spawnSync } = require('child_process');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const os = require('os');
const dns = require('dns').promises;
const net = require('net');

// 免安装形态 chrome-sandbox 无 setuid 位——禁用 Chromium 沙箱兜底启动
app.commandLine.appendSwitch('no-sandbox');
// 国产平台(海光/兆芯 + 老 mesa)无 GLES3/EGL 硬件加速能力:GPU 进程初始化即退,
// 合成器跟着黑屏——直接关硬件加速走软件渲染
app.disableHardwareAcceleration();
app.commandLine.appendSwitch('disable-gpu-compositing');
// WM_CLASS 与 .desktop 的 StartupWMClass 一致(任务栏归组/固定图标的前提)
app.commandLine.appendSwitch('class', 'meditor');

// 单实例(与 Tauri 版 tauri-plugin-single-instance 同语义):二次启动转发 .md 路径并唤窗
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
}

const ROOT = path.resolve(__dirname, '../..');
// 数据目录(XDG data home → home 兜底)/MEditor:session.json/themes/upload-command.json
// + Electron 缓存归此目录(卸载即净,不写 ~/.config)
const DATA_DIR = path.join(
  process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'),
  'MEditor'
);
app.setPath('userData', DATA_DIR);

// ---------- 日志落盘(排障通道):<安装根>/shell.log,5MB 滚动;写失败降级 console ----------

const LOG_PATH = path.join(ROOT, 'shell.log');
const LOG_MAX_BYTES = 5 * 1024 * 1024;
let logStream = null;
let logBytes = 0;
let logBroken = false;

function rotateLog() {
  try {
    if (fs.existsSync(LOG_PATH) && fs.statSync(LOG_PATH).size < LOG_MAX_BYTES) return;
    const old = `${LOG_PATH}.1`;
    if (fs.existsSync(old)) fs.unlinkSync(old);
    fs.renameSync(LOG_PATH, old);
    if (logStream) { try { logStream.end(); } catch (e) { /* 尽力而为 */ } }
    logStream = fs.createWriteStream(LOG_PATH, { flags: 'a' });
    logStream.on('error', () => { logBroken = true; logStream = null; });
    logBytes = 0;
  } catch (e) {
    logBroken = true;
    logStream = null;
  }
}

function openLogStream() {
  try {
    logStream = fs.createWriteStream(LOG_PATH, { flags: 'a' });
    logStream.on('error', () => { logBroken = true; logStream = null; });
    logBytes = fs.existsSync(LOG_PATH) ? fs.statSync(LOG_PATH).size : 0;
    if (logBytes >= LOG_MAX_BYTES) rotateLog();
  } catch (e) {
    logBroken = true;
    logStream = null;
  }
}
openLogStream();

function log(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  try { console.log(line); } catch (e) { /* 终端不可用时仅落文件 */ }
  if (!logBroken && logStream) {
    try {
      logStream.write(line + '\n');
      logBytes += line.length + 1;
      if (logBytes >= LOG_MAX_BYTES) rotateLog();
    } catch (e) {
      logBroken = true;
    }
  }
}

/** 同步落盘(app.exit 前的关键行专用——流式 log 在立即退出时可能来不及 flush)。 */
function logSync(msg) {
  const line = `[${new Date().toISOString()}] ${msg}`;
  try { console.log(line); } catch (e) { /* 终端不可用 */ }
  try { fs.appendFileSync(LOG_PATH, line + String.fromCharCode(10)); } catch (e) { /* 只读包根等:尽力 */ }
}
process.on('uncaughtException', (err) => log(`[shell] uncaughtException: ${err && err.stack}`));
process.on('unhandledRejection', (err) => log(`[shell] unhandledRejection: ${err && (err.stack || err)}`));

// ---------- 自动更新(增量链,外置更新器) ----------
// 用户把升级包(make-update.mjs 出的带签名清单 tar.gz)放进 <安装根>/updates/,重启应用
// 即自动换装:壳发现待应用包 → 复制 autoupdate.sh 到临时目录独立会话拉起 → 壳退出;
// 更新器等壳真正退出后验签 → 解包 → 逐文件哈希校验 → 换装(失败整体回滚)→ 经
// meditor.sh 重启。为什么外置:换装进程若是被替换的 Electron 自身,退出/重启时序
// (单实例锁、relaunch 绕启动器)任何一环出问题,用户看到的就是「更新后直接退出」。

const UPDATE_DIR = path.join(ROOT, 'updates');
const UPDATE_ERROR_LOG = path.join(UPDATE_DIR, 'update-error.log');

/** 追加升级失败档案(结构化文本,可直接读/发回分析)。 */
function writeUpdateError(tarball, err) {
  const lines = [
    '==== MEditor 升级失败档案 ====',
    `时间: ${new Date().toISOString()}`,
    `升级包: ${tarball}`,
    '失败阶段: handoff(壳向执行器移交)',
    `错误: ${err && (err.stack || err.message || String(err))}`,
    `安装根: ${ROOT}`,
    `平台: ${process.platform} ${process.arch}  electron=${process.versions.electron}`,
    `shell 日志: ${LOG_PATH}`,
    '==== 保留升级包,未做任何删除;修复问题后可重启重试 ====',
    '',
  ];
  try {
    fs.mkdirSync(UPDATE_DIR, { recursive: true });
    fs.appendFileSync(UPDATE_ERROR_LOG, lines.join('\n'), 'utf8');
  } catch (e) {
    log(`[update] 无法写失败档案 ${UPDATE_ERROR_LOG}: ${e && e.message}`);
  }
}

/** 换装移交给外置更新器(autoupdate.sh):复制到临时目录 → 独立会话拉起 → 壳退出。
 *  执行器**只随应用安装**(可信计算基),壳只从 __dirname 取,绝不从升级包取。 */
function tryHandOffUpdate(tarball) {
  const script = path.join(__dirname, 'autoupdate.sh');
  if (!fs.existsSync(script)) {
    log('[update] autoupdate.sh absent — refusing to apply unsigned (install a full package first)');
    return false;
  }
  try {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'meditor-autoupdate-'));
    const copy = path.join(dir, 'autoupdate.sh');
    fs.copyFileSync(script, copy);
    fs.chmodSync(copy, 0o755);
    const args = [copy, '--root', ROOT, '--package', tarball,
      '--parent-pid', String(process.pid), '--launcher', path.join(ROOT, 'meditor.sh')];
    const child = spawn('/bin/sh', args, { detached: true, stdio: 'ignore' });
    child.on('error', (e) => log(`[update] autoupdate spawn error: ${e && e.message}`));
    if (!child.pid) {
      log('[update] autoupdate.sh failed to start');
      return false;
    }
    child.unref();
    logSync(`[update] handed off ${path.basename(tarball)} to autoupdate.sh (updater pid=${child.pid}) — exiting for external install`);
    return true;
  } catch (e) {
    log(`[update] handoff failed: ${e && (e.stack || e.message)}`);
    writeUpdateError(tarball, e);
    return false;
  }
}

let handOffExit = false;

function applyPendingUpdates() {
  let pending;
  try {
    if (!fs.existsSync(UPDATE_DIR)) return;
    // .applied.tar.gz = 旧壳改名幂等残包;.obsolete.tar.gz = 更新器判定的过期包——都跳过
    pending = fs.readdirSync(UPDATE_DIR)
      .filter((f) => f.endsWith('.tar.gz') && !f.endsWith('.applied.tar.gz') && !f.endsWith('.obsolete.tar.gz'))
      .sort();
  } catch (e) {
    log(`[update] scan failed: ${e && e.message}`);
    return;
  }
  if (pending.length === 0) return;
  if (process.env.MEDITOR_SKIP_UPDATE === '1') {
    // 更新器失败后重启旧应用时置位:本次启动不再自动应用同一个包(避免坏包循环),
    // 用户下次正常启动再重试。
    log('[update] MEDITOR_SKIP_UPDATE=1 — leaving pending package for next normal start');
    return;
  }
  if (tryHandOffUpdate(path.join(UPDATE_DIR, pending[0]))) {
    handOffExit = true;
    return;
  }
  // 执行器缺席/拉起失败:fail-closed——升级包保留、本次启动照常(不设进程内通道,
  // 未签名的换装一条口子都不留;排障看 shell.log 与 updates/update-error.log)
  log(`[update] ${pending[0]} pending but handoff failed — package kept, starting normally`);
}

// ---------- CLI .md 参数(文件关联/拖到启动器):从 argv 摸出第一个存在的 .md 路径 ----------

function findMdArg(argv) {
  for (const arg of argv) {
    if (!arg || arg.startsWith('-')) continue;
    try {
      const resolved = path.resolve(arg);
      if (/\.(md|markdown|mdx)$/i.test(resolved) && fs.statSync(resolved).isFile()) return resolved;
    } catch (e) { /* 不存在/不可 stat:跳过 */ }
  }
  return null;
}
let startupMdPath = null;

// ---------- Rust 命令面移植(lib.rs 同语义) ----------

// ---------- 文件域许可表(对应 Tauri 的 fs scope):渲染进程跑不可信 Markdown,
// IPC 文件访问只允许用户亲手经壳中介过的文件域——CLI 启动文件 / 打开·保存对话框
// 结果 / 拖入文件 / 会话恢复页签,及其所在目录(相对图片、${文档名}.assets、
// 导出内嵌图)。渲染层自报的任意路径一律拒绝;路径越界抛错(fail-closed)。

const allowedFileRoots = new Set();

// 许可域持久化(DATA_DIR/file-roots.json):跨会话保留用户打开过的文件域,
// 「最近文件」等历史入口重开旧文件才放行。写入只发生在壳中介的登记点
// (对话框/拖放/CLI/单实例转发),渲染进程不可注入;条目上限 200 防无限增长。
const FILE_ROOTS_PATH = path.join(DATA_DIR, 'file-roots.json');
const FILE_ROOTS_MAX = 200;
let fileRootsPersistTimer = null;

function persistFileRoots() {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const roots = Array.from(allowedFileRoots).slice(-FILE_ROOTS_MAX);
    fs.writeFileSync(FILE_ROOTS_PATH, JSON.stringify({ roots }, 'utf8'));
  } catch (e) { /* 写失败不致命:丢的只是跨会话域,本会话内仍然放行 */ }
}

function scheduleFileRootsPersist() {
  if (fileRootsPersistTimer) return;
  fileRootsPersistTimer = setTimeout(() => {
    fileRootsPersistTimer = null;
    persistFileRoots();
  }, 300);
}

function loadPersistedFileRoots() {
  try {
    const parsed = JSON.parse(fs.readFileSync(FILE_ROOTS_PATH, 'utf8'));
    if (Array.isArray(parsed.roots)) parsed.roots.forEach((r) => allowedFileRoots.add(canonicalDir(r)));
  } catch (e) { /* 首次启动无文件 */ }
}

/** 归一目录:absolute(新文件所在目录可能尚不存在,realtime 会抛错故用 resolve);
 *  符号链接绕过域检查是已知残留风险(单用户桌面编辑器,面=用户已触达的文件域)。 */
function canonicalDir(p) {
  return path.resolve(String(p));
}

/** 登记一个用户触达的文件路径(登记其所在目录域),并持久化供后续会话放行。 */
function registerFilePath(p) {
  const raw = String(p ?? '').trim();
  if (!raw) return;
  const before = allowedFileRoots.size;
  allowedFileRoots.add(canonicalDir(raw));
  if (allowedFileRoots.size !== before) scheduleFileRootsPersist();
}

/** 校验 IPC 来的路径在许可域内(DATA_DIR 为壳内部数据,恒允许);否则抛错。 */
function assertPathAllowed(rawPath) {
  const raw = String(rawPath ?? '');
  if (raw.includes('\0') || /[\u0001-\u001f]/.test(raw)) {
    throw new Error('路径包含非法控制字符');
  }
  const resolved = path.resolve(raw);
  if (resolved === DATA_DIR || resolved.startsWith(DATA_DIR + path.sep)) return;
  for (const root of allowedFileRoots) {
    if (resolved === root || resolved.startsWith(root + path.sep)) return;
  }
  throw new Error(`路径不在已打开文件的许可域内:${path.basename(resolved) || resolved}`);
}

// 启动即载入上一会话的许可域(DATA_DIR 恒允许,本文件自身在域内无忧)
loadPersistedFileRoots();

/** 读取文本文件:UTF-8 优先,失败按 GB18030 兜底解码(Windows 旧中文 .md 常见)。 */
function readTextLossy(filePath) {
  const bytes = fs.readFileSync(filePath);
  const stripped = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
    ? bytes.subarray(3)
    : bytes;
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(stripped);
  } catch (e) { /* 回落 GB18030 */ }
  try {
    return new TextDecoder('gb18030', { fatal: true }).decode(stripped);
  } catch (e) {
    throw new Error('文件不是有效的 UTF-8 或 GB18030 文本');
  }
}

/** 清理文件名:取 base 名,仅保留常见安全字符,其余替换为下划线(lib.rs 同款)。 */
function sanitizeFilename(name) {
  const base = String(name ?? 'image').split(/[\\/]/).pop() || 'image';
  const cleaned = base.replace(/[^\p{L}\p{N}._\- ()]/gu, '_').trim();
  return cleaned || 'image';
}

/** 按空白切分命令模板(支持引号包裹的带空格路径/参数;lib.rs 同款)。 */
function splitCommandTemplate(command) {
  const parts = [];
  let current = '';
  let quote = null;
  for (const ch of String(command ?? '')) {
    if (quote) {
      if (ch === quote) quote = null;
      else current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (current) parts.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  if (current) parts.push(current);
  return parts;
}

function sessionPath() {
  return path.join(DATA_DIR, 'session.json');
}

function uploadCommandConfigPath() {
  return path.join(DATA_DIR, 'upload-command.json');
}

function getUploadCommandConfig() {
  try {
    const value = JSON.parse(fs.readFileSync(uploadCommandConfigPath(), 'utf8'));
    return typeof value.command === 'string' ? value.command : '';
  } catch (e) {
    return '';
  }
}

/** 自定义上传命令(Typora 同款约定):模板 + 图片路径追加为末参;stdout 取第一个
 *  http(s) 链接。命令模板从本机配置读取,不经 IPC 逐次传命令体(lib.rs 同语义)。 */
function runUploadCommand(imagePath) {
  const command = getUploadCommandConfig();
  const parts = splitCommandTemplate(command);
  if (parts.length === 0) {
    throw new Error('未配置自定义上传命令(设置 → 图片 → 上传命令)');
  }
  const [program, ...args] = parts;
  const output = spawnSync(program, [...args, imagePath], { encoding: 'buffer' });
  const stdout = output.stdout ? output.stdout.toString('utf8') : '';
  if ((output.status ?? 1) !== 0 && stdout.trim() === '') {
    const stderr = output.stderr ? output.stderr.toString('utf8').trim() : '';
    throw new Error(`上传命令失败:${stderr}`);
  }
  const token = stdout
    .split(/\s+/)
    .find((t) => t.startsWith('http://') || t.startsWith('https://'));
  if (!token) {
    throw new Error('上传命令未输出图片链接(stdout 需包含 http(s) URL)');
  }
  return token.replace(/^["']|["',)]$/g, '');
}

// 图床地址仅允许本机/内网服务(SSRF 收敛):PicGo server 是本机/局域网 HTTP 服务,
// 放行公网地址等于给渲染进程开一个任意 POST 出口。回环 + RFC1918 私网 + ULA。
function isAllowedImageBedIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  const s = ip.toLowerCase();
  if (s === '::1') return true;
  if (s.startsWith('fc') || s.startsWith('fd')) return true; // ULA fc00::/7
  if (s.startsWith('::ffff:')) return isAllowedImageBedIp(s.slice(7)); // v4 映射
  return false;
}

/** 校验图床 URL:http/https、无凭据、解析出的所有 IP 都在本机/内网段
 *  (DNS 解析校验后 fetch 仍会再解析一次,rebinding 残留窗口为已知限制)。 */
async function assertImageBedUrl(rawUrl) {
  let url;
  try {
    url = new URL(String(rawUrl ?? ''));
  } catch {
    throw new Error('图床地址无效');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error('图床仅支持 http/https 地址');
  }
  if (url.username || url.password) {
    throw new Error('图床地址不应包含登录凭据');
  }
  const hostname = url.hostname.replace(/^\[/, '').replace(/\]$/, '');
  let addresses;
  if (net.isIP(hostname)) {
    addresses = [hostname];
  } else {
    try {
      addresses = (await dns.lookup(hostname, { all: true })).map((a) => a.address);
    } catch {
      throw new Error('图床主机无法解析');
    }
  }
  if (addresses.length === 0 || !addresses.every(isAllowedImageBedIp)) {
    throw new Error('图床地址仅允许本机/内网服务(127.x、10.x、172.16-31.x、192.168.x、fc00::/7)');
  }
}

async function httpPostJson(url, body) {
  await assertImageBedUrl(url);
  const text = String(body ?? '');
  if (text.length > 1000000) {
    throw new Error('请求体过大(上限 1MB)');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30000);
  try {
    const response = await fetch(String(url), {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: text,
      signal: controller.signal
    });
    return await response.text();
  } catch (e) {
    throw new Error(`请求失败:${e && (e.message || e)}`);
  } finally {
    clearTimeout(timer);
  }
}

/** 图片字节落盘到文档旁 `${文档名}.assets/`(重名自动追加序号),返回 markdown
 *  相对引用与绝对路径(lib.rs save_image_asset 同语义)。docPath 必须在许可域内,
 *  落盘目标包含性二次校验(文件名已无分隔符,此处兜底)。 */
function saveImageAsset({ docPath, fileName, bytes }) {
  assertPathAllowed(docPath);
  const dir = path.dirname(String(docPath));
  const stem = path.basename(String(docPath)).replace(/\.[^.]*$/, '') || 'document';
  const assetsDir = path.join(dir, `${stem}.assets`);
  fs.mkdirSync(assetsDir, { recursive: true });
  const base = sanitizeFilename(fileName);
  const ext = path.extname(base);
  const stemName = path.basename(base, ext) || 'image';
  let candidate = base;
  let counter = 1;
  while (fs.existsSync(path.join(assetsDir, candidate))) {
    candidate = ext ? `${stemName}-${counter}${ext}` : `${stemName}-${counter}`;
    counter += 1;
  }
  const target = path.join(assetsDir, candidate);
  const contained = path.resolve(assetsDir) + path.sep;
  if (!path.resolve(target).startsWith(contained)) {
    throw new Error('图片落盘路径越界');
  }
  fs.writeFileSync(target, Buffer.from(bytes ?? []));
  return {
    relative: `./${stem}.assets/${candidate.split(path.sep).join('/')}`,
    absolute: target
  };
}

function statFile(filePath) {
  try {
    const meta = fs.statSync(String(filePath));
    return { mtimeMs: meta.mtimeMs, size: meta.size };
  } catch (e) {
    return null;
  }
}

function listDirFiles({ dir, ext }) {
  const lowerExt = String(ext ?? '').toLowerCase();
  try {
    return fs.readdirSync(String(dir), { withFileTypes: true })
      .filter((e) => e.isFile() && e.name.toLowerCase().endsWith(lowerExt))
      .map((e) => e.name)
      .sort();
  } catch (e) {
    return [];
  }
}

// ---------- Tauri 内建插件面(window / dialog / path / event) ----------

let win = null;
let quitting = false;
let forceClose = false;
let pageLoaded = false;

// 事件注册表:eventId → {event, handlerId};派发经 webContents.send('meditor:event',...)
const eventHandlers = new Map();
let eventSeq = 1;

function emitEvent(name, payload) {
  if (!win || win.isDestroyed()) return;
  for (const [eventId, handler] of eventHandlers) {
    if (handler.event !== name) continue;
    win.webContents.send('meditor:event', name, payload, eventId, handler.handlerId);
  }
}

/** BaseDirectory 数字枚举(@tauri-apps/api path.js)→ 壳目录。前端只消费
 *  appLocalDataDir(=DATA_DIR);其余给 XDG 常规位,未映射的明确报错。 */
function resolveBaseDirectory(directory) {
  switch (Number(directory)) {
    case 4: // Data → ~/.local/share
    case 5: // LocalData → ~/.local/share
      return path.join(process.env.XDG_DATA_HOME || path.join(os.homedir(), '.local', 'share'));
    case 15: // AppLocalData → 数据目录(与 Tauri ${localDataDir}/${identifier} 同位)
    case 16: // AppCache → 缓存归 userData(卸载即净)
    case 17: // AppCache
      return DATA_DIR;
    case 3: // Config → ~/.config
      return process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
    case 7: // Download
      return app.getPath('downloads');
    case 19: // Temp
      return os.tmpdir();
    default:
      throw new Error(`此基目录在 Linux 壳未映射:${directory}`);
  }
}

/** plugin-dialog buttons 形态 → Electron 按钮文案数组。message 子命令返回**所点按钮
 *  文案**(ask 拿它跟 okLabel 全等比较得布尔)。 */
function resolveDialogButtons(buttons, fallback) {
  if (buttons === undefined || buttons === null) return fallback;
  if (typeof buttons === 'string') {
    if (buttons === 'YesNo') return ['Yes', 'No'];
    if (buttons === 'OkCancel') return ['OK', 'Cancel'];
    if (buttons === 'YesNoCancel') return ['Yes', 'No', 'Cancel'];
    if (buttons === 'Ok') return ['OK'];
    return fallback;
  }
  if ('ok' in buttons && 'cancel' in buttons && 'yes' in buttons && 'no' in buttons) {
    return [buttons.yes, buttons.no, buttons.cancel];
  }
  if ('ok' in buttons && 'cancel' in buttons) return [buttons.ok, buttons.cancel];
  if ('ok' in buttons) return [buttons.ok];
  return fallback;
}

function dialogKind(kind) {
  return kind === 'info' || kind === 'warning' || kind === 'error' ? kind : 'none';
}

async function dialogMessage(args) {
  const buttons = resolveDialogButtons(args.buttons, ['OK']);
  const { response } = await dialog.showMessageBox(win, {
    message: String(args.message ?? ''),
    title: args.title ? String(args.title) : undefined,
    type: dialogKind(args.kind),
    buttons,
    defaultId: 0,
    cancelId: buttons.length > 1 ? buttons.length - 1 : 0,
    noLink: true
  });
  return buttons[response] ?? buttons[0];
}

async function dialogOpen(args) {
  const options = args.options ?? {};
  const properties = ['openFile', 'treatPackageAsDirectory'];
  if (options.directory) properties.splice(0, 1, 'openDirectory');
  if (options.multiple) properties.push('multiSelections');
  const filters = Array.isArray(options.filters)
    ? options.filters.map((f) => ({ name: String(f.name ?? ''), extensions: (f.extensions ?? []).map((e) => String(e)) }))
    : undefined;
  const result = await dialog.showOpenDialog(win, {
    properties,
    filters,
    defaultPath: options.defaultPath ? String(options.defaultPath) : undefined,
    title: options.title ? String(options.title) : undefined
  });
  if (result.canceled || result.filePaths.length === 0) return null;
  // 用户亲手选中的文件 → 登记许可域(后续 read/write/save_image_asset 才放行)
  result.filePaths.forEach(registerFilePath);
  return options.multiple ? result.filePaths : result.filePaths[0];
}

async function dialogSave(args) {
  const options = args.options ?? {};
  const filters = Array.isArray(options.filters)
    ? options.filters.map((f) => ({ name: String(f.name ?? ''), extensions: (f.extensions ?? []).map((e) => String(e)) }))
    : undefined;
  const result = await dialog.showSaveDialog(win, {
    filters,
    defaultPath: options.defaultPath ? String(options.defaultPath) : undefined,
    title: options.title ? String(options.title) : undefined
  });
  if (result.canceled || !result.filePath) return null;
  registerFilePath(result.filePath);
  return result.filePath;
}

/** 启动载荷:CLI .md 路径 + 未保存页签会话(frontend_ready 同语义)。 */
function frontendReady() {
  const payload = {};
  if (startupMdPath) {
    try {
      payload.path = startupMdPath;
      payload.markdown = readTextLossy(startupMdPath);
    } catch (e) {
      log(`[shell] CLI 文件读取失败 ${startupMdPath}: ${e && e.message}`);
      delete payload.path;
    }
  }
  try {
    const raw = fs.readFileSync(sessionPath(), 'utf8');
    const session = JSON.parse(raw);
    const hasTabs = Array.isArray(session.tabs) && session.tabs.length > 0;
    const legacy = typeof session.markdown === 'string';
    // 会话恢复的页签路径登记许可域(恢复时前端会重读这些文件)
    if (hasTabs) {
      for (const tab of session.tabs) {
        if (tab && typeof tab.filePath === 'string' && tab.filePath) registerFilePath(tab.filePath);
      }
    }
    if (hasTabs || legacy) payload.session = session;
  } catch (e) { /* 无会话/坏会话:全新启动 */ }
  return payload;
}

// ---------- 命令路由(Tauri 内建插件 + 应用命令同一入口) ----------

const appCommands = {
  read_file: (args) => {
    assertPathAllowed(args.path);
    return readTextLossy(String(args.path));
  },
  write_file: (args) => {
    assertPathAllowed(args.path);
    fs.writeFileSync(String(args.path), String(args.contents ?? ''), 'utf8');
    return null;
  },
  read_file_bytes: (args) => {
    assertPathAllowed(args.path);
    return Array.from(fs.readFileSync(String(args.path)));
  },
  stat_file: (args) => {
    assertPathAllowed(args.path);
    return statFile(args.path);
  },
  set_title: (args) => {
    if (win && !win.isDestroyed()) win.setTitle(String(args.title ?? 'MEditor'));
    return null;
  },
  close_now: () => {
    forceClose = true;
    if (win && !win.isDestroyed()) win.destroy();
    return null;
  },
  frontend_ready: () => frontendReady(),
  save_session: (args) => {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(sessionPath(), JSON.stringify(args.session ?? null), 'utf8');
    return null;
  },
  clear_session: () => {
    try { fs.rmSync(sessionPath(), { force: true }); } catch (e) { /* 尽力 */ }
    return null;
  },
  save_image_asset: (args) => saveImageAsset(args),
  write_temp_bytes: (args) => {
    const dir = path.join(os.tmpdir(), 'meditor-upload');
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, sanitizeFilename(args.fileName));
    // sanitizeFilename 已剥分隔符;落点包含性兜底(只允许写入上传暂存目录)。
    if (!path.resolve(target).startsWith(path.resolve(dir) + path.sep)) {
      throw new Error('暂存路径越界');
    }
    fs.writeFileSync(target, Buffer.from(args.bytes ?? []));
    return target;
  },
  http_post_json: (args) => httpPostJson(args.url, args.body),
  run_upload_command: (args) => {
    // 上传命令只吃壳暂存目录里的图片路径:渲染进程不得借用户配置的命令
    // 读传任意路径(命令模板由壳侧 upload-command.json 持有,不经 IPC)。
    const imagePath = String(args.imagePath ?? '');
    const uploadDir = path.resolve(path.join(os.tmpdir(), 'meditor-upload')) + path.sep;
    if (!path.resolve(imagePath).startsWith(uploadDir)) {
      throw new Error('上传图片路径不在暂存目录内');
    }
    return runUploadCommand(imagePath);
  },
  get_upload_command_config: () => getUploadCommandConfig(),
  set_upload_command_config: (args) => {
    const command = String(args.command ?? '').trim();
    if ([...command].length > 4000) throw new Error('上传命令过长(上限 4000 字符)');
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(uploadCommandConfigPath(), JSON.stringify({ command }), 'utf8');
    return null;
  },
  list_dir_files: (args) => {
    assertPathAllowed(args.dir);
    return listDirFiles(args);
  },
  ensure_dir: (args) => {
    fs.mkdirSync(String(args.dir), { recursive: true });
    return null;
  },
  // Rust 版是 Windows-only(报「仅支持 Windows」);壳内升级为 shell.showItemInFolder
  reveal_in_shell: (args) => {
    shell.showItemInFolder(String(args.path));
    return null;
  }
};

async function routeInvoke(cmd, args) {
  switch (cmd) {
    // ---- 事件插件 ----
    case 'plugin:event|listen': {
      const eventId = eventSeq;
      eventSeq += 1;
      eventHandlers.set(eventId, { event: String(args.event), handlerId: Number(args.handler) });
      return eventId;
    }
    case 'plugin:event|unlisten':
      eventHandlers.delete(Number(args.eventId));
      return null;
    case 'plugin:event|emit':
    case 'plugin:event|emit_to':
      // 壳内拖放(preload)经 emit_to 回注 tauri://drag-drop;渲染层 emit 未用
      emitEvent(String(args.event), args.payload);
      return null;
    // ---- 窗口插件 ----
    case 'plugin:window|minimize':
      if (win && !win.isDestroyed()) win.minimize();
      return null;
    case 'plugin:window|toggle_maximize':
    case 'plugin:window|internal_toggle_maximize':
      if (win && !win.isDestroyed()) {
        if (win.isMaximized()) win.unmaximize();
        else win.maximize();
      }
      return null;
    case 'plugin:window|is_maximized':
      return win && !win.isDestroyed() ? win.isMaximized() : false;
    case 'plugin:window|close':
      // 与系统关窗同一条拦截链:close-requested → 前端暂存会话 → close_now
      if (win && !win.isDestroyed()) win.close();
      return null;
    case 'plugin:window|start_dragging':
      return null; // 拖拽由 preload 的 CSS app-region 承接
    // ---- 对话框插件 ----
    case 'plugin:dialog|open':
      return dialogOpen(args);
    case 'plugin:dialog|save':
      return dialogSave(args);
    case 'plugin:dialog|message':
      return dialogMessage(args);
    // ---- 路径插件 ----
    case 'plugin:path|resolve_directory':
      return resolveBaseDirectory(args.directory);
    default: {
      const command = appCommands[cmd];
      if (!command) throw new Error(`壳未实现的命令:${cmd}`);
      return command(args ?? {});
    }
  }
}

// ---------- 窗口 ----------

function showWindow() {
  if (!win) { createWindow(); return; }
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function createWindow() {
  pageLoaded = false;
  win = new BrowserWindow({
    width: 1280,
    height: 900,
    minWidth: 640,
    minHeight: 420,
    center: true,
    icon: path.join(__dirname, 'icon.png'),
    // 无边框形态(对齐 Tauri/Windows 版):无系统标题栏/菜单,窗口钮与拖拽区全由
    // 前端自绘(preload 的 CSS app-region + 窗口 IPC 驱动)
    frame: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  Menu.setApplicationMenu(null);
  win.loadFile(path.join(__dirname, 'index.html'));
  win.once('ready-to-show', () => win.show());
  // 渲染层故障取证(白板排障:页面资源/崩溃可判)
  win.webContents.on('did-fail-load', (_e, code, desc, url) => {
    log(`[render] did-fail-load code=${code} desc=${desc} url=${url}`);
  });
  win.webContents.on('render-process-gone', (_e, details) => {
    log(`[render] render-process-gone reason=${details && details.reason} exitCode=${details && details.exitCode}`);
  });
  win.webContents.on('did-finish-load', () => {
    pageLoaded = true;
    log('[render] did-finish-load');
  });
  // 阻止拖入文件被默认导航(preload 已 preventDefault,此处双保险)
  win.webContents.on('will-navigate', (e) => e.preventDefault());
  // 外链一律转系统浏览器(渲染层 window.open 不在应用内开窗);仅放行 http/https
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:\/\//i.test(url)) {
      shell.openExternal(url).catch((e) => log(`[shell] open-external failed: ${e && e.message}`));
    }
    return { action: 'deny' };
  });
  // 关闭拦截(Rust CloseRequested 同语义):前端暂存会话后调 close_now。
  // 页面未就绪(启动即关)不拦截,避免「关不掉」死锁。
  win.on('close', (e) => {
    if (!quitting && !forceClose && pageLoaded) {
      e.preventDefault();
      emitEvent('meditor://close-requested', null);
    }
  });
  // 尺寸变化 → tauri://resize(前端 onResized 只拿它当触发器,isMaximized 走回程)
  win.on('resize', () => {
    if (!win || win.isDestroyed()) return;
    const [width, height] = win.getContentSize();
    const scale = screen.getDisplayMatching(win.getBounds()).scaleFactor || 1;
    emitEvent('tauri://resize', {
      width: Math.round(width * scale),
      height: Math.round(height * scale)
    });
  });
  win.on('closed', () => { win = null; });
}

// ---------- 生命周期 ----------

if (gotLock) {
  app.on('second-instance', (_event, argv) => {
    // 文件关联双击第二个 .md:转发路径给已开窗口(meditor://open-file)+ 唤窗
    const mdPath = findMdArg(argv);
    if (mdPath) {
      registerFilePath(mdPath);
      emitEvent('meditor://open-file', mdPath);
    }
    showWindow();
  });

  app.whenReady().then(() => {
    log(`[shell] app ready — electron=${process.versions.electron} root=${ROOT} singleInstance=${gotLock} dataDir=${DATA_DIR}`);
    // 自动更新放在开窗之前:换装完的壳由重启后的新进程加载;移交成功即退出
    applyPendingUpdates();
    if (handOffExit) {
      logSync('[update] external updater running — shell exiting');
      app.exit(0);
      return;
    }
    ipcMain.handle('meditor:invoke', async (event, cmd, args) => {
      // IPC 只接受主窗口渲染进程(preload 隔离世界)的调用;其他 frame/来源一律拒绝
      if (!win || win.isDestroyed() || event.sender !== win.webContents) {
        throw new Error('IPC 调用来源不被允许');
      }
      try {
        const value = await routeInvoke(cmd, args);
        return { ok: true, value };
      } catch (err) {
        // Rust 命令面错误串原样回传(preload 以原始字符串抛出,String(err) 逐字一致)
        return { ok: false, error: err && err.message !== undefined ? String(err.message) : String(err) };
      }
    });
    // preload 拖放:真实拖入路径登记许可域(先登记后合成 tauri://drag-drop 事件)
    ipcMain.on('meditor:register-paths', (event, paths) => {
      if (!win || win.isDestroyed() || event.sender !== win.webContents) return;
      if (!Array.isArray(paths)) return;
      paths.forEach(registerFilePath);
    });
    startupMdPath = findMdArg(process.argv.slice(1));
    if (startupMdPath) registerFilePath(startupMdPath);
    createWindow();
  });

  app.on('window-all-closed', () => {
    app.quit();
  });

  app.on('before-quit', () => {
    quitting = true;
  });
}
