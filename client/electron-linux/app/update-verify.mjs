#!/usr/bin/env node
/**
 * 升级包校验器（随应用安装，2026-12-10 用户裁决：清单 + ed25519 签名）。
 *
 * 它在可信计算基里：由 autoupdate.sh 调用，**绝不由升级包提供**。职责：
 *   sig    验签（对 UPDATE-MANIFEST.json 的**原始字节**）→ 解析清单 → 路径白名单
 *          → 反回滚（seq 单调）→ **面基线核对**（本机面摘要 vs 清单目标摘要）
 *          → 锚一致性（增量包不许换信任锚） → 输出制表符分隔的操作单（供 POSIX sh 逐行消费）
 *   stage  校验解包后暂存树的逐文件 sha256（与清单完全一致）
 *   state  写入安装根的 .installed-faces.json（供后续轮次/诊断）
 *   history 打印升级记录（给工具/人工读）
 *
 * 为什么把 JSON 解析放在这里而不是 shell：POSIX sh 解析 JSON 只会写出易错的正则；
 * 验签也必须用 ed25519（应用自带 node/Electron 都有 crypto，不依赖系统 openssl）。
 *
 * 退出码（autoupdate.sh 按码写失败档案，方便排障）：
 *   0  通过        10 签名不符      11 清单缺失/损坏   12 拒绝降级
 *   13 执行器过旧   14 路径越界      15 基线过旧
 *   16 FACE_GAP    17 ANCHOR_MISMATCH  20 暂存哈希不符
 *     16 = 本机面摘要与清单目标不符（缺中间版本/面内容落后） → 给出精确缺失版本与补包清单
 *     17 = 包试图更换信任锚，或签发用锚与本机锚不一致（增量包不许换锚）
 *
 * 面摘要口径（与 make-update.mjs 同式）：
 *   面 = 安装根下的一组路径（MEditor 当前只有 resources/app 一个面）
 *   摘要 = sha256(按路径排序的 "path\tsha256\tmode\n" 行聚合)
 *   clean 机：从清单读出 faces[name].inventory（逐文件 path+sha256+mode）
 *   对非携带面：逐文件校验本机是否完全一致 → 不一致即 FACE_GAP
 *   对携带面：暂存校验阶段已覆盖；换装后不再回查
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const EXIT = {
  OK: 0,
  BAD_SIG: 10,
  BAD_MANIFEST: 11,
  DOWNGRADE: 12,
  UPDATER_TOO_OLD: 13,
  UNSAFE_PATH: 14,
  BASE_TOO_OLD: 15,
  FACE_GAP: 16,
  ANCHOR_MISMATCH: 17,
  HASH: 20,
};

function fail(code, message) {
  console.error(message);
  process.exit(code);
}

/** 路径白名单：相对路径、正斜杠、无 ..、不含反斜杠/冒号（防 Windows 盘符与 tar-slip）。 */
function unsafePath(rel) {
  if (!rel || rel.startsWith('/') || rel.startsWith('\\')) return '绝对路径';
  if (rel.includes('..')) return '含 ..';
  if (rel.includes('\\')) return '含反斜杠';
  if (/^[A-Za-z]:/.test(rel)) return '含盘符';
  if (rel === 'UPDATE-MANIFEST.json' || rel === 'UPDATE-MANIFEST.sig') return '清单自身不可作为载荷';
  return '';
}

function readManifest(manifestPath, sigPath, pubkeyPath) {
  const bytes = fs.readFileSync(manifestPath);
  const sigText = fs.readFileSync(sigPath, 'utf8').trim();
  const sig = Buffer.from(sigText, 'base64');
  if (sig.length !== 64) fail(EXIT.BAD_SIG, `签名长度异常（${sig.length} 字节，ed25519 应为 64）`);
  let publicKey;
  try {
    publicKey = crypto.createPublicKey(fs.readFileSync(pubkeyPath));
  } catch (e) {
    fail(EXIT.BAD_SIG, `公钥不可读：${pubkeyPath}（${e && e.message}）`);
  }
  let ok = false;
  try {
    ok = crypto.verify(null, bytes, publicKey, sig);
  } catch (e) {
    fail(EXIT.BAD_SIG, `验签异常：${e && e.message}`);
  }
  if (!ok) {
    fail(EXIT.BAD_SIG, '签名不符：包被改过，或不是本机信任的发布密钥所签——拒绝换装');
  }
  let manifest;
  try {
    manifest = JSON.parse(bytes.toString('utf8'));
  } catch (e) {
    fail(EXIT.BAD_MANIFEST, `清单不是合法 JSON：${e && e.message}`);
  }
  if (!manifest || manifest.schema !== 1) fail(EXIT.BAD_MANIFEST, `不认识的清单 schema：${manifest && manifest.schema}`);
  if (!Array.isArray(manifest.files)) fail(EXIT.BAD_MANIFEST, '清单缺 files 数组');
  return { manifest, bytes };
}

