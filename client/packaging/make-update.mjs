#!/usr/bin/env node
/**
 * 升级包组装（落定方案：**包内带清单 + 签名，不带可执行脚本**）。
 *
 * 包结构：
 *   <top>/UPDATE-MANIFEST.json     ← 清单：文件路径 + sha256 + 权限位 + 序号 + 版本
 *   <top>/UPDATE-MANIFEST.sig      ← ed25519 签名（对清单**原始字节**）
 *   <top>/UPDATE-HISTORY.json      ← 升级记录（逐版：版本/seq/各面摘要/包名+摘要）
 *   <top>/…                        ← 纯 payload（无脚本）
 *
 * 为什么这么定（业界通行模型）：
 *   - 执行器（autoupdate.sh + update-verify.mjs）**随应用安装**，是可信计算基的一部分，
 *     绝不由升级包提供 —— 这一条就消灭了「包内脚本注入」整类风险；
 *   - 完整性/真实性用**签名**表达（Sparkle ed25519 / APT GPG / RPM GPG / MSIX / APK v2），
 *     不用加密（加密解决机密性；这里没有保密需求，反而让排障看不到包内容）；
 *   - 清单带单调递增 seq → 反回滚（拒绝旧包重放）。
 *
 * 权限位：清单 mode 是换装后唯一的权限来源，由本脚本**归一**（0755=可执行白名单/
 * shebang/stat 执行位，其余 0644）——Windows 暂存区的 0666 不许漏进安装根。
 *
 * 用法：
 *   MEDITOR_UPDATE_KEY=~/.meditor/update-key.pem \
 *   node packaging/make-update.mjs --stage /tmp/stage/MEditor-0.1.9-linux-x64 \
 *     --out release-artifacts/linux/MEditor-hotfix-xxx.tar.gz \
 *     --version 0.1.10 --seq 2026121701 --replace-dir resources/app/dist
 *
 * 可重复的 --replace-dir / --delete 参数。
 * 约束：replaceDirs 含 resources/app/dist 时，载荷必须带 resources/app/index.html
 * （验签器有同款一致性闸，打包早失败）。
 *
 * ---------------------------------------------------------------- 面（face）模型
 * 版本号三位 a.b.c + 面管辖（注册表 packaging/faces.json）：
 *   a 变 = 全量包（Electron 运行时等不可增量替换的部分，走全量包脚本）；
 *   b 变 = b 管辖面变了 → 整面随包（MEditor 当前无 b 面，b 位禁用变更）；
 *   c 变 = app 面变了 → 整面随包。**app 面每个包都整面携带**（壳 + dist）。
 *
 * 本脚本做的事：
 *   ① 读面注册表（--faces，缺省 packaging/faces.json）；
 *   ② 对暂存树算每个面的摘要（面内全文件 sha256 的聚合哈希：排序 "path\tsha256\tmode"
 *      行再 sha256）—— 装机侧同式（见 update-verify.mjs 的面摘要口径）；
 *   ③ 版本位 × 面管辖的**内容级闸**（拒绝「版本号说没变、内容却变了」这类撒谎）：
 *      b 未变却携带 b 管辖面 / c 未变却 app 面内容变 / b 变却 b 管辖面内容没变 /
 *      a 变（必须走全量包）/ 版本号未变而内容变了；
 *   ④ 面完整性闸：整面携带时 requiredPaths 缺一即拒出包；包内信任锚必须与仓内一致
 *      （锚只能随全量包更换）；
 *   ⑤ 把 faces 摘要 + history（本包之前的逐版升级记录，--prev-manifest 链式继承）
 *      写进清单 —— 两者都随清单签名，装机侧据此给出「缺哪一面 / 缺哪一版」的精确提示。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT = path.resolve(HERE, '..');

function parseArgs(argv) {
  const out = { replaceDirs: [], deletes: [], minUpdater: 3, keyId: 'k1', minBaseSeq: 0 };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--stage') out.stage = path.resolve(next());
    else if (a === '--out') out.out = path.resolve(next());
    else if (a === '--version') out.version = next();
    else if (a === '--seq') out.seq = next();
    else if (a === '--top') out.top = next();
    else if (a === '--replace-dir') out.replaceDirs.push(next());
    else if (a === '--delete') out.deletes.push(next());
    else if (a === '--min-updater') out.minUpdater = Number.parseInt(next(), 10) || 3;
    else if (a === '--min-base-seq') out.minBaseSeq = Number.parseInt(next(), 10) || 0;
    else if (a === '--key-id') out.keyId = next();
    else if (a === '--key') out.key = path.resolve(next());
    else if (a === '--prev-manifest') out.prevManifest = path.resolve(next());
    else if (a === '--prev-package') out.prevPackage = path.resolve(next());
    else if (a === '--faces') out.faces = path.resolve(next());
    else if (a === '--allow-same-version') out.allowSameVersion = true;
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (!args.stage || !args.out || !args.version || !args.seq) {
  console.error('用法：node packaging/make-update.mjs --stage <目录> --out <包.tar.gz> --version <v> --seq <n>');
  process.exit(2);
}
const keyPath = args.key
  || (process.env.MEDITOR_UPDATE_KEY ? path.resolve(process.env.MEDITOR_UPDATE_KEY) : '');
if (!keyPath || !fs.existsSync(keyPath)) {
  console.error('未找到签名私钥：设置 MEDITOR_UPDATE_KEY 或 --key（node packaging/update-keygen.mjs 生成）');
  process.exit(2);
}
const top = args.top || path.basename(args.stage);

/**
 * 权限位归一（清单里的 mode 是**换装后唯一的权限来源**，必须与打包机无关）。
 *
 * 为什么要归一：暂存区常在 Windows 上组装（Git Bash 里 stat 只给 0666/0777），
 * 而 Linux 侧只看 tar 里记的模式。若照抄 stat，meditor.sh、*.sh 会变成 0644 →
 * 换装后应用起不来。判据三条（任一成立即 0755）：
 *   ① 文件名在可执行白名单里（或 *.sh）；② 首两字节是 shebang `#!`；③ stat 已带执行位。
 * 其余一律 0644（去掉组/其他可写，避免把 0666 带进安装根）。
 */
