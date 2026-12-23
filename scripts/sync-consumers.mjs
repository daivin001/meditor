/**
 * scripts/sync-consumers.mjs — 编辑器构建后一键同步全部下游消费方
 *
 * 用法：先构建编辑器（`npm run build` 或 `npm run build --workspace @meditor/editor`），
 * 再执行 `npm run sync:consumers`。可选开关：
 *   --skip-install   跳过 file: 消费方的 npm install（默认会跑）
 *   --publish        把新 TGZ 发布到 Nexus 私服（PagePen 用；需要已 npm login）
 *
 * 同步面（全部为同目录本地工程，路径与各消费方现有 sync 约定一致）：
 *   1. vendor 直拷（bundler 经 vite alias 解析，拷贝即生效）：
 *      - client（本项目桌面端，三件套）
 *      - ../yunbiji/client/vendor/meditor（meditor.js + meditor.css）
 *      - ../myapp/MEditor/vendor/meditor（三件套；旧脚本指向 PagePen fork，此处改喂本仓构建）
 *   2. @pagepen/meditor 重打包（../_meditor-pack）：
 *      - dist / dist-types / README.md 与 editor 构建产物对齐
 *      - 版本号 = editor 版本 + `-pagepen.N`（基版本变了 N 归 0，同基重打 N+1）
 *      - npm pack 产出 TGZ → 拷入 ../ibuddy、../xpms-editor 的 vendor/pagepen/
 *        并改写两项目 package.json 的 file: 引用（随后 npm install 刷新 node_modules）
 *   3. --publish：npm publish 新 TGZ 到 Nexus(ibuddy-npm)。
 *      注意：PagePen 目前钉的是旧版 @pagepen/meditor@0.1.0（PagePen 早期 fork），
 *      升级到 0.5.x 属 API 大版本迁移，需人工验证，本脚本不代改其依赖版本。
 */
import { spawnSync } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const repo = path.resolve(here, '..');
const claudeRoot = path.resolve(repo, '..');
const require = createRequire(import.meta.url);

const editorPkg = JSON.parse(readFileSync(path.join(repo, 'editor/package.json'), 'utf8'));
const editorVersion = editorPkg.version;
const editorDist = path.join(repo, 'editor/dist');
const editorDistTypes = path.join(repo, 'editor/dist-types');

const skipInstall = process.argv.includes('--skip-install');
const doPublish = process.argv.includes('--publish');

const fail = (msg) => {
  console.error(`[sync-consumers] ${msg}`);
  process.exit(1);
};
const run = (cmd, args, cwd, label) => {
  // Windows 下 npm/yarn/pnpm 是 .cmd,spawnSync 需 shell 才能解析批处理
  const r = spawnSync(cmd, args, { cwd, encoding: 'utf8', shell: process.platform === 'win32' });
  if (r.status !== 0) {
    fail(`${label} 失败:\n${r.stdout || ''}${r.stderr || ''}`);
  }
  console.log(`[sync-consumers] ✓ ${label}`);
};

/** 按消费方 packageManager 字段选包管理器(yarn workspace: 协议 npm 不认)。 */
const detectPm = (root) => {
  try {
    const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
    const pm = String(pkg.packageManager || '');
    if (pm.startsWith('yarn')) return 'yarn';
    if (pm.startsWith('pnpm')) return 'pnpm';
  } catch { /* 缺 package.json 按 npm 处理 */ }
  return 'npm';
};
const copyDir = (src, dest) => {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(path.dirname(dest), { recursive: true });
  cpSync(src, dest, { recursive: true });
};

// ---- 0. 前置:编辑器构建产物在场且新鲜 ----
if (!existsSync(path.join(editorDist, 'meditor.js'))) {
  fail(`未找到编辑器构建产物 ${editorDist}——先执行 npm run build`);
}

// ---- 1. vendor 直拷 ----
const vendored = [];
const syncVendorDir = (label, destDir, files) => {
  if (!existsSync(destDir)) {
    console.log(`[sync-consumers] 跳过 ${label}（目录不存在: ${destDir}）`);
    return;
  }
  mkdirSync(destDir, { recursive: true });
  for (const file of files) {
    const srcFile = path.join(editorDist, file);
    if (!existsSync(srcFile)) continue;
    cpSync(srcFile, path.join(destDir, file));
  }
  vendored.push(label);
  console.log(`[sync-consumers] ✓ vendor → ${label}`);
};

syncVendorDir('client（本项目桌面端）', path.join(repo, 'client/vendor/meditor'), [
  'meditor.js',
  'meditor.css',
  'style-inline.js'
]);
syncVendorDir('yunbiji/client', path.join(claudeRoot, 'yunbiji/client/vendor/meditor'), [
  'meditor.js',
  'meditor.css'
]);
syncVendorDir('myapp/MEditor', path.join(claudeRoot, 'myapp/MEditor/vendor/meditor'), [
  'meditor.js',
  'meditor.css',
  'style-inline.js'
]);