/** 读取 PEM 公钥并导出 SPKI DER（忽略换行/格式差异）。 */
function loadAnchorDer(pubkeyPath) {
  const pem = fs.readFileSync(pubkeyPath, 'utf8').trim();
  const pub = crypto.createPublicKey({ key: pem, format: 'pem', type: 'spki' });
  return pub.export({ type: 'spki', format: 'der' });
}

/** 计算面摘要（与打包侧同式）。 */
function digestOf(list) {
  const h = crypto.createHash('sha256');
  for (const f of [...list].sort((a, b) => (a.path < b.path ? -1 : 1))) {
    h.update(`${f.path}\t${f.sha256}\t${f.mode}\n`);
  }
  return h.digest('hex');
}

/** 读取本机某面的实际摘要（走清单的 inventory 清单：逐文件读盘比对）。 */
function computeFaceDigest(root, inventory) {
  const h = crypto.createHash('sha256');
  for (const entry of inventory) {
    const full = path.join(root, entry.path);
    if (!fs.existsSync(full)) return { ok: false, missing: entry.path };
    const sha = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    if (sha !== entry.sha256) return { ok: false, mismatch: entry.path, expected: entry.sha256, actual: sha };
    h.update(`${entry.path}\t${entry.sha256}\t${entry.mode}\n`);
  }
  return { ok: true, digest: h.digest('hex') };
}

/** 在 history 中找到某面摘要首次等于 targetDigest 的版本。
 * 优先返回 carriedFaces 包含该面的记录（那才是真正「带着这面」的版本），
 * 否则退回任意摘要匹配的记录。
 * history 由新到旧，所以首个命中即「最近一次改动该面」的版本。 */
function findIntroducingRelease(history, faceName, targetDigest) {
  if (!history || !targetDigest) return null;
  // 优先找 carried 的
  for (const entry of history) {
    const fd = entry.faces && entry.faces[faceName];
    if (fd && String(fd) === targetDigest) {
      const carried = entry.carriedFaces && entry.carriedFaces.includes(faceName);
      if (carried) return { version: entry.version, seq: entry.seq, pkg: entry.package || null };
    }
  }
  // 兜底：只要摘要匹配就返回（有可能该面从未被单独携带，如首版全量包）
  for (const entry of history) {
    const fd = entry.faces && entry.faces[faceName];
    if (fd && String(fd) === targetDigest) {
      return { version: entry.version, seq: entry.seq, pkg: entry.package || null };
    }
  }
  return null;
}

