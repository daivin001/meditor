#!/usr/bin/env node
/**
 * 升级包换装演练（升级包验收项——与全量包 kylin 仿真互补：那套验「应用活着」，
 * 这套验「换装机器」）。在宿主模拟安装根上真跑 `sh autoupdate.sh`，覆盖：
 *   成功换装（整目录替换 / 文件级合入 / seq 落账 / 删包 / 经启动器重启）
 *   四类拒跑：① 签名不符 ② 缺签名（未签名包） ③ 降级/重放（seq 不高于已装）
 *              ④ 载荷哈希与清单不符
 *   另有：布局违规 / 换装中途失败整体回滚 / 启动器缺席 / 陈旧 entry 自愈 /
 *        缺 index 拒装 / index 引用缺失资产拒装 / 老安装缺执行器拒装 /
 *        跳版本自足 / 基线过旧 / 墓碑继承 / 打包闸（自足性 + 面模型）/
 *        面基线核对（干净机落状态 / FACE_GAP 精确提示 / 锚不一致拒装）/
 *        待验真实包（验签 + 载荷核对 + 真信任锚真试装）。
 *
 * 演练用**一次性测试密钥对**（本次运行内生成，私钥不出内存、不落仓），
 * 并把它派生出的公钥写进模拟安装根的 resources/app/update-pubkey.pem——
 * 于是「验签通过/拒绝」走的是与真机完全同一条代码路径（真机换的是仓内正式公钥）。
 *
 * 用法（client/ 下，Git Bash —— 依赖 GNU tar 的 --force-local 与 sh）：
 *   node packaging/rehearse-update.mjs [待验包.tar.gz]
 * 退出码：0 = 全场景通过；1 = 有断言失败 / 包不可读 / 构造场景失败。
 *
 * MEditor 与 ibuddy 版的差异：无引擎 sidecar / 无模型面（面注册表只有 app 面，
 * b 位禁用变更）；壳无进程内换装兜底通道（fail-closed，比 ibuddy 更收紧）；
 * 升级服务器选包链（make-latest/update-plan）v1 未移植，场景 AA 缺席。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const CLIENT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const REPO_UPDATER = path.join(CLIENT, 'electron-linux', 'app', 'autoupdate.sh');
const REPO_VERIFIER = path.join(CLIENT, 'electron-linux', 'app', 'update-verify.mjs');
const REPO_SHELL = path.join(CLIENT, 'electron-linux', 'app', 'main.js');
const UPDATER_REL = 'resources/app/autoupdate.sh';
const VERIFIER_REL = 'resources/app/update-verify.mjs';
const ANCHOR_REL = 'resources/app/update-pubkey.pem';
const SHELL_REL = 'resources/app/main.js';
const INDEX_REL = 'resources/app/index.html';

const pkgArg = process.argv[2] ? path.resolve(process.argv[2]) : '';
const PKG = pkgArg;
const PKG_NAME = PKG ? path.basename(PKG) : '';
/** 增量包固定顶层目录（make-update.mjs 约定 = 首个全量包的顶层名；历史包/当前包一致）。 */
const HOTFIX_TOP_DIR = 'MEditor-0.1.9-linux-x64';

const results = [];
let failed = 0;
// REHEARSE_DEBUG=1：失败项即时打印（缺省只在收尾汇总——中途抛异常时看不到已失败的项与原因）
const DEBUG = process.env.REHEARSE_DEBUG === '1';
function check(scene, name, ok, detail = '') {
  results.push({ scene, name, ok, detail });
  if (!ok) {
    failed += 1;
    if (DEBUG) console.error(`✗ [${scene}] ${name}${detail ? `\n    ${String(detail).trim().split('\n').slice(-6).join('\n    ')}` : ''}`);
  }
}

function tar(args, opts = {}) {
  return spawnSync('tar', ['--force-local', ...args], { encoding: opts.encoding === null ? undefined : 'utf8', ...opts });
}
function sh(args) {
  return spawnSync('sh', args, { encoding: 'utf8', timeout: 120_000 });
}
/** 后台启动器是异步的：轮询等它落痕（最多 5s）。Node 无同步 sleep——用短命子进程。 */
function waitForFile(file, timeoutMs = 5_000) {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    if (fs.existsSync(file)) return true;
    spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},30)']);
  }
  return fs.existsSync(file);
}

// ---------------------------------------------------------------- 一次性测试密钥对
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
const TEST_PUB_PEM = publicKey.export({ type: 'spki', format: 'pem' });
const TEST_PRIV_PEM = privateKey.export({ type: 'pkcs8', format: 'pem' });
// 另一把只用于「用非信任密钥签名」的场景
const OTHER_KEY = crypto.generateKeyPairSync('ed25519');

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'meditor-rehearse-'));
const scriptPath = path.join(tmpRoot, 'autoupdate.sh');
fs.writeFileSync(scriptPath, fs.readFileSync(REPO_UPDATER, 'utf8'), { mode: 0o755 });

console.log(`演练对象：${PKG_NAME || '(仅构造场景)'}`);
console.log(`执行器：仓库源 electron-linux/app/autoupdate.sh`);
console.log(`测试密钥：本次运行内生成的一次性 ed25519（公钥写入模拟安装根）\n`);

// ---------------------------------------------------------------- 场景构造工具
/** 构造一个「已安装的旧版本」安装根：旧壳/旧前端/哨兵 + 执行器 + 信任锚 + 假启动器。 */
function mkRoot(tag) {
  const root = fs.mkdtempSync(path.join(tmpRoot, `root-${tag}-`));
  fs.mkdirSync(path.join(root, 'resources', 'app', 'dist', 'assets'), { recursive: true });
  fs.mkdirSync(path.join(root, 'updates'), { recursive: true });
  fs.writeFileSync(path.join(root, 'resources', 'app', 'main.js'), '// OLD SHELL');
  fs.writeFileSync(path.join(root, 'resources', 'app', 'preload.js'), '// OLD PRELOAD');
  fs.writeFileSync(path.join(root, 'resources', 'app', 'index.html'), '<html>OLD</html>');
  fs.writeFileSync(path.join(root, 'resources', 'app', 'OLD-SENTINEL.txt'), 'keep me');
  // 旧一代哈希资产 / 未使用的 dist/index.html（全量包历史遗留）
  fs.writeFileSync(path.join(root, 'resources', 'app', 'dist', 'assets', 'index-OLD.js'), 'old js');
  fs.writeFileSync(path.join(root, 'resources', 'app', 'dist', 'assets', 'index-OLD.css'), 'old css');
  fs.writeFileSync(path.join(root, 'resources', 'app', 'dist', 'index.html'), '<html>OLD DIST INDEX</html>');
  // 执行器与信任锚（随应用安装的可信计算基 —— 演练里从仓库源放进去）
  fs.writeFileSync(path.join(root, VERIFIER_REL), fs.readFileSync(REPO_VERIFIER, 'utf8'));
  fs.writeFileSync(path.join(root, ANCHOR_REL), TEST_PUB_PEM);
  const launcher = path.join(root, 'meditor.sh');
  fs.writeFileSync(launcher, '#!/bin/sh\n'
    + 'printf \'skip=%s %s\\n\' "${MEDITOR_SKIP_UPDATE:-0}" "$*" >> "$(dirname "$0")/restart.log"\n',
  { mode: 0o755 });
  return root;
}

/**
 * 面模型夹具：演练里的「面」用与仓内注册表同构的最小定义。
 *   app = resources/app（壳 + dist）—— c 位管辖，每包携带。
 *   （MEditor 无引擎/模型面；X 场景为了驱动 FACE_GAP 机器会在清单里放一个幻影面——
 *    验签器读的是清单本身，与注册表无关，机器语义照常受验。）
 */