const EXEC_NAMES = new Set(['electron', 'chrome-sandbox', 'chrome_crashpad_handler', 'meditor.sh']);
function normMode(full, rel, statMode) {
  const base = rel.slice(rel.lastIndexOf('/') + 1);
  let exec = EXEC_NAMES.has(base) || base.endsWith('.sh') || (statMode & 0o111) !== 0;
  if (!exec) {
    try {
      const fd = fs.openSync(full, 'r');
      const head = Buffer.alloc(2);
      fs.readSync(fd, head, 0, 2, 0);
      fs.closeSync(fd);
      exec = head[0] === 0x23 && head[1] === 0x21;
    } catch (e) { /* 读不到就按非可执行处理 */ }
  }
  return (exec ? 0o755 : 0o644).toString(8).padStart(4, '0');
}

/** 遍历暂存目录 → [{path, sha256, mode}]（相对路径，正斜杠）。 */
function walk(dir, base, out) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = base ? `${base}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      walk(full, rel, out);
    } else if (entry.isFile()) {
      if (rel === 'UPDATE-MANIFEST.json' || rel === 'UPDATE-MANIFEST.sig') continue;
      const stat = fs.statSync(full);
      const sha = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
      out.push({ path: rel, sha256: sha, mode: normMode(full, rel, stat.mode) });
    }
  }
  return out;
}

const files = walk(args.stage, '', []);
files.sort((a, b) => (a.path < b.path ? -1 : 1));
// 一致性闸（与 update-verify.mjs 同款）：整目录替换前端 dist 必须同时换新入口，
// 否则装完 index.html 仍指向已删的旧哈希资产（白屏）。打包期就失败，别带到装机现场。
if (args.replaceDirs.some((d) => d === 'resources/app/dist' || d.startsWith('resources/app/dist/'))) {
  if (!files.some((f) => f.path === 'resources/app/index.html')) {
    console.error('拒绝出包：整目录替换了前端 dist，但暂存区缺 resources/app/index.html');
    process.exit(3);
  }
}
// 让 tar 里记的模式与清单一致（Linux 打包机上 chmod 生效；Windows 上是 no-op，无害）
for (const f of files) {
  try { fs.chmodSync(path.join(args.stage, f.path), parseInt(f.mode, 8)); } catch (e) { /* 忽略 */ }
}

// ---------------------------------------------------------------- 面注册表
const facesFile = args.faces || path.join(HERE, 'faces.json');
let registry;
try {
  registry = JSON.parse(fs.readFileSync(facesFile, 'utf8'));
} catch (e) {
  console.error(`拒绝出包：读不了面注册表 ${facesFile}：${e && e.message}`);
  process.exit(6);
}
const faceDefs = registry.faces || {};
const faceNames = Object.keys(faceDefs);
const have = new Set(files.map((f) => f.path));
const under = (rel, prefix) => rel === prefix || rel.startsWith(`${prefix}/`);

function faceFilesOf(faceName) {
  const def = faceDefs[faceName];
  const excludes = (def.exclude || []).map(String);
  return files.filter((f) => {
    if (!def.paths.some((p) => under(f.path, p))) return false;
    return !excludes.some((x) => under(f.path, x));
  });
}

/**
 * 面摘要 = sha256(排序后的 "path\tsha256\tmode\n" 行)。
 * 口径与装机侧（update-verify.mjs）**必须逐字一致** —— 摘要进清单并被签名，
 * 装机侧据此判断「本机这一面是不是已经是目标内容」。
 */
function digestOf(list) {
  const h = crypto.createHash('sha256');
  for (const f of [...list].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    h.update(`${f.path}\t${f.sha256}\t${f.mode}\n`);
  }
  return h.digest('hex');
}

// 面携带判定：requiredPaths 全在 = 整面携带；一个都没有 = 未携带（沿用上一版）；
// 有一部分 = 半吊子（漏带文件）→ 拒出包。
// 清单对每一面都声明两件事：
//   inventory = 该面在**目标版本**下的完整文件规格（path+sha256+mode）——
//               携带面现算；未携带面从上一版清单继承（该面本次没变，内容同上）。
//               装机侧拿它跟本机实况逐文件对账 → 不一致即「本机缺中间版本」。
//   digest    = inventory 的聚合哈希（排序 "path\tsha256\tmode\n" 再 sha256），
//               进 history 后可定位「这一面是哪个版本引入的」。
let prev = null;
if (args.prevManifest) {
  try {
    prev = JSON.parse(fs.readFileSync(args.prevManifest, 'utf8'));
  } catch (e) {
    console.error(`拒绝出包：读不了上一版清单 ${args.prevManifest}：${e && e.message}`);
    process.exit(4);
  }
}
const prevFacesMap = (prev && prev.faces) || {};
const prevHasInventory = faceNames.every((n) => Array.isArray(prevFacesMap[n] && prevFacesMap[n].inventory));

const faces = {};
for (const name of faceNames) {
  const def = faceDefs[name];
  const required = (def.requiredPaths || []).map(String);
  const present = required.filter((p) => have.has(p));
  const anyInFace = files.some((f) => def.paths.some((p) => under(f.path, p)));
  if (present.length > 0 && present.length < required.length) {
    console.error(`拒绝出包：面 ${name} 只带了部分文件（${present.length}/${required.length}）——`
      + '面是自足的最小单位，整面携带就带齐，缺一个都不许出包：');
    for (const p of required) if (!have.has(p)) console.error(`  缺 ${p}`);
    process.exit(6);
  }
  for (const d of (def.requiredDirs || []).map(String)) {
    if (!files.some((f) => under(f.path, d))) {
      console.error(`拒绝出包：面 ${name} 缺目录内容 ${d} —— 整面携带必须带齐该目录`);
      process.exit(6);
    }
  }
  const carried = required.length === 0 ? anyInFace : present.length === required.length;
  const inherited = prevFacesMap[name] || {};
  let inventory;
  if (carried) {
    inventory = faceFilesOf(name).map((f) => ({ path: f.path, sha256: f.sha256, mode: f.mode }));
  } else if (Array.isArray(inherited.inventory)) {
    inventory = inherited.inventory;
  } else {
    console.error(`拒绝出包：面 ${name} 未携带，且上一版清单没有它的面库存可继承 ——`
      + '首版引入面模型时必须整面携带全部面（之后才能增量）');
    process.exit(6);
  }
  faces[name] = {
    owner: String(def.owner || 'patch'),
    carried,
    digest: digestOf(inventory),
    files: inventory.length,
    inventory,
  };
  // 携带面 → 该面的整目录替换目标随包声明（清旧文件，避免两代混存）
  if (carried) {
    for (const d of (def.replaceDirs || []).map(String)) {
      if (!args.replaceDirs.includes(d)) args.replaceDirs.push(d);
    }
  }
}
if (!prevHasInventory && prev) {
  console.log('提示：上一版清单无面库存（面模型首版）——本包必须整面携带全部面');
}

// 升级包**零脚本**：执行器三件 + 手动升级入口只随全量包安装；增量包不带时安装根
// **保留**老件继续服务（见漏带闸的 retained 豁免）。faces.json 的 alwaysCarried.paths
// 置空，此段保留兼容旧注册表结构（空 paths = 零动作）。
for (const p of (registry.alwaysCarried && registry.alwaysCarried.paths) || []) {
  if (!have.has(p)) {
    console.error(`拒绝出包：缺 ${p}（alwaysCarried 闸）`);
    process.exit(6);
  }
}

// 信任锚钉住：包内锚（若带，历史形态）必须与仓内当前锚**同一把公钥**（按 SPKI DER 比，
// 不比 PEM 字节——换行符差异不是换锚）。锚只能随全量包更换：增量包若能换锚，
// 等于把「今后哪些签名算数」交给包作者。
// anchorSha256 **无条件从仓内信任锚**写入（装机侧拿本机已装锚对账：
// 锚不符 → ANCHOR_MISMATCH，给「请换装全量包」的明白话，而不是含糊的「签名不符」）。
let anchorSha256 = '';
const derOf = (pemPath) => crypto.createPublicKey(fs.readFileSync(pemPath))
  .export({ type: 'spki', format: 'der' });
for (const p of (registry.pinned && registry.pinned.paths) || []) {
  const repoAnchor = path.join(CLIENT, 'electron-linux', 'app', path.basename(p));
  if (!fs.existsSync(repoAnchor)) continue;
  if (have.has(p)) {
    const a = derOf(path.join(args.stage, p));
    const b = derOf(repoAnchor);
    if (!a.equals(b)) {
      console.error(`拒绝出包：包内 ${p} 与仓内信任锚不是同一把公钥 —— 信任锚只能随全量包更换，增量包不许换锚`);
      process.exit(6);
    }
  }
  anchorSha256 = crypto.createHash('sha256').update(derOf(repoAnchor)).digest('hex');
}

// ---------------------------------------------------------------- 漏版本防护
// 用户可能跳过中间版本（装了 A 直接收到 C 的包）。两种失败模式：
//   ① C 的包按「相对 B 的增量」构建 → B 新增的文件 C 不再随包 → 用户缺文件；
//   ② B 删除的文件 C 的包里不再出现 → 用户残留旧文件。
// 对策（不打兼容层，直接让包**自证基线**）：
//   - `--prev-manifest <上一版清单>`：打包时对照上一版清单
//       a. 上一版 delete 列表**自动继承**（墓碑累积）→ 跳版本也能删干净；
//       b. 上一版有、本版既没随包也没声明删除的文件 → 打包直接失败（要求二选一：
//          随包带上，或显式 --delete），杜绝「靠中间版本先落地」的隐式依赖；
//   - `--min-base-seq N`：确实做不到自足时（如需要中间版本的迁移动作）显式声明
//     「必须先装 seq >= N」，由验签器拒装并提示先装中间版本。
if (prev) {
  const replaces = args.replaceDirs;
  const isUnderReplace = (rel) => replaces.some((d) => under(rel, d));
  // 面感知豁免：**未携带**的面（内容未变、沿用上一版）其文件本就不该随包出现 ——
  // 缺失即「本机已有」，不是「漏带」。携带面则相反：整面携带，缺一个文件都算半吊子。
  const inheritedFacePaths = [];
  for (const name of faceNames) {
    if (faces[name].carried) continue;
    for (const p of (faceDefs[name].paths || []).map(String)) inheritedFacePaths.push(p);
  }
  const isInheritedFace = (rel) => inheritedFacePaths.some((p) => under(rel, p));
  // retained 豁免：执行器三件 + upgrade.sh 升级包不携带，安装根保留老件继续服务
  const retainedPaths = new Set((registry.retained && registry.retained.paths || []).map(String));
  const isRetainedExec = (rel) => retainedPaths.has(rel);
  const inherited = (prev.delete || []).map(String).filter((rel) => !have.has(rel));
  const deletes = new Set([...args.deletes, ...inherited]);
  // 上一版删过、本版又重新带回的文件：以「带文件」为准，从删除列表剔除
  for (const rel of have) deletes.delete(rel);
  const missing = (prev.files || [])
    .map((f) => String(f && f.path))
    .filter((rel) => rel && !have.has(rel) && !deletes.has(rel) && !isUnderReplace(rel) && !isInheritedFace(rel)
      && !isRetainedExec(rel));
  if (missing.length) {
    console.error('拒绝出包：以下文件上一版存在，本版既没随包也没声明 --delete：');
    for (const rel of missing) console.error(`  ${rel}`);
    console.error('二选一：把文件放进暂存区（推荐，包才自足），或 --delete <path> 明确删除；'
      + '\n另：若确实必须先装中间版本，用 --min-base-seq <seq> 显式声明基线。');
    process.exit(5);
  }
  args.deletes = [...deletes];
  if (inherited.length) console.log(`继承上一版删除项：${inherited.join(', ')}`);
}

// ---------------------------------------------------------------- 版本位 × 面管辖闸
// 版本号三位 a.b.c，a=全量包、b=大面（MEditor 当前无）、c=app 面。
// 闸要卡的是「版本号与内容不一致」——否则面模型只是文档，不是约束。
// 判据（只比较面上的**聚合摘要**，不逐文件）：
//   · a 位变了 → 增量包做不了（Electron 运行时/启动器布局不在增量范围），拒；
//   · b 位变了 → 必须确有 b 管辖面内容变化且整面随包（MEditor 无 b 面 → 升 b 必拒）；
//   · b 位没变 → b 管辖面内容不许变；
//   · c 位变了 → app 面必须有内容变化（否则是空包/该重打包同版本，走 --allow-same-version）；
//   · 三位都没变而内容变了 → 拒（版本号撒谎），除非显式 --allow-same-version。
const policy = registry.versionPolicy || {};
const minorFaces = (policy.minorFaces || []).map(String);
const patchFaces = (policy.patchFaces || []).map(String);
const parseVersion = (v) => {
  const m = /^(\d+)\.(\d+)\.(\d+)$/.exec(String(v || '').trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
};
const curV = parseVersion(args.version);
if (!curV) {
  console.error(`拒绝出包：版本号必须三位 a.b.c（当前 ${args.version}）——`
    + 'a=全量包、b=大面、c=app 面，版本位即内容管辖');
  process.exit(7);
}
if (prev) {
  const prevV = parseVersion(prev.version);
  if (!prevV) {
    console.error(`拒绝出包：上一版版本号不是三位 a.b.c（${prev.version}）——无法核对版本位`);
    process.exit(7);
  }
  const [pa, pb, pc] = prevV;
  const [ca, cb, cc] = curV;
  if (ca !== pa) {
    console.error(`拒绝出包：a 位变更（${pa}.x.x → ${ca}.x.x）必须走全量包脚本 —— `
      + 'Electron 运行时/启动器/安装布局无法增量替换');
    process.exit(7);
  }
  const prevFaces = prev.faces || {};
  const canCompare = faceNames.every((n) => prevFaces[n] && prevFaces[n].digest);
  if (!canCompare) {
    console.log('提示：上一版清单无面摘要（面模型之前的包）——本包必须整面携带全部面，跳过版本位内容核对');
  }
  const changed = (name) => {
    const p = prevFaces[name];
    if (!p || !p.digest) return null;
    const now = faces[name];
    return now && now.digest ? now.digest !== p.digest : null;
  };
  if (canCompare) {
    const minorChanged = minorFaces.filter((n) => changed(n) === true);
    const minorCarriedChanged = minorFaces.filter((n) => faces[n].carried && changed(n) === true);
    const appChanged = patchFaces.some((n) => changed(n) === true);
    if (cb !== pb) {
      if (!minorChanged.length) {
        console.error(`拒绝出包：b 位变更（${ca}.${pb}.x → ${ca}.${cb}.x）但 b 管辖面内容摘要未变`
          + `（MEditor 当前无 b 面——b 位禁用变更，b 保留作未来扩展位）`);
        process.exit(7);
      }
      if (!minorCarriedChanged.length) {
        console.error(`拒绝出包：b 位变更却没整面携带变化的 b 管辖面（${minorFaces.join('/')}）`);
        process.exit(7);
      }
    } else if (minorChanged.length) {
      console.error(`拒绝出包：b 位未变（${ca}.${pb}.x）却改动了 b 管辖面 `
        + `${minorChanged.join(', ')} —— 内容变了版本号必须跟着升 b（否则装机侧无法判断缺哪面）`);
      process.exit(7);
    }
    if (cc !== pc && cb === pb) {
      if (!appChanged) {
        if (!args.allowSameVersion) {
          console.error(`拒绝出包：c 位变更（${ca}.${cb}.${pc} → ${ca}.${cb}.${cc}）但 app 面内容未变 —— `
            + 'c 位是 app 面的版本位，没变化就别升 c（重打包同版本用 --allow-same-version）');
          process.exit(7);
        }
      }
    }
    if (cb === pb && cc === pc && !args.allowSameVersion) {
      const anyChange = faceNames.some((n) => changed(n) === true);
      if (anyChange) {
        console.error(`拒绝出包：版本号未变（${args.version}）而内容变了 —— `
          + '要么升版本位，要么显式 --allow-same-version（重打包同版本）');
        process.exit(7);
      }
    }
  }
}

// ---------------------------------------------------------------- 升级记录（history）
// 逐版记录：版本号 / seq / 该版各面摘要 / 包文件名+摘要（供更新服务器按需补包）。
// history 写进清单 → 随签名覆盖；包内另附 UPDATE-HISTORY.json 供人读，
// 验签器会拿它跟清单里的 history 对账（不一致即拒装）。
const history = [];
if (prev) {
  const prevFaces = prev.faces || {};
  const entry = {
    version: String(prev.version),
    seq: String(prev.seq),
    createdAt: prev.createdAt || null,
    faces: Object.fromEntries(Object.entries(prevFaces).map(([k, v]) => [k, v.digest || null])),
    carriedFaces: Object.entries(prevFaces).filter(([, v]) => v && v.carried).map(([k]) => k),
  };
  if (args.prevPackage && fs.existsSync(args.prevPackage)) {
    const buf = fs.readFileSync(args.prevPackage);
    entry.package = {
      name: path.basename(args.prevPackage),
      size: buf.length,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    };
  }
  history.push(entry);
  for (const h of (prev.history || [])) history.push(h);
}
const maxHistory = Number((registry.history && registry.history.maxEntries) || 64);
if (history.length > maxHistory) history.splice(maxHistory);

const manifest = {
  schema: 1,
  seq: String(args.seq),
  version: args.version,
  minUpdater: args.minUpdater,
  minBaseSeq: args.minBaseSeq,
  keyId: args.keyId,
  anchorSha256: anchorSha256 || null,
  createdAt: new Date().toISOString(),
  replaceDirs: args.replaceDirs.slice(),
  delete: args.deletes.slice(),
  faces,
  history,
  files,
};
// 签名对**原始字节**签——不要重新序列化 JSON（canonical JSON 是经典签名坑）
const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
const privateKey = crypto.createPrivateKey(fs.readFileSync(keyPath));
const signature = crypto.sign(null, manifestBytes, privateKey);

fs.writeFileSync(path.join(args.stage, 'UPDATE-MANIFEST.json'), manifestBytes);
fs.writeFileSync(path.join(args.stage, 'UPDATE-MANIFEST.sig'), `${signature.toString('base64')}\n`);
// 升级记录文件（人读/工具读）：权威副本在清单里（被签名覆盖），验签器会对账。
fs.writeFileSync(path.join(args.stage, 'UPDATE-HISTORY.json'), `${JSON.stringify({
  version: manifest.version,
  seq: manifest.seq,
  createdAt: manifest.createdAt,
  faces: Object.fromEntries(Object.entries(faces).map(([k, v]) => [k, v.digest || null])),
  releases: history,
}, null, 2)}\n`, 'utf8');

fs.mkdirSync(path.dirname(args.out), { recursive: true });
const parent = path.dirname(args.stage);
// --force-local：Windows 宿主上 "C:/..." 会被 tar 当成「远程主机:路径」（Cannot connect to C:）——
// 麒麟目标机是纯 Linux 路径不受影响，但带上这个开关两头都稳。
const tar = spawnSync('tar', ['--force-local', '--owner=0', '--group=0', '-czf', args.out, '-C', parent, top], { encoding: 'utf8' });
if (tar.status !== 0) {
  console.error(`tar 失败：${tar.stderr}`);
  process.exit(1);
}
const size = fs.statSync(args.out).size;
const sha = crypto.createHash('sha256').update(fs.readFileSync(args.out)).digest('hex');
console.log(`升级包：${args.out}`);
console.log(`大小：${size} 字节`);
console.log(`sha256：${sha}`);
console.log(`清单：${files.length} 个文件 · seq=${manifest.seq} · version=${manifest.version}`
  + ` · minUpdater=${manifest.minUpdater}`
  + (manifest.minBaseSeq ? ` · 要求基线>=${manifest.minBaseSeq}` : ''));
console.log(`整目录替换：${manifest.replaceDirs.join(', ') || '(无)'}`);
console.log(`删除：${manifest.delete.join(', ') || '(无)'}`);
console.log('面摘要：'
  + faceNames.map((n) => `${n}=${faces[n].carried ? faces[n].digest.slice(0, 12) : '(未携带，沿用上一版)'}`
    + `[${faces[n].owner}]`).join(' · '));
console.log(`升级记录：${history.length} 条（清单内 history，随签名覆盖）`);
console.log(`签名：ed25519（公钥 ${path.join(CLIENT, 'electron-linux', 'app', 'update-pubkey.pem')}）`);