function cmdSig(opts) {
  const installedSeq = fs.existsSync(opts.installedSeqFile)
    ? (fs.readFileSync(opts.installedSeqFile, 'utf8').trim() || '0')
    : '0';
  const { manifest, bytes } = readManifest(opts.manifest, opts.sig, opts.pubkey);

  const updaterVersion = opts.updaterVersion;
  const minUpdater = Number.parseInt(manifest.minUpdater ?? 1, 10) || 1;
  if (minUpdater > updaterVersion) {
    fail(EXIT.UPDATER_TOO_OLD,
      `清单要求执行器 >= ${minUpdater}，本机为 ${updaterVersion}：请先手动换装一次全量包（包内执行器随应用升级）`);
  }
  if (!opts.allowDowngrade
    && Number.parseInt(manifest.seq ?? '0', 10) <= Number.parseInt(installedSeq, 10)) {
    fail(EXIT.DOWNGRADE,
      `拒绝降级：清单 seq=${manifest.seq} 不高于已安装 seq=${installedSeq}（旧包重放/回滚）`);
  }
  // 最小基线：包声明「本包要求已装版本至少 seq=N」→ 中间版本不许跳过
  const minBaseSeq = Number.parseInt(manifest.minBaseSeq ?? '0', 10) || 0;
  if (minBaseSeq > 0 && Number.parseInt(installedSeq, 10) < minBaseSeq) {
    fail(EXIT.BASE_TOO_OLD,
      `本包要求基线 seq >= ${minBaseSeq}，本机为 seq=${installedSeq}：中间版本不能跳过，`
      + '请先安装 seq 在两者之间的升级包（拒装，安装根未改动）');
  }

  const replaceDirs = (manifest.replaceDirs || []).map(String);
  for (const dir of replaceDirs) {
    const bad = unsafePath(dir);
    if (bad) fail(EXIT.UNSAFE_PATH, `整目录替换路径不安全（${bad}）：${dir}`);
  }
  for (const rel of manifest.files.map((f) => String((f && f.path) || ''))) {
    const bad = unsafePath(rel);
    if (bad) fail(EXIT.UNSAFE_PATH, `载荷路径不安全（${bad}）：${rel}`);
  }
  for (const rel of (manifest.delete || []).map(String)) {
    const bad = unsafePath(rel);
    if (bad) fail(EXIT.UNSAFE_PATH, `删除路径不安全（${bad}）：${rel}`);
  }

  // 一致性规则：若整目录替换包含前端 dist（或其子目录），载荷**必须**带 resources/app/index.html
  const replacesDist = (manifest.replaceDirs || []).some((d) =>
    d === 'resources/app/dist' || d.startsWith('resources/app/dist/'));
  if (replacesDist) {
    const hasEntry = manifest.files.some((f) => String(f.path) === 'resources/app/index.html');
    if (!hasEntry) {
      fail(EXIT.BAD_MANIFEST,
        '整目录替换了前端 dist，但载荷缺 resources/app/index.html（入口会指向已删的旧资产）');
    }
  }

  // ============================================================ 信任锚一致性
  // 1) 清单声明的 anchorSha256（SPKI DER sha256）必须等于本机已装锚的 SPKI DER sha256
  //    （增量包不许换锚；若签发用的锚 ≠ 本机已装锚 → 拒装，必须全量包换锚）
  if (manifest.anchorSha256) {
    const installedDer = loadAnchorDer(opts.pubkey);
    const installedSha = crypto.createHash('sha256').update(installedDer).digest('hex');
    if (manifest.anchorSha256 !== installedSha) {
      fail(EXIT.ANCHOR_MISMATCH,
        `信任锚不匹配：清单声明 anchorSha256=${manifest.anchorSha256.slice(0,12)}..，本机为 ${installedSha.slice(0,12)}.. —— 增量包不许换锚，请先换装全量包`);
    }
  }
  // 2) 若载荷里带了 resources/app/update-pubkey.pem，其 SPKI DER 必须等于本机已装锚（增量包不许换锚）
  //    （暂存校验阶段再查载荷实际字节；此处仅做清单层提示）

  // ============================================================ 面基线核对
  // 清单 faces[name] = {owner, carried, digest, inventory}。非携带面：本机实际摘要必须等于目标摘要。
  // 若不等 → 本机缺中间版本 → 给出精确缺失版本与补包指引。
  if (manifest.faces && opts.root) {
    for (const [name, finfo] of Object.entries(manifest.faces)) {
      if (finfo.carried) continue; // 携带面在暂存校验阶段已覆盖，换装后即同步
      const inventory = finfo.inventory || finfo.files || [];
      if (!inventory || !inventory.length) continue; // 旧版清单无面库存 → 跳过（兼容旧包）
      const targetDigest = finfo.digest;
      if (!targetDigest) continue; // 旧版无面摘要 → 宽容
      const faceCheck = computeFaceDigest(opts.root, inventory);
      if (!faceCheck.ok) {
        const missingDetail = faceCheck.missing
          ? `缺文件 ${faceCheck.missing}`
          : `文件 ${faceCheck.mismatch} 哈希不符（期望 ${faceCheck.expected} 实际 ${faceCheck.actual}）`;
        // 在 history 中找到「目标摘要」首次出现的版本 → 那正是缺的版本
        const rel = findIntroducingRelease(manifest.history || [], name, finfo.digest);
        let guidance = `本机 ${name} 面 ${missingDetail}，目标摘要 ${targetDigest.slice(0, 12)}..`;
        if (rel) {
          const pkgInfo = rel.pkg ? ` 包 ${rel.pkg.name} (sha256:${rel.pkg.sha256?.slice(0, 12)}..)` : '';
          guidance += ` —— 该面由版本 ${rel.version} (seq ${rel.seq}) 引入${pkgInfo}，请先安装该版本（或更新服务器配置到位时将自动补齐）`;
        } else {
          guidance += ' —— 升级记录中未找到对应版本，建议换装全量包';
        }
        fail(EXIT.FACE_GAP, `FACE_GAP: ${guidance}`);
      }
    }
  }

  const underReplaceDir = (rel) => replaceDirs.some((dir) => rel === dir || rel.startsWith(`${dir}/`));
  const lines = [
    `META\tseq\t${manifest.seq}`,
    `META\tversion\t${manifest.version}`,
    `META\tminUpdater\t${minUpdater}`,
    `META\tanchorSha256\t${manifest.anchorSha256 || ''}`,
  ];
  for (const dir of replaceDirs) lines.push(`REPLACE_DIR\t${dir}`);
  for (const rel of (manifest.delete || []).map(String)) lines.push(`DELETE\t${rel}`);
  for (const file of manifest.files) {
    const rel = String(file.path);
    if (underReplaceDir(rel)) continue;
    const mode = String(file.mode || '0644');
    if (!/^[0-7]{3,4}$/.test(mode)) fail(EXIT.BAD_MANIFEST, `权限位非法：${rel} mode=${mode}`);
    lines.push(`FILE\t${rel}\t${mode}\t${String(file.sha256)}`);
  }
  // 面摘要也写进 ops，供外层日志/诊断
  if (manifest.faces) {
    for (const [name, finfo] of Object.entries(manifest.faces)) {
      if (finfo.carried) lines.push(`FACE\t${name}\t${finfo.digest || ''}\tcarried`);
      else lines.push(`FACE\t${name}\t${finfo.digest || ''}\tinherit`);
    }
  }
  fs.writeFileSync(opts.opsOut, `${lines.join('\n')}\n`);
  console.log(`验签通过：seq=${manifest.seq} version=${manifest.version} files=${manifest.files.length}`
    + ` replaceDirs=${replaceDirs.length} delete=${(manifest.delete || []).length}`
    + ` faces=${manifest.faces ? Object.keys(manifest.faces).length : 0}`);
}