// ---- 2. @pagepen/meditor 重打包 + file: 消费方 ----
const packDir = path.join(claudeRoot, '_meditor-pack');
/** 最终保留的 TGZ 文件名(publish 段使用;pack 目录缺席时为 null)。 */
let packPublishTgz = null;
if (existsSync(packDir)) {
  // dist / dist-types 对齐构建产物
  copyDir(editorDist, path.join(packDir, 'dist'));
  copyDir(editorDistTypes, path.join(packDir, 'dist-types'));

  // 版本号:基版本变化 N 归 0;同基且内容与消费方现有一致则不升 N,变了才 N+1
  const packPkgPath = path.join(packDir, 'package.json');
  const packPkg = JSON.parse(readFileSync(packPkgPath, 'utf8'));
  const current = String(packPkg.version || '');
  const match = /^(\d+\.\d+\.\d+)-pagepen\.(\d+)$/.exec(current);
  let n = 0;
  if (match && match[1] === editorVersion) {
    n = Number(match[2]);
  }
  const crypto = require('node:crypto');
  const sha256 = (file) => crypto.createHash('sha256').update(readFileSync(file)).digest('hex');
  const packVersion = (n2) => {
    packPkg.version = `${editorVersion}-pagepen.${n2}`;
    writeFileSync(packPkgPath, `${JSON.stringify(packPkg, null, 2)}\n`);
    run('npm', ['pack', '--pack-destination', packDir], packDir, `npm pack ${packPkg.version}`);
    return `pagepen-meditor-${packPkg.version}.tgz`;
  };

  const consumersRoots = [
    path.join(claudeRoot, 'ibuddy/vendor/pagepen'),
    path.join(claudeRoot, 'xpms-editor/vendor/pagepen')
  ].filter(existsSync);

  // 试打当前 N:与任一消费方现有 TGZ 逐字节一致 → 内容没变,不升号不换装
  let tgzName = packVersion(n);
  const tgzPath = path.join(packDir, tgzName);
  const unchanged = consumersRoots.some((dir) => {
    const existing = path.join(dir, tgzName);
    return existsSync(existing) && sha256(existing) === sha256(tgzPath);
  });
  if (unchanged) {
    console.log(`[sync-consumers] ✓ 构建产物与已安装的 ${tgzName} 一致——消费方无需换装`);
    packPublishTgz = tgzName;
  } else {
  // 内容变了:N+1 重打,再分发
  tgzName = packVersion(n + 1);
  console.log(`[sync-consumers] ✓ _meditor-pack 版本 → ${packPkg.version}`);
  packPublishTgz = tgzName;

  // file: 消费方(ibuddy / xpms-editor):换 TGN + 改 package.json 引用 + npm install
  const fileConsumers = [
    { label: 'ibuddy', root: path.join(claudeRoot, 'ibuddy') },
    { label: 'xpms-editor', root: path.join(claudeRoot, 'xpms-editor') }
  ];
  for (const consumer of fileConsumers) {
    if (!existsSync(consumer.root)) {
      console.log(`[sync-consumers] 跳过 ${consumer.label}（目录不存在）`);
      continue;
    }
    const vendorDir = path.join(consumer.root, 'vendor/pagepen');
    mkdirSync(vendorDir, { recursive: true });
    // 清旧 TGZ,只留当前版(整目录语义防两代混存)
    for (const name of readdirSync(vendorDir)) {
      if (name.endsWith('.tgz')) rmSync(path.join(vendorDir, name));
    }
    cpSync(path.join(packDir, tgzName), path.join(vendorDir, tgzName));
    const pkgPath = path.join(consumer.root, 'package.json');
    const pkgText = readFileSync(pkgPath, 'utf8');
    const rewritten = pkgText.replace(
      /("@pagepen\/meditor"\s*:\s*")file:[^"]*(")/g,
      `$1file:vendor/pagepen/${tgzName}$2`
    );
    if (rewritten === pkgText) {
      console.log(`[sync-consumers] ⚠ ${consumer.label} package.json 无 file: 引用,未改写`);
    } else {
      writeFileSync(pkgPath, rewritten);
    }
    if (skipInstall) {
      console.log(`[sync-consumers] ⚠ ${consumer.label} --skip-install:记得手动 ${detectPm(consumer.root)} install`);
    } else {
      const pm = detectPm(consumer.root);
      run(pm, ['install'], consumer.root, `${consumer.label} ${pm} install`);
    }
  }
  }
} else {
  console.log('[sync-consumers] 跳过 _meditor-pack（目录不存在）');
}

// ---- 3. Nexus 发布(可选):PagePen 从私服拉包 ----
if (doPublish) {
  if (!packPublishTgz) {
    fail('没有可发布的 TGZ(_meditor-pack 缺席或未打包)');
  }
  run(
    'npm',
    ['publish', path.join(claudeRoot, '_meditor-pack', packPublishTgz), '--registry', 'http://192.168.1.10:18081/repository/ibuddy-npm/'],
    repo,
    `npm publish ${packPublishTgz} → Nexus`
  );
  console.log(
    '[sync-consumers] ⚠ PagePen 依赖钉在旧版 @pagepen/meditor@0.1.0(早期 fork),升级到 ' +
      `${editorVersion}-pagepen.x 属 API 迁移,需人工验证后改其 package.json 再 npm update`
  );
} else {
  console.log('[sync-consumers] 未发布 Nexus(加 --publish 开关;PagePen 用)');
}

console.log(`[sync-consumers] 完成。vendor 直拷:${vendored.length ? vendored.join(' / ') : '无'}`);
console.log('[sync-consumers] 提示:vite alias 类消费方(yunbiji/myapp/client)dev server 重启或热更后生效。');