const FACE_DEFS = {
  app: { paths: ['resources/app'], owner: 'patch' },
};
function faceDigestOf(list) {
  const h = crypto.createHash('sha256');
  for (const f of [...list].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    h.update(`${f.path}\t${f.sha256}\t${f.mode}\n`);
  }
  return h.digest('hex');
}
/** 字符串内容的 sha256（面库存构造用）。 */
function sha256Of(content) {
  return crypto.createHash('sha256').update(content).digest('hex');
}
/** 由「本包携带的文件」+「继承的 inventory」算出面清单（与打包侧同构）。 */
function buildFaces(carriedFiles, inherit) {
  const out = {};
  for (const [name, def] of Object.entries(FACE_DEFS)) {
    const inPkg = carriedFiles.filter((f) => def.paths.some((p) => f.path === p || f.path.startsWith(`${p}/`)));
    const carried = inPkg.length > 0;
    const inventory = carried
      ? inPkg.map((f) => ({ path: f.path, sha256: f.sha256, mode: f.mode }))
      : (inherit && inherit[name] ? inherit[name].inventory : null);
    if (!inventory) continue;
    out[name] = {
      owner: def.owner,
      carried,
      digest: faceDigestOf(inventory),
      files: inventory.length,
      inventory,
    };
  }
  return out;
}

/**
 * 造一个「完整 app 面」的打包暂存树（供 make-update 的面闸使用）。
 * 面模型要求每个包都整面携带 app 面 —— 按真实全量包的 resources/app 结构造齐：
 * requiredPaths 全件 + dist/assets（哈希资产）；升级包零脚本（执行器三件与
 * upgrade.sh 不随包——安装根由夹具预置老件）。
 * @returns {string} topDir
 */
function fullAppFaceStage(tag, extra = {}) {
  const stage = fs.mkdtempSync(path.join(tmpRoot, `stage-face-${tag}-`));
  const topDir = path.join(stage, 'MEditor-rehearse-linux-x64');
  const files = {
    'resources/app/main.js': `// shell ${tag}\n`,
    'resources/app/preload.js': `// preload ${tag}\n`,
    'resources/app/package.json': `{"name":"meditor-linux-shell","version":"${tag}"}\n`,
    'resources/app/index.html': `<html>${tag}</html>\n`,
    'resources/app/icon.png': `PNG-${tag}`,
    'resources/app/dist/assets/index-1.js': `console.log('${tag}')`,
    'resources/app/dist/assets/index-1.css': `:root{--v:'${tag}'}`,
    ...extra,
  };
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(topDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return topDir;
}

const TAB = '\t';
/**
 * 构造一个升级包（清单 + ed25519 签名 + 载荷）。
 * @param {object} opt
 *   files      {relPath: content}  载荷文件（相对安装根）
 *   replaceDirs []                 整目录替换的相对路径
 *   delete      []                 删除的相对路径
 *   seq         string              单调序号（反回滚）
 *   key         PEM                 签名私钥（默认测试私钥）
 *   skipSig     bool                只出清单不出签名（缺签名场景）
 *   tamper      bool                签名后篡改清单字节（坏签名场景）
 *   tamperFile  string              签名后篡改该载荷文件（哈希不符场景）
 *   extraTop    string              额外塞一个顶层目录（布局违规场景）
 *   faces       bool                清单带面模型（面基线核对场景）
 *   facesSpec   {name: faceInfo}    显式面规格（幻影面场景）
 *   history     []                  升级记录（逐版：version/seq/faces/package）
 *   anchorSha256 string             清单声明的锚摘要（不一致即拒装场景）
 *   minUpdater  number              执行器版本闸
 */
function buildPkg(opt) {
  const top = opt.top || 'MEditor-rehearse-linux-x64';
  const stage = fs.mkdtempSync(path.join(tmpRoot, 'stage-'));
  const topDir = path.join(stage, top);
  fs.mkdirSync(topDir, { recursive: true });
  for (const [rel, content] of Object.entries(opt.files || {})) {
    const full = path.join(topDir, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  // 清单
  const list = [];
  const walk = (dir, base) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      const rel = base ? `${base}/${entry.name}` : entry.name;
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile()) {
        const stat = fs.statSync(full);
        const sha = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
        const exec = stat.mode & 0o111;
        list.push({
          path: rel,
          sha256: sha,
          mode: (exec ? 0o755 : 0o644).toString(8).padStart(4, '0'),
        });
      }
    }
  };
  walk(topDir, '');
  list.sort((a, b) => (a.path < b.path ? -1 : 1));
  const manifest = {
    schema: 1,
    seq: String(opt.seq || '1'),
    version: opt.version || '0.1.9-rehearse',
    minUpdater: opt.minUpdater || 1,
    minBaseSeq: opt.minBaseSeq || 0,
    keyId: opt.keyId || 'rehearse',
    createdAt: new Date().toISOString(),
    replaceDirs: opt.replaceDirs || [],
    delete: opt.delete || [],
    files: list,
  };
  if (opt.faces) {
    manifest.faces = opt.facesSpec || buildFaces(list, opt.inheritFaces);
    manifest.history = opt.history || [];
    manifest.anchorSha256 = opt.anchorSha256 === undefined ? null : opt.anchorSha256;
  }
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  const signer = crypto.createPrivateKey(opt.key || TEST_PRIV_PEM);
  const signature = crypto.sign(null, manifestBytes, signer);
  const manifestPath = path.join(topDir, 'UPDATE-MANIFEST.json');
  const sigPath = path.join(topDir, 'UPDATE-MANIFEST.sig');
  if (opt.tamper) {
    // 改一个字节 → 签名不再匹配（清单仍然是合法 JSON，模拟「包被改过」）
    const tampered = Buffer.from(manifestBytes.toString('utf8').replace('"version"', '"Version"'), 'utf8');
    fs.writeFileSync(manifestPath, tampered);
  } else {
    fs.writeFileSync(manifestPath, manifestBytes);
  }
  if (!opt.skipSig) fs.writeFileSync(sigPath, `${signature.toString('base64')}\n`);
  if (opt.tamperFile) {
    const full = path.join(topDir, opt.tamperFile);
    fs.appendFileSync(full, '\n// tampered after signing\n');
  }
  const out = path.join(stage, `${top}.tar.gz`);
  const packed = tar(['--owner=0', '--group=0', '-czf', out, '-C', stage, top]);
  if (packed.status !== 0) throw new Error(`tar 失败：${packed.stderr}`);
  if (opt.extraTop) {
    // 布局违规：顶层塞第二个目录（签名与清单都不受影响，拦在布局检查）
    const other = path.join(stage, opt.extraTop);
    fs.mkdirSync(other, { recursive: true });
    fs.writeFileSync(path.join(other, 'x.txt'), 'x');
    const out2 = path.join(stage, `${top}-two-tops.tar.gz`);
    const packed2 = tar(['--owner=0', '--group=0', '-czf', out2, '-C', stage, top, opt.extraTop]);
    if (packed2.status !== 0) throw new Error(`tar 失败：${packed2.stderr}`);
    return out2;
  }
  return out;
}

function putPkg(root, src, name) {
  const dest = path.join(root, 'updates', name || path.basename(src));
  fs.copyFileSync(src, dest);
  return dest;
}