function cmdStage(opts) {
  const { manifest } = readManifest(opts.manifest, opts.sig, opts.pubkey);
  let checked = 0;
  for (const file of manifest.files) {
    const rel = String(file.path);
    const full = path.join(opts.stage, rel.split('/').join(path.sep));
    if (!fs.existsSync(full)) fail(EXIT.HASH, `暂存缺文件：${rel}`);
    const sha = crypto.createHash('sha256').update(fs.readFileSync(full)).digest('hex');
    if (sha !== String(file.sha256)) {
      fail(EXIT.HASH, `哈希不符：${rel}\n  清单 ${file.sha256}\n  实际 ${sha}`);
    }
    checked += 1;
  }
  // 面摘要自校验（携带面）：验暂存树的面摘要是否与清单一致（防漏带/篡改）
  if (manifest.faces) {
    for (const [name, finfo] of Object.entries(manifest.faces)) {
      if (!finfo.carried) continue;
      const inventory = finfo.inventory || finfo.files || [];
      if (!inventory || !inventory.length) continue;
      const faceCheck = computeFaceDigest(opts.stage, inventory);
      if (!faceCheck.ok) {
        fail(EXIT.HASH, `面 ${name} 摘要自校验失败：${faceCheck.missing ? '缺文件 ' + faceCheck.missing : '文件 ' + faceCheck.mismatch + ' 哈希不符'}`);
      }
    }
  }
  // 信任锚不可更换（装机侧兜底）：载荷若带 resources/app/update-pubkey.pem，
  // 其公钥必须与本机已装锚是**同一把**（按 SPKI DER 比）——
  // 增量包若能换锚，就把「今后哪些签名算数」交给了包作者。锚只随全量包更换。
  const anchorEntry = manifest.files.find((f) => String(f.path) === 'resources/app/update-pubkey.pem');
  if (anchorEntry) {
    const stagedAnchor = path.join(opts.stage, 'resources', 'app', 'update-pubkey.pem');
    let stagedDer = null;
    try {
      stagedDer = crypto.createPublicKey(fs.readFileSync(stagedAnchor))
        .export({ type: 'spki', format: 'der' });
    } catch (e) {
      fail(EXIT.ANCHOR_MISMATCH, `载荷内信任锚不可读：${e && e.message}`);
    }
    const installedDer = loadAnchorDer(opts.pubkey);
    if (!stagedDer.equals(installedDer)) {
      fail(EXIT.ANCHOR_MISMATCH,
        '升级包试图更换信任锚（resources/app/update-pubkey.pem 与本机已装锚不是同一把公钥）——'
        + '增量包不许换锚，请用全量包换装');
    }
  }
  console.log(`暂存校验通过：${checked} 个文件哈希与清单一致`);
}

