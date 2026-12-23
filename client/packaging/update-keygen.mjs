#!/usr/bin/env node
/**
 * 升级签名密钥生成（升级包走「清单 + ed25519 签名」）。
 *
 * 用法：
 *   node packaging/update-keygen.mjs            # 首次生成（已有私钥则拒绝覆盖）
 *   node packaging/update-keygen.mjs --force    # 轮换：覆盖私钥与仓内公钥
 *
 * 纪律：
 * - **私钥永不入仓**：默认写到 ~/.meditor/update-key.pem（可用 --key 指定；
 *   也可用环境变量 MEDITOR_UPDATE_KEY 指向）。丢了私钥 = 不能再发升级包，
 *   只能手动换装全量包重新生成密钥对。
 * - **公钥入仓**：写到 client/electron-linux/app/update-pubkey.pem，随应用安装，
 *   是升级通道的信任锚（壳/更新器验签用）。
 * - 轮换会改变信任锚：老安装的公钥验不过新包 → 需手动换装一次全量包。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { generateKeyPairSync } from 'node:crypto';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const CLIENT = path.resolve(HERE, '..');
const PUB_IN_REPO = path.join(CLIENT, 'electron-linux', 'app', 'update-pubkey.pem');

const args = process.argv.slice(2);
const force = args.includes('--force');
const keyIdx = args.indexOf('--key');
const keyPath = keyIdx >= 0 && args[keyIdx + 1]
  ? path.resolve(args[keyIdx + 1])
  : (process.env.MEDITOR_UPDATE_KEY
    ? path.resolve(process.env.MEDITOR_UPDATE_KEY)
    : path.join(os.homedir(), '.meditor', 'update-key.pem'));

if (fs.existsSync(keyPath) && !force) {
  console.error(`私钥已存在：${keyPath}`);
  console.error('轮换密钥对请加 --force（注意：老安装需手动换装一次新全量包）。');
  process.exit(1);
}

const { publicKey, privateKey } = generateKeyPairSync('ed25519');
const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' });
const pubPem = publicKey.export({ type: 'spki', format: 'pem' });

fs.mkdirSync(path.dirname(keyPath), { recursive: true, mode: 0o700 });
fs.writeFileSync(keyPath, privPem, { mode: 0o600 });
fs.mkdirSync(path.dirname(PUB_IN_REPO), { recursive: true });
fs.writeFileSync(PUB_IN_REPO, pubPem);

console.log(`私钥：${keyPath}（mode 600，**不要入仓/不要外传**）`);
console.log(`公钥：${PUB_IN_REPO}（随应用安装，验签信任锚）`);
console.log('');
console.log('发布升级包时设置环境变量指向私钥，例如：');
console.log(`  MEDITOR_UPDATE_KEY="${keyPath}" node packaging/make-update.mjs ...`);