function runUpdater(root, pkgPath, extra = []) {
  const r = sh([scriptPath, '--root', root, '--package', pkgPath,
    '--parent-pid', '999999', '--launcher', path.join(root, 'meditor.sh'), ...extra]);
  waitForFile(path.join(root, 'restart.log'));
  return r;
}
function restartLine(root) {
  const file = path.join(root, 'restart.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}
function errorLog(root) {
  const file = path.join(root, 'updates', 'update-error.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}
function updateLog(root) {
  const file = path.join(root, 'updates', 'autoupdate.log');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}
function readRel(root, rel) {
  const file = path.join(root, rel);
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
}
function dirLeftovers(root, prefix) {
  const dir = path.join(root, 'updates');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => f.startsWith(prefix)) : [];
}
function installedSeq(root) {
  const file = path.join(root, 'updates', '.installed-seq');
  return fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim() : '';
}

/** 标准载荷：一个前端入口 + 一个资产（MEditor 无引擎件）。 */
function standardFiles(tag) {
  return {
    [INDEX_REL]: `<html><script type="module" src="./dist/assets/index-${tag}.js"></script></html>`,
    [`resources/app/dist/assets/index-${tag}.js`]: `console.log('${tag}');`,
  };
}
const STD_REPLACE = ['resources/app/dist'];

// ---------------------------------------------------------------- 壳形态静态断言
{
  const shellSource = fs.readFileSync(REPO_SHELL, 'utf8');
  const updaterSource = fs.readFileSync(REPO_UPDATER, 'utf8');
  check('0 壳形态', '壳含 autoupdate.sh 移交', /tryHandOffUpdate/.test(shellSource));
  check('0 壳形态', '移交成功即退出（handOffExit 分支）',
    /handOffExit/.test(shellSource) && /app\.exit\(0\)/.test(shellSource));
  check('0 壳形态', '执行器只从安装根取（不从升级包抽脚本）',
    !/extractPackageUpdater/.test(shellSource) && /path\.join\(__dirname, 'autoupdate\.sh'\)/.test(shellSource));
  check('0 壳形态', '无进程内换装通道（fail-closed：移交失败仅留痕照常启动）',
    /package kept, starting normally/.test(shellSource) && !/apply in-process/.test(shellSource));
  check('0 壳形态', '重扫器跳过残包后缀', /\.applied\.tar\.gz/.test(shellSource) && /\.obsolete\.tar\.gz/.test(shellSource));
  check('0 壳形态', '失败重启置位 MEDITOR_SKIP_UPDATE 被尊重',
    /MEDITOR_SKIP_UPDATE/.test(shellSource));
  check('0 壳形态', '执行器带清单验签调用', /update-verify\.mjs/.test(updaterSource) && /UPDATE-MANIFEST/.test(updaterSource));
  check('0 壳形态', '执行器先验签后解包（signature 阶段在 extract 之前）',
    updaterSource.indexOf("STAGE='signature'") > 0
    && updaterSource.indexOf("STAGE='signature'") < updaterSource.indexOf("STAGE='extract'"));
  check('0 壳形态', '执行器声明执行器版本（minUpdater 闸）', /UPDATER_VERSION=\d+/.test(updaterSource));
}

try {
  // ============ A 成功换装（签名包） ============
  {
    const root = mkRoot('A');
    const pkg = buildPkg({ files: standardFiles('A'), replaceDirs: STD_REPLACE, seq: '101' });
    const pkgPath = putPkg(root, pkg);
    const r = runUpdater(root, pkgPath);
    check('A 成功换装', '更新器退出码 0', r.status === 0, r.stderr);
    check('A 成功换装', '升级包已删除', !fs.existsSync(pkgPath));
    check('A 成功换装', '未写失败档案', !fs.existsSync(path.join(root, 'updates', 'update-error.log')));
    check('A 成功换装', 'index.html 已换装', readRel(root, INDEX_REL).includes('index-A.js'));
    check('A 成功换装', 'index.html 引用的资产在场',
      fs.existsSync(path.join(root, 'resources', 'app', 'dist', 'assets', 'index-A.js')));
    check('A 成功换装', '包里没有的旧文件保留（文件级合入）',
      readRel(root, 'resources/app/OLD-SENTINEL.txt') === 'keep me');
    check('A 成功换装', '旧 dist 资产已清理（整目录替换）',
      !fs.existsSync(path.join(root, 'resources', 'app', 'dist', 'assets', 'index-OLD.js'))
      && !fs.existsSync(path.join(root, 'resources', 'app', 'dist', 'assets', 'index-OLD.css')));
    check('A 成功换装', '未使用的 dist/index.html 已清理',
      !fs.existsSync(path.join(root, 'resources', 'app', 'dist', 'index.html')));
    check('A 成功换装', '无 .new 残留',
      fs.readdirSync(path.join(root, 'resources', 'app')).every((f) => !f.endsWith('.new')));
    check('A 成功换装', '备份目录已清理', dirLeftovers(root, '.autoupdate-backup-').length === 0);
    check('A 成功换装', 'seq 已落账（反回滚基线）', installedSeq(root) === '101', installedSeq(root));
    check('A 成功换装', '上次应用清单已留档',
      fs.existsSync(path.join(root, 'updates', 'last-applied-manifest.json')));
    check('A 成功换装', '经启动器重启（skip=0）', /skip=0/.test(restartLine(root)), restartLine(root));
    check('A 成功换装', 'autoupdate.log 记 applied',
      /applied/.test(updateLog(root)) && /package removed/.test(updateLog(root)));
    check('A 成功换装', '日志有验签通过记录', /signature OK seq=101/.test(updateLog(root)));
  }

  // ============ B 坏签名（清单被改过）→ 拒跑 ============
  {
    const root = mkRoot('B');
    const pkg = buildPkg({ files: standardFiles('B'), replaceDirs: STD_REPLACE, seq: '102', tamper: true });
    const pkgPath = putPkg(root, pkg);
    const r = runUpdater(root, pkgPath);
    const logText = errorLog(root);
    check('B 坏签名', '拒绝换装（退出码 1）', r.status === 1, `rc=${r.status}`);
    check('B 坏签名', '失败阶段 signature', /失败阶段: signature/.test(logText), logText.slice(-200));
    check('B 坏签名', '档案写明签名不符', /签名不符|签名\/清单校验未通过/.test(logText));
    check('B 坏签名', '升级包保留', fs.existsSync(pkgPath));
    check('B 坏签名', '已装文件不动', readRel(root, SHELL_REL) === '// OLD SHELL');
    check('B 坏签名', '未落 seq（未应用）', installedSeq(root) === '');
    check('B 坏签名', '失败重启置 skip=1', /skip=1/.test(restartLine(root)), restartLine(root));
  }

  // ============ B2 用非信任密钥签名 → 拒跑（等价于攻击者自制包） ============
  {
    const root = mkRoot('B2');
    const pkg = buildPkg({
      files: standardFiles('B2'),
      replaceDirs: STD_REPLACE,
      seq: '103',
      key: OTHER_KEY.privateKey.export({ type: 'pkcs8', format: 'pem' }),
    });
    const pkgPath = putPkg(root, pkg);
    const r = runUpdater(root, pkgPath);
    const logText = errorLog(root);
    check('B2 非信任密钥', '拒绝换装（退出码 1）', r.status === 1, `rc=${r.status}`);
    check('B2 非信任密钥', '失败阶段 signature', /失败阶段: signature/.test(logText));
    check('B2 非信任密钥', '档案写明签名不符', /签名不符|签名\/清单校验未通过/.test(logText));
    check('B2 非信任密钥', '升级包保留', fs.existsSync(pkgPath));
    check('B2 非信任密钥', '已装文件不动', readRel(root, SHELL_REL) === '// OLD SHELL');
  }

  // ============ C 缺签名（未签名包）→ 拒跑 ============
  {
    const root = mkRoot('C');
    const pkg = buildPkg({ files: standardFiles('C'), replaceDirs: STD_REPLACE, seq: '104', skipSig: true });
    const pkgPath = putPkg(root, pkg);
    const r = runUpdater(root, pkgPath);
    const logText = errorLog(root);
    check('C 缺签名', '拒绝换装（退出码 1）', r.status === 1, `rc=${r.status}`);
    check('C 缺签名', '失败阶段 signature', /失败阶段: signature/.test(logText));
    check('C 缺签名', '档案写明未签名包一律拒绝', /未签名升级包一律拒绝换装/.test(logText));
    check('C 缺签名', '升级包保留', fs.existsSync(pkgPath));
    check('C 缺签名', '已装文件不动', readRel(root, SHELL_REL) === '// OLD SHELL');
    check('C 缺签名', '失败重启置 skip=1', /skip=1/.test(restartLine(root)), restartLine(root));
  }

  // ============ D 降级/重放（seq 不高于已装）→ 隔离为 .obsolete.tar.gz（不是失败） ============
  {
    const root = mkRoot('D');
    const first = buildPkg({ files: standardFiles('D1'), replaceDirs: STD_REPLACE, seq: '200' });
    const firstPath = putPkg(root, first);
    const r1 = runUpdater(root, firstPath);
    check('D 降级', '基线包安装成功', r1.status === 0, r1.stderr);
    check('D 降级', '基线 seq=200 已落账', installedSeq(root) === '200', installedSeq(root));
    const older = buildPkg({ files: standardFiles('D2'), replaceDirs: STD_REPLACE, seq: '199' });
    const olderPath = putPkg(root, older);
    const r2 = runUpdater(root, olderPath);
    check('D 降级', '过期包退出码 0（不是失败）', r2.status === 0, `rc=${r2.status}`);
    check('D 降级', '过期包被隔离为 .obsolete.tar.gz',
      fs.existsSync(olderPath.replace('.tar.gz', '.obsolete.tar.gz')), olderPath);
    check('D 降级', '原包名不存在', !fs.existsSync(olderPath));
    check('D 降级', '无失败档案（过期不是错误）',
      !fs.existsSync(path.join(root, 'updates', 'update-error.log')));
    check('D 降级', 'seq 未被回退', installedSeq(root) === '200', installedSeq(root));
    check('D 降级', '已装内容仍是基线版本', readRel(root, INDEX_REL).includes('index-D1.js'));
  }

  // ============ D2 同一包重放（seq 相同）→ 同样隔离 ============
  {
    const root = mkRoot('D2');
    const pkg = buildPkg({ files: standardFiles('D2R'), replaceDirs: STD_REPLACE, seq: '210' });
    const pkgPath = putPkg(root, pkg);
    const r1 = runUpdater(root, pkgPath);
    check('D2 重放', '首次安装成功', r1.status === 0, r1.stderr);
    const again = putPkg(root, pkg, 'replay.tar.gz');
    const r2 = runUpdater(root, again);
    check('D2 重放', '重放被隔离（退出码 0）', r2.status === 0, `rc=${r2.status}`);
    check('D2 重放', '重放包被隔离', fs.existsSync(again.replace('.tar.gz', '.obsolete.tar.gz')), again);
    check('D2 重放', 'seq 未变', installedSeq(root) === '210', installedSeq(root));
  }

  // ============ E 载荷哈希与清单不符 → 拒跑（不落盘） ============
  {
    const root = mkRoot('E');
    const pkg = buildPkg({
      files: standardFiles('E'),
      replaceDirs: STD_REPLACE,
      seq: '220',
      tamperFile: `resources/app/dist/assets/index-E.js`,
    });
    const pkgPath = putPkg(root, pkg);
    const r = runUpdater(root, pkgPath);
    const logText = errorLog(root);
    check('E 哈希不符', '拒绝换装（退出码 1）', r.status === 1, `rc=${r.status}`);
    check('E 哈希不符', '失败阶段 verify', /失败阶段: verify/.test(logText), logText.slice(-200));
    check('E 哈希不符', '档案写明暂存校验未通过', /暂存校验未通过/.test(logText));
    check('E 哈希不符', '升级包保留', fs.existsSync(pkgPath));
    check('E 哈希不符', '已装文件不动', readRel(root, SHELL_REL) === '// OLD SHELL');
    check('E 哈希不符', '旧 dist 资产仍在（未被半途换装）',
      fs.existsSync(path.join(root, 'resources', 'app', 'dist', 'assets', 'index-OLD.js')));
  }

  // ============ F 布局违规（多顶层目录）→ 拒跑 ============
  {
    const root = mkRoot('F');
    const pkg = buildPkg({
      files: standardFiles('F'),
      replaceDirs: STD_REPLACE,
      seq: '230',
      extraTop: 'MEditor-evil-linux-x64',
    });
    const pkgPath = putPkg(root, pkg);
    const r = runUpdater(root, pkgPath);
    const logText = errorLog(root);
    check('F 布局违规', '拒绝换装（退出码 1）', r.status === 1, `rc=${r.status}`);
    check('F 布局违规', '被拒（unexpected archive layout）', /unexpected archive layout/.test(logText));
    check('F 布局违规', '包保留', fs.existsSync(pkgPath));
    check('F 布局违规', '安装根未被写入',
      !fs.existsSync(path.join(root, 'MEditor-evil-linux-x64')));
  }

  // ============ G 换装中途失败 → 整体回滚 ============
  {
    const root = mkRoot('G');
    // 载荷里把 resources/app/main.js 做成目录 → 落盘时 cp 失败 → 触发回滚
    const pkg = buildPkg({
      files: {
        ...standardFiles('G'),
        'resources/app/main.js/placeholder': 'dir where file exists',
      },
      replaceDirs: STD_REPLACE,
      seq: '240',
    });
    const pkgPath = putPkg(root, pkg);
    const r = runUpdater(root, pkgPath);
    const logText = errorLog(root);
    check('G 回滚', '换装失败（退出码 1）', r.status === 1, `rc=${r.status}`);
    check('G 回滚', '失败阶段 install', /失败阶段: install/.test(logText), logText.slice(-300));
    check('G 回滚', '已替换的 index.html 被还原', readRel(root, INDEX_REL) === '<html>OLD</html>');
    check('G 回滚', 'main.js 未被破坏', readRel(root, SHELL_REL) === '// OLD SHELL');
    check('G 回滚', '整目录替换也被回滚（旧 dist 资产恢复）',
      fs.existsSync(path.join(root, 'resources', 'app', 'dist', 'assets', 'index-OLD.js'))
      && !fs.existsSync(path.join(root, 'resources', 'app', 'dist', 'assets', 'index-G.js')));
    check('G 回滚', '升级包保留', fs.existsSync(pkgPath));
    check('G 回滚', '备份目录已清理', dirLeftovers(root, '.autoupdate-backup-').length === 0);
    check('G 回滚', '未落 seq', installedSeq(root) === '');
    check('G 回滚', '失败重启置 skip=1', /skip=1/.test(restartLine(root)), restartLine(root));
  }

  // ============ H 启动器缺席：换装照做，不重启、不崩 ============
  {
    const root = mkRoot('H');
    fs.rmSync(path.join(root, 'meditor.sh'), { force: true });
    const pkg = buildPkg({ files: standardFiles('H'), replaceDirs: STD_REPLACE, seq: '250' });
    const pkgPath = putPkg(root, pkg);
    const r = runUpdater(root, pkgPath);
    check('H 无启动器', '换装完成（包已删）', r.status === 0 && !fs.existsSync(pkgPath), r.stderr);
    check('H 无启动器', '不产生重启记录', !fs.existsSync(path.join(root, 'restart.log')));
    check('H 无启动器', 'autoupdate.log 记 launcher missing', /launcher missing/.test(updateLog(root)));
  }

  // ============ I 陈旧 entry（白屏现场）→ 新包自愈 ============
  {
    const root = mkRoot('I');
    fs.writeFileSync(path.join(root, INDEX_REL),
      '<html><script type="module" src="./dist/assets/index-MISSING.js"></script></html>');
    fs.rmSync(path.join(root, 'resources', 'app', 'dist', 'assets', 'index-OLD.js'), { force: true });
    const pkg = buildPkg({ files: standardFiles('I'), replaceDirs: STD_REPLACE, seq: '260' });
    const pkgPath = putPkg(root, pkg);
    const r = runUpdater(root, pkgPath);
    const html = readRel(root, INDEX_REL);
    check('I 陈旧 entry 自愈', '更新成功', r.status === 0 && !fs.existsSync(pkgPath), r.stderr);
    check('I 陈旧 entry 自愈', 'index.html 已换成新包',
      html !== '<html>OLD</html>' && !html.includes('index-MISSING.js'));
    check('I 陈旧 entry 自愈', '新 entry 引用的资产在场',
      fs.existsSync(path.join(root, 'resources', 'app', 'dist', 'assets', 'index-I.js')));
  }

  // ============ J 替换 dist 却不带 index.html → 拒装（入口会指向已删的旧资产） ============
  {
    const root = mkRoot('J');
    const files = standardFiles('J');
    delete files[INDEX_REL];
    const pkg = buildPkg({ files, replaceDirs: STD_REPLACE, seq: '270' });
    const pkgPath = putPkg(root, pkg);
    const r = runUpdater(root, pkgPath);
    const logText = errorLog(root);
    check('J 缺入口', '拒绝换装（退出码 1）', r.status === 1, `rc=${r.status}`);
    check('J 缺入口', '失败阶段 signature', /失败阶段: signature/.test(logText), logText.slice(-200));
    check('J 缺入口', '档案写明载荷缺 index.html', /缺 resources\/app\/index\.html/.test(logText));
    check('J 缺入口', '包保留', fs.existsSync(pkgPath));
    check('J 缺入口', '已装 index 未被动过', readRel(root, INDEX_REL) === '<html>OLD</html>');
  }

  // ============ K 包内 index 引用缺失资产 → 落盘后自洽校验失败 → 回滚 ============
  {
    const root = mkRoot('K');
    const pkg = buildPkg({
      files: {
        'resources/app/dist/assets/index-REAL.js': 'real',
        [INDEX_REL]: '<html><script type="module" src="./dist/assets/index-MISSING.js"></script></html>',
      },
      replaceDirs: ['resources/app/dist'],
      seq: '280',
    });
    const pkgPath = putPkg(root, pkg);
    const r = runUpdater(root, pkgPath);
    const logText = errorLog(root);
    check('K 坏入口', '拒绝换装（退出码 1）', r.status === 1, `rc=${r.status}`);
    check('K 坏入口', '失败阶段 verify', /失败阶段: verify/.test(logText), logText.slice(-200));
    check('K 坏入口', '档案写明入口引用缺失资产', /references missing asset/.test(logText));
    check('K 坏入口', '包保留', fs.existsSync(pkgPath));
    check('K 坏入口', 'index 已回滚为旧内容', readRel(root, INDEX_REL) === '<html>OLD</html>');
    check('K 坏入口', 'dist 已回滚（旧资产恢复）',
      fs.existsSync(path.join(root, 'resources', 'app', 'dist', 'assets', 'index-OLD.js')));
  }

  // ============ L 老安装缺执行器/信任锚 → 拒装（须先手动换全量包） ============
  {
    const root = mkRoot('L');
    fs.rmSync(path.join(root, VERIFIER_REL), { force: true });
    const pkg = buildPkg({ files: standardFiles('L'), replaceDirs: STD_REPLACE, seq: '290' });
    const pkgPath = putPkg(root, pkg);
    const r = runUpdater(root, pkgPath);
    const logText = errorLog(root);
    check('L 老安装', '拒绝换装（退出码 1）', r.status === 1, `rc=${r.status}`);
    check('L 老安装', '档案写明缺执行器', /缺少执行器/.test(logText), logText.slice(-200));
    check('L 老安装', '包保留', fs.existsSync(pkgPath));
  }
  {
    const root = mkRoot('L2');
    fs.rmSync(path.join(root, ANCHOR_REL), { force: true });
    const pkg = buildPkg({ files: standardFiles('L2'), replaceDirs: STD_REPLACE, seq: '291' });
    const pkgPath = putPkg(root, pkg);
    const r = runUpdater(root, pkgPath);
    const logText = errorLog(root);
    check('L 老安装', '缺信任锚时拒绝（退出码 1）', r.status === 1, `rc=${r.status}`);
    check('L 老安装', '档案写明缺信任锚', /缺少信任锚/.test(logText), logText.slice(-200));
  }

  // ============ M 应急通道 --allow-unsigned：显式放行未签名包 ============
  {
    const root = mkRoot('M');
    const pkg = buildPkg({ files: standardFiles('M'), replaceDirs: STD_REPLACE, seq: '300', skipSig: true });
    const pkgPath = putPkg(root, pkg);
    const r = runUpdater(root, pkgPath, ['--allow-unsigned']);
    check('M 应急通道', '显式放行后换装成功', r.status === 0, r.stderr);
    check('M 应急通道', '日志留痕 unsigned accepted', /unsigned package accepted/.test(updateLog(root)));
  }

  // ============ Q 跳版本自足包安装成功：v1(seq=100) 直接装 v3(seq=300, minBaseSeq=0, 全量自足) ============
  {
    const root = mkRoot('Q');
    const basePkg = buildPkg({
      files: {
        [INDEX_REL]: '<html>base</html>',
        'resources/app/dist/assets/index-base.js': 'base',
        [SHELL_REL]: '// shell base',
      },
      replaceDirs: ['resources/app/dist'],
      seq: '100',
    });
    const basePath = putPkg(root, basePkg);
    const r1 = runUpdater(root, basePath);
    check('Q 跳版本', '基线包安装成功', r1.status === 0, r1.stderr);
    const pkg = buildPkg({
      files: { ...standardFiles('Q'), [SHELL_REL]: '// shell Q' },
      replaceDirs: ['resources/app/dist'],
      seq: '300',
      minBaseSeq: 0,
    });
    const pkgPath = putPkg(root, pkg);
    const r2 = runUpdater(root, pkgPath);
    check('Q 跳版本', '自足包直接装在旧基线上成功', r2.status === 0, r2.stderr);
    check('Q 跳版本', 'seq 已落账为 300', installedSeq(root) === '300', installedSeq(root));
    check('Q 跳版本', '壳文件已更新为 v3 版本', readRel(root, SHELL_REL).includes('Q'));
  }

  // ============ R 基线过旧拒装：包声明 minBaseSeq=500，安装根 seq=100 → 拒装 ============
  {
    const root = mkRoot('R');
    const basePkg = buildPkg({
      files: { ...standardFiles('R1'), [SHELL_REL]: '// shell R1' },
      replaceDirs: STD_REPLACE,
      seq: '100',
    });
    const basePath = putPkg(root, basePkg);
    const r1 = runUpdater(root, basePath);
    check('R 基线过旧', '基线包安装成功', r1.status === 0, r1.stderr);
    check('R 基线过旧', 'seq 已落账为 100', installedSeq(root) === '100', installedSeq(root));
    const pkg = buildPkg({
      files: standardFiles('R2'),
      replaceDirs: STD_REPLACE,
      seq: '300',
      minBaseSeq: 500,
    });
    const pkgPath = putPkg(root, pkg);
    const r2 = runUpdater(root, pkgPath);
    const logText = errorLog(root);
    check('R 基线过旧', '拒绝安装（退出码 1）', r2.status === 1, `rc=${r2.status}`);
    check('R 基线过旧', '失败阶段 signature', /失败阶段: signature/.test(logText), logText.slice(-200));
    check('R 基线过旧', '档案提示基线过旧 / 中间版本', /基线过旧|中间版本/.test(logText), logText.slice(-200));
    check('R 基线过旧', '升级包保留', fs.existsSync(pkgPath));
    check('R 基线过旧', '已装文件不动', readRel(root, SHELL_REL).includes('R1'));
    check('R 基线过旧', 'seq 仍为 100', installedSeq(root) === '100', installedSeq(root));
  }

  // ============ S 降级包被隔离：已装 seq=300，放 seq=100 包 → 隔离为 .obsolete.tar.gz，不重启循环 ============
  {
    const root = mkRoot('S');
    const basePkg = buildPkg({ files: standardFiles('S1'), replaceDirs: STD_REPLACE, seq: '300' });
    const basePath = putPkg(root, basePkg);
    const r1 = runUpdater(root, basePath);
    check('S 降级隔离', '基线包安装成功', r1.status === 0, r1.stderr);
    check('S 降级隔离', 'seq 已落账为 300', installedSeq(root) === '300', installedSeq(root));
    const oldPkg = buildPkg({ files: standardFiles('S2'), replaceDirs: STD_REPLACE, seq: '100' });
    const oldPath = putPkg(root, oldPkg);
    const r2 = runUpdater(root, oldPath);
    check('S 降级隔离', '退出码 0（不是失败）', r2.status === 0, `rc=${r2.status}`);
    check('S 降级隔离', '旧包被隔离为 .obsolete.tar.gz', fs.existsSync(oldPath.replace('.tar.gz', '.obsolete.tar.gz')), oldPath);
    check('S 降级隔离', '原包名不存在', !fs.existsSync(oldPath));
    check('S 降级隔离', '无失败档案', !fs.existsSync(path.join(root, 'updates', 'update-error.log')));
    check('S 降级隔离', '不产生重启循环（退出码 0，应用正常）', installedSeq(root) === '300', installedSeq(root));
    check('S 降级隔离', '日志留痕隔离动作', /quarantining as \.obsolete\.tar\.gz/.test(updateLog(root)));
  }

  // ============ T 墓碑继承 + 跳版本 delete 生效：v1 带 file X，v3 继承 delete X → 跳 v2 直接装 v3 → X 被删 ============
  {
    const root = mkRoot('T');
    const baseFiles = { ...standardFiles('T1'), 'resources/app/obsolete-X.js': 'old X' };
    const basePkg = buildPkg({ files: baseFiles, replaceDirs: STD_REPLACE, seq: '100' });
    const basePath = putPkg(root, basePkg);
    const r1 = runUpdater(root, basePath);
    check('T 墓碑继承', '基线包安装成功', r1.status === 0, r1.stderr);
    check('T 墓碑继承', '旧文件 X 存在', fs.existsSync(path.join(root, 'resources', 'app', 'obsolete-X.js')));
    const pkg = buildPkg({
      files: standardFiles('T3'),
      replaceDirs: STD_REPLACE,
      seq: '300',
      delete: ['resources/app/obsolete-X.js'],
      minBaseSeq: 0,
    });
    const pkgPath = putPkg(root, pkg);
    const r2 = runUpdater(root, pkgPath);
    check('T 墓碑继承', '换装成功', r2.status === 0, r2.stderr);
    check('T 墓碑继承', '旧文件 X 被 delete 移除', !fs.existsSync(path.join(root, 'resources', 'app', 'obsolete-X.js')));
    check('T 墓碑继承', 'seq 已落账为 300', installedSeq(root) === '300', installedSeq(root));
  }

  // ============ U 打包侧自足性闸：make-update --prev-manifest 对缺失文件拒绝出包 ============
  {
    const topDir = fullAppFaceStage('U');
    const stage = path.dirname(topDir);
    // 模拟上一版清单：包含 resources/app/obsolete-Y.js，本版不带、也未 delete
    const prevManifest = JSON.stringify({
      schema: 1,
      seq: '200',
      version: '0.1.9',
      files: [{ path: 'resources/app/obsolete-Y.js', sha256: 'aaa', mode: '0644' }],
      delete: [],
      replaceDirs: [],
    });
    const prevPath = path.join(stage, 'prev-manifest.json');
    fs.writeFileSync(prevPath, prevManifest);
    const testKey = path.join(tmpRoot, 'test-key.pem');
    fs.writeFileSync(testKey, TEST_PRIV_PEM, { mode: 0o600 });
    const outPkg = path.join(tmpRoot, 'bad-pkg.tar.gz');
    const maker = spawnSync(process.execPath,
      ['packaging/make-update.mjs', '--stage', topDir, '--out', outPkg,
        '--version', '0.1.10', '--seq', '400', '--key', testKey,
        '--prev-manifest', prevPath],
      { cwd: CLIENT, encoding: 'utf8' });
    check('U 打包闸', '拒绝出包（退出码 5）', maker.status === 5, `${maker.stderr}`);
    check('U 打包闸', '错误信息提示未声明删除', /既没随包也没声明/.test(maker.stderr), maker.stderr);
  }

  // ============ V 打包侧 delete 继承：--prev-manifest 自动继承上一版 delete ============
  {
    const topDir = fullAppFaceStage('V');
    const stage = path.dirname(topDir);
    // 上一版清单：已删除 resources/app/old-file.js
    const prevManifest = JSON.stringify({
      schema: 1,
      seq: '200',
      version: '0.1.9',
      files: [{ path: 'resources/app/main.js', sha256: 'bbb', mode: '0644' }],
      delete: ['resources/app/old-file.js'],
      replaceDirs: [],
    });
    const prevPath = path.join(stage, 'prev-manifest.json');
    fs.writeFileSync(prevPath, prevManifest);
    const testKey = path.join(tmpRoot, 'test-key.pem');
    fs.writeFileSync(testKey, TEST_PRIV_PEM, { mode: 0o600 });
    const outPkg = path.join(tmpRoot, 'good-pkg.tar.gz');
    const maker = spawnSync(process.execPath,
      ['packaging/make-update.mjs', '--stage', topDir, '--out', outPkg,
        '--version', '0.1.10', '--seq', '401', '--key', testKey,
        '--prev-manifest', prevPath],
      { cwd: CLIENT, encoding: 'utf8' });
    check('V 打包闸', '出包成功（退出码 0）', maker.status === 0, `${maker.stderr}`);
    check('V 打包闸', '日志显示继承删除项', /继承上一版删除项/.test(maker.stdout), maker.stdout);
    // 校验生成包的清单
    const meta = fs.mkdtempSync(path.join(tmpRoot, 'meta-'));
    tar(['-xzf', outPkg, '-C', meta,
      'MEditor-rehearse-linux-x64/UPDATE-MANIFEST.json',
      'MEditor-rehearse-linux-x64/UPDATE-HISTORY.json']);
    const newManifest = JSON.parse(fs.readFileSync(path.join(meta, 'MEditor-rehearse-linux-x64', 'UPDATE-MANIFEST.json'), 'utf8'));
    check('V 打包闸', '清单 delete 继承了上一版', newManifest.delete.includes('resources/app/old-file.js'), newManifest.delete.join(','));
    check('V 打包闸', '清单含面摘要（每面都有 digest）',
      !!newManifest.faces && Object.values(newManifest.faces).every((f) => !!f.digest && Array.isArray(f.inventory)),
      Object.keys(newManifest.faces || {}).join(','));
    check('V 打包闸', '清单声明了信任锚摘要（仓内锚无条件写入）',
      typeof newManifest.anchorSha256 === 'string' && newManifest.anchorSha256.length === 64,
      String(newManifest.anchorSha256));
    check('V 打包闸', '包内带升级记录文件（UPDATE-HISTORY.json）',
      fs.existsSync(path.join(meta, 'MEditor-rehearse-linux-x64', 'UPDATE-HISTORY.json')));
  }

  // ============ W 面模型：面基线核对（干净机 → 装上 + 落面状态） ============
  {
    const root = mkRoot('W');
    const appFiles = standardFiles('W');
    const appInv = Object.entries(appFiles).map(([p, c]) => ({ path: p, sha256: sha256Of(c), mode: '0644' }));
    const pkg = buildPkg({
      files: appFiles,
      replaceDirs: STD_REPLACE,
      seq: '420',
      version: '0.1.10',
      faces: true,
      facesSpec: {
        app: { owner: 'patch', carried: true, digest: faceDigestOf(appInv), files: appInv.length, inventory: appInv },
      },
    });
    const pkgPath = putPkg(root, pkg);
    const r = runUpdater(root, pkgPath);
    check('W 面模型', '干净机换装成功（退出码 0）', r.status === 0, r.stderr);
    check('W 面模型', '未写失败档案', !fs.existsSync(path.join(root, 'updates', 'update-error.log')));
    check('W 面模型', '面状态已落盘', fs.existsSync(path.join(root, 'updates', '.installed-faces.json')));
    const state = fs.existsSync(path.join(root, 'updates', '.installed-faces.json'))
      ? JSON.parse(fs.readFileSync(path.join(root, 'updates', '.installed-faces.json'), 'utf8')) : {};
    check('W 面模型', '面状态含 seq/version', state.seq === '420' && state.version === '0.1.10', JSON.stringify(state).slice(0, 120));
    check('W 面模型', '面状态含 app 面摘要',
      !!state.faces && !!state.faces.app && state.faces.app.digest === faceDigestOf(appInv), JSON.stringify(state.faces || {}).slice(0, 120));
  }

  // ============ X 面模型：本机面落后（缺中间版本）→ 拒装 + 精确提示缺哪版 ============
  // （幻影面：注册表只有 app，但验签器读的是清单——清单放一个未携带的 engine 面即可驱动
  //   FACE_GAP 机器语义；未来 meditor 若引入引擎面，走的就是这条已受验的路径。）
  {
    const root = mkRoot('X');
    const phantomInv = [{ path: 'node/mail-node/main.cjs', sha256: sha256Of('// engine v3 (target)\n'), mode: '0644' }];
    const appFiles = standardFiles('X');
    const appInv = Object.entries(appFiles).map(([p, c]) => ({ path: p, sha256: sha256Of(c), mode: '0644' }));
    const pkg = buildPkg({
      files: appFiles,
      replaceDirs: STD_REPLACE,
      seq: '430',
      version: '0.1.11',
      faces: true,
      facesSpec: {
        app: { owner: 'patch', carried: true, digest: faceDigestOf(appInv), files: appInv.length, inventory: appInv },
        engine: {
          owner: 'minor', carried: false, digest: faceDigestOf(phantomInv), files: phantomInv.length, inventory: phantomInv,
        },
      },
      history: [{
        version: '0.1.10',
        seq: '425',
        faces: { engine: faceDigestOf(phantomInv), app: faceDigestOf(appInv) },
        carriedFaces: ['engine'],
        package: { name: 'MEditor-hotfix-0.1.10.tar.gz', size: 12345, sha256: 'a'.repeat(64) },
      }],
    });
    const pkgPath = putPkg(root, pkg);
    const r = runUpdater(root, pkgPath);
    const logText = errorLog(root);
    check('X 面落后', '拒绝换装（退出码 1）', r.status === 1, `rc=${r.status}`);
    check('X 面落后', '失败阶段 signature', /失败阶段: signature/.test(logText), logText.slice(-300));
    check('X 面落后', '档案写明 FACE_GAP', /FACE_GAP/.test(logText), logText.slice(-300));
    check('X 面落后', '提示指明缺哪一面', /engine 面/.test(logText), logText.slice(-300));
    check('X 面落后', '提示指明缺哪一版与补哪个包',
      /0\.1\.10/.test(logText) && /MEditor-hotfix-0\.1\.10\.tar\.gz/.test(logText), logText.slice(-300));
    check('X 面落后', '升级包保留', fs.existsSync(pkgPath));
    check('X 面落后', '已装文件不动', readRel(root, SHELL_REL) === '// OLD SHELL');
    check('X 面落后', '未落 seq（未应用）', installedSeq(root) === '');
  }

  // ============ Y 信任锚不一致 → 拒装（增量包不许换锚） ============
  {
    const root = mkRoot('Y');
    const pkg = buildPkg({
      files: standardFiles('Y'),
      replaceDirs: STD_REPLACE,
      seq: '440',
      faces: true,
      anchorSha256: 'b'.repeat(64),
    });
    const pkgPath = putPkg(root, pkg);
    const r = runUpdater(root, pkgPath);
    const logText = errorLog(root);
    check('Y 锚不一致', '拒绝换装（退出码 1）', r.status === 1, `rc=${r.status}`);
    check('Y 锚不一致', '失败阶段 signature', /失败阶段: signature/.test(logText), logText.slice(-200));
    check('Y 锚不一致', '档案写明信任锚不匹配', /信任锚/.test(logText), logText.slice(-200));
    check('Y 锚不一致', '提示换全量包', /全量包/.test(logText), logText.slice(-200));
    check('Y 锚不一致', '升级包保留', fs.existsSync(pkgPath));
    check('Y 锚不一致', '已装文件不动', readRel(root, SHELL_REL) === '// OLD SHELL');
  }

  // ============ Z 打包侧面模型闸：面只带部分文件 → 拒绝出包 ============
  {
    const stage = fs.mkdtempSync(path.join(tmpRoot, 'stage-face-partial-'));
    const topDir = path.join(stage, 'MEditor-rehearse-linux-x64');
    fs.mkdirSync(path.join(topDir, 'resources', 'app'), { recursive: true });
    fs.mkdirSync(path.join(topDir, 'resources', 'app', 'dist', 'assets'), { recursive: true });
    // app 面只带了 main.js（缺 preload.js/package.json/index.html/icon.png）→ 半吊子 → 拒
    fs.writeFileSync(path.join(topDir, 'resources/app/main.js'), 'partial');
    fs.writeFileSync(path.join(topDir, 'resources/app/dist/assets/a.js'), 'a');
    const testKey = path.join(tmpRoot, 'test-key.pem');
    fs.writeFileSync(testKey, TEST_PRIV_PEM, { mode: 0o600 });
    const outPkg = path.join(tmpRoot, 'face-partial.tar.gz');
    const maker = spawnSync(process.execPath,
      ['packaging/make-update.mjs', '--stage', topDir, '--out', outPkg,
        '--version', '0.1.10', '--seq', '450', '--key', testKey],
      { cwd: CLIENT, encoding: 'utf8' });
    check('Z 打包面闸', '拒绝出包（面只带部分文件）', maker.status === 6, `${maker.stderr}`);
    check('Z 打包面闸', '错误信息点名面与缺失文件',
      /面 app 只带了部分文件/.test(maker.stderr) && /preload\.js/.test(maker.stderr), maker.stderr);
  }

  // ============ Z2 打包侧版本位闸：版本位与内容不符 → 拒绝出包；正面照放行 ============
  {
    const testKey = path.join(tmpRoot, 'test-key.pem');
    fs.writeFileSync(testKey, TEST_PRIV_PEM, { mode: 0o600 });
    // 完整 app 面（requiredPaths 齐；mode 与 make-update 的 normMode 归一口径一致）
    const appFace = {
      'resources/app/main.js': '// shell v2',
      'resources/app/preload.js': '// preload',
      'resources/app/package.json': '{"name":"meditor-linux-shell","version":"0.1.9"}',
      'resources/app/index.html': '<html>v2</html>',
      'resources/app/icon.png': 'PNG',
      'resources/app/dist/assets/index-v2.js': 'console.log(1)',
    };
    const makeStage = (tag, fileMap) => {
      const stage = fs.mkdtempSync(path.join(tmpRoot, `stage-face2-${tag}-`));
      const top = path.join(stage, 'MEditor-rehearse-linux-x64');
      for (const [rel, content] of Object.entries(fileMap)) {
        fs.mkdirSync(path.dirname(path.join(top, rel)), { recursive: true });
        fs.writeFileSync(path.join(top, rel), content);
      }
      return { stage, top };
    };
    const invOf = (fileMap) => Object.entries(fileMap)
      .map(([p, c]) => ({ path: p, sha256: sha256Of(c), mode: '0644' }))
      .sort((a, b) => (a.path < b.path ? -1 : 1));
    const prevInv = invOf(appFace);
    const prevManifest = JSON.stringify({
      schema: 1,
      seq: '500',
      version: '0.1.9',
      minUpdater: 3,
      minBaseSeq: 0,
      keyId: 'k1',
      createdAt: new Date().toISOString(),
      replaceDirs: ['resources/app/dist'],
      delete: [],
      faces: {
        app: {
          owner: 'patch', carried: true, digest: faceDigestOf(prevInv), files: prevInv.length, inventory: prevInv,
        },
      },
      history: [],
      files: prevInv,
    });
    // ① b 位变了（0.1.9 → 0.2.0）但 MEditor 无 b 面 → 拒绝
    const s1 = makeStage('bunchanged', appFace);
    const prevPath = path.join(s1.stage, 'prev-manifest.json');
    fs.writeFileSync(prevPath, prevManifest);
    const maker = spawnSync(process.execPath,
      ['packaging/make-update.mjs', '--stage', s1.top, '--out', path.join(tmpRoot, 'face-ver.tar.gz'),
        '--version', '0.2.0', '--seq', '501', '--key', testKey,
        '--prev-manifest', prevPath],
      { cwd: CLIENT, encoding: 'utf8' });
    check('Z2 打包面闸', 'b 位变更而无 b 管辖面 → 拒绝出包', maker.status === 7, `${maker.stderr}`);
    check('Z2 打包面闸', '错误信息点明版本位与内容不符',
      /b 位变更/.test(maker.stderr) && /内容摘要未变/.test(maker.stderr), maker.stderr);

    // ② c 位变了（0.1.9 → 0.1.10）但 app 面内容未变 → 拒绝
    const s2 = makeStage('appunchanged', appFace);
    const prevPath2 = path.join(s2.stage, 'prev-manifest.json');
    fs.writeFileSync(prevPath2, prevManifest);
    const maker2 = spawnSync(process.execPath,
      ['packaging/make-update.mjs', '--stage', s2.top, '--out', path.join(tmpRoot, 'face-ver2.tar.gz'),
        '--version', '0.1.10', '--seq', '502', '--key', testKey,
        '--prev-manifest', prevPath2],
      { cwd: CLIENT, encoding: 'utf8' });
    check('Z2 打包面闸', 'c 位变更而 app 面未变 → 拒绝出包', maker2.status === 7, `${maker2.stderr}`);
    check('Z2 打包面闸', '错误信息点明 c 位与 app 面',
      /c 位变更/.test(maker2.stderr) && /app 面内容未变/.test(maker2.stderr), maker2.stderr);

    // ③ 反面对照：c 位变了且 app 面确变 → 放行（闸不能只会拦）
    const appFaceV3 = { ...appFace, 'resources/app/main.js': '// shell v3' };
    const s3 = makeStage('appchanged', appFaceV3);
    const prevPath3 = path.join(s3.stage, 'prev-manifest.json');
    fs.writeFileSync(prevPath3, prevManifest);
    const maker3 = spawnSync(process.execPath,
      ['packaging/make-update.mjs', '--stage', s3.top, '--out', path.join(tmpRoot, 'face-ver3.tar.gz'),
        '--version', '0.1.10', '--seq', '503', '--key', testKey,
        '--prev-manifest', prevPath3],
      { cwd: CLIENT, encoding: 'utf8' });
    check('Z2 打包面闸', 'c 位变更且 app 面确变 → 正常出包', maker3.status === 0, `${maker3.stderr}`);
  }

  // ============ N 待验包（若给了真实包）：清单验签 + 载荷核对 + 真机路径试装 ============
  if (PKG) {
    const list = tar(['-tzf', PKG]);
    if (list.status !== 0) {
      check('N 待验包', '包可读', false, list.stderr);
    } else {
      const entries = list.stdout.split('\n').filter(Boolean);
      const hasManifest = entries.some((e) => e.endsWith('/UPDATE-MANIFEST.json') || e === 'UPDATE-MANIFEST.json');
      const hasSig = entries.some((e) => e.endsWith('/UPDATE-MANIFEST.sig') || e === 'UPDATE-MANIFEST.sig');
      check('N 待验包', '包内含清单', hasManifest);
      check('N 待验包', '包内含签名', hasSig);
      // 整包解到临时目录：成员检查 + 下面 P 场景试装都用它
      const unpacked = fs.mkdtempSync(path.join(tmpRoot, 'pkg-'));
      const un = tar(['-xzf', PKG, '-C', unpacked]);
      check('N 待验包', '整包可解', un.status === 0, un.stderr);
      const tops = [...new Set(entries.map((e) => e.split('/')[0]))];
      const topName = tops.length === 1 ? tops[0] : '';
      const TOP = path.join(unpacked, topName);
      check('N 待验包', '包内只有一个顶层目录', tops.length === 1 && fs.existsSync(TOP), tops.join(','));
      const topEntries = fs.readdirSync(TOP);
      check('N 待验包', '顶层无脚本式执行入口（升级包零脚本，upgrade.sh 也不许）',
        topEntries.every((f) => /\.(sh|py|pl|rb|exe|bat)$/.test(f) === false),
        topEntries.join(','));
      // 升级包零脚本：包内不得携带任何执行器文件（执行器只随全量包安装）
      for (const rel of [UPDATER_REL, VERIFIER_REL, ANCHOR_REL, 'upgrade.sh']) {
        const inPkg = path.join(TOP, rel);
        check('N 待验包', `包内不得携带 ${rel}（升级包零脚本）`, !fs.existsSync(inPkg), rel);
      }
      if (hasManifest && hasSig) {
        // 用仓内正式信任锚验签（发布密钥 ↔ 随包公钥必须一致）
        const mPath = path.join(TOP, 'UPDATE-MANIFEST.json');
        const sPath = path.join(TOP, 'UPDATE-MANIFEST.sig');
        const anchor = path.join(CLIENT, 'electron-linux', 'app', 'update-pubkey.pem');
        const verified = spawnSync(process.execPath,
          [REPO_VERIFIER, 'inspect', '--manifest', mPath, '--sig', sPath, '--pubkey', anchor],
          { encoding: 'utf8' });
        check('N 待验包', '签名可被仓内信任锚验证', verified.status === 0,
          verified.status === 0 ? '' : `${verified.stderr}`.trim());
        if (verified.status === 0) {
          const manifest = JSON.parse(verified.stdout);
          check('N 待验包', '清单含单调 seq', !!manifest.seq && /^\d+$/.test(String(manifest.seq)));
          check('N 待验包', '清单含 version', !!manifest.version);
          check('N 待验包', '清单列出载荷文件', Array.isArray(manifest.files) && manifest.files.length > 0);
          const unsafe = (manifest.files || []).filter((f) => String(f.path).includes('..')
            || String(f.path).startsWith('/') || String(f.path).includes('\\'));
          check('N 待验包', '清单路径无越界', unsafe.length === 0, unsafe.map((f) => f.path).join(','));
          // 载荷哈希核对（与执行器 verify 阶段同一套算法）
          const staged = spawnSync(process.execPath,
            [REPO_VERIFIER, 'stage', '--manifest', mPath, '--sig', sPath, '--pubkey', anchor, '--stage', TOP],
            { encoding: 'utf8' });
          check('N 待验包', '载荷哈希与清单一致', staged.status === 0,
            staged.status === 0 ? '' : `${staged.stderr}`.trim());
          // P 场景：真信任锚 + 真包 → 真机路径试装（证明这个包今天就能装机）
          const root = mkRoot('P');
          fs.writeFileSync(path.join(root, ANCHOR_REL), fs.readFileSync(anchor));
          // MEditor 清单恒携带 app 面（唯一面）→ 无「未携带面实况预置」需求；
          // 未来引入新面后，此处须按清单继承的 inventory 预置本机实况（FACE_GAP 夹具纪律）。
          const pkgPath = putPkg(root, PKG);
          const pr = runUpdater(root, pkgPath);
          check('P 真包试装', '换装成功（退出码 0）', pr.status === 0, pr.stderr);
          check('P 真包试装', '升级包已删除', !fs.existsSync(pkgPath));
          check('P 真包试装', 'seq 已落账', installedSeq(root) === String(manifest.seq), installedSeq(root));
          check('P 真包试装', '壳已换成包内版本',
            readRel(root, SHELL_REL).length > 0
            && fs.readFileSync(path.join(TOP, SHELL_REL)).equals(fs.readFileSync(path.join(root, SHELL_REL))));
          check('P 真包试装', 'index.html 已换成包内版本',
            fs.readFileSync(path.join(TOP, INDEX_REL)).equals(fs.readFileSync(path.join(root, INDEX_REL))));
        }
      }
    }
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

for (const r of results) {
  console.log(`${r.ok ? 'PASS' : 'FAIL'}  [${r.scene}] ${r.name}${r.detail ? `  —— ${r.detail}` : ''}`);
}
console.log(`\n${results.length - failed}/${results.length} 断言通过`);
process.exit(failed === 0 ? 0 : 1);