function cmdState(opts) {
  const { manifest } = readManifest(opts.manifest, opts.sig, opts.pubkey);
  // 写 .installed-faces.json：{ seq, version, faces: {name: {digest, files}} }
  const state = {
    seq: manifest.seq,
    version: manifest.version,
    updatedAt: new Date().toISOString(),
    faces: {}
  };
  for (const [name, finfo] of Object.entries(manifest.faces || {})) {
    state.faces[name] = {
      digest: finfo.digest || null,
      files: finfo.files || 0,
      carried: !!finfo.carried
    };
  }
  if (opts.out) {
    fs.writeFileSync(opts.out, `${JSON.stringify(state, null, 2)}\n`);
    console.log(`状态写入 ${opts.out}`);
  } else {
    process.stdout.write(`${JSON.stringify(state)}\n`);
  }
}

function cmdHistory(opts) {
  const { manifest } = readManifest(opts.manifest, opts.sig, opts.pubkey);
  process.stdout.write(`${JSON.stringify(manifest.history || [], null, 2)}\n`);
}

function cmdInspect(opts) {
  const { manifest } = readManifest(opts.manifest, opts.sig, opts.pubkey);
  process.stdout.write(`${JSON.stringify(manifest)}\n`);
}

function parseArgs(argv) {
  const out = { updaterVersion: 3, allowDowngrade: false };
  const cmd = argv[0];
  for (let i = 1; i < argv.length; i += 1) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === '--manifest') out.manifest = next();
    else if (a === '--sig') out.sig = next();
    else if (a === '--pubkey') out.pubkey = next();
    else if (a === '--ops-out') out.opsOut = next();
    else if (a === '--stage') out.stage = next();
    else if (a === '--installed-seq') out.installedSeqFile = next();
    else if (a === '--updater-version') out.updaterVersion = Number.parseInt(next(), 10) || 3;
    else if (a === '--allow-downgrade') out.allowDowngrade = true;
    else if (a === '--root') out.root = next();
    else if (a === '--out') out.out = next();
  }
  return { cmd, opts: out };
}

const { cmd, opts } = parseArgs(process.argv.slice(2));
if (!opts.manifest || !opts.sig || !opts.pubkey) {
  console.error('用法：update-verify.mjs <sig|stage|state|history|inspect> --manifest <f> --sig <f> --pubkey <f> [...]');
  process.exit(2);
}
if (cmd === 'sig') {
  if (!opts.opsOut) fail(EXIT.BAD_MANIFEST, 'sig 模式需要 --ops-out');
  // --root 是面基线核对的依据（要读本机各面文件算摘要）——缺了就无法判「缺哪一面」
  if (!opts.root) fail(EXIT.BAD_MANIFEST, 'sig 模式需要 --root（面基线核对要读安装根）');
  cmdSig(opts);
} else if (cmd === 'stage') {
  if (!opts.stage) fail(EXIT.BAD_MANIFEST, 'stage 模式需要 --stage');
  cmdStage(opts);
} else if (cmd === 'state') {
  cmdState(opts);
} else if (cmd === 'history') {
  cmdHistory(opts);
} else if (cmd === 'inspect') {
  cmdInspect(opts);
} else {
  console.error(`未知子命令：${cmd}`);
  process.exit(2);
}
