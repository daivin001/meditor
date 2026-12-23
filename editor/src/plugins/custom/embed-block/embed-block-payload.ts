/**
 * plugins/custom/embed-block/embed-block-payload.ts — 外部内容块围栏 JSON 协议(纯函数层)
 *
 * 围栏体是单个 JSON 对象,平铺形态:{version, blockId, type, fallback?, ...宿主数据}。
 * 保留键(version/blockId/type/fallback)由本层维护;宿主数据原样平铺保留——
 * 未知键 / 未知 version 不做任何改写(更新时按既有键序合并,非破坏性)。
 * 所有函数无 DOM 依赖,headless 可测。
 */
import type {
  MeditorExternalBlockFallback,
  MeditorExternalBlockInsertSpec,
  MeditorExternalBlockUpdateSpec,
} from './embed-block-types';
import { MEDITOR_EMBED_PROTOCOL_VERSION } from './embed-block-types';

/**
 * 围栏 lang(节点名同名;大小写/首尾空白在解析层归一化)。
 */
export const EMBED_FENCE_LANG = 'yunbiji-embed';

/**
 * 外部内容块 ProseMirror 节点名。
 */
export const EMBED_BLOCK_NODE_NAME = 'yunbiji-embed';

/**
 * 围栏 JSON 字节上限(超出拒绝编码,防把大载荷塞进正文)。
 */
export const EMBED_MAX_JSON_BYTES = 64 * 1024;

/**
 * 可读快照字段长度上限(解析层强制截断)。
 */
export const EMBED_FALLBACK_TITLE_MAX = 200;
export const EMBED_FALLBACK_TEXT_MAX = 2000;

/**
 * 保留键:协议级字段(meditor 维护;宿主 data 中的同名键被忽略)。
 */
const RESERVED_KEYS = new Set(['version', 'blockId', 'type', 'fallback']);

/** UTF-8 字节长度(TextEncoder 双端可用)。 */
const byteLengthOf = (text: string): number => new TextEncoder().encode(text).length;

/** 截断到长度上限(按码元截断,足够保守)。 */
const truncate = (text: string, max: number): string =>
  text.length > max ? text.slice(0, max) : text;

/**
 * 规范化可读快照(缺失字段剔除;超限截断)。
 */
export const normalizeEmbedFallback = (
  fallback: unknown,
): MeditorExternalBlockFallback | null => {
  if (fallback === null || fallback === undefined || typeof fallback !== 'object' || Array.isArray(fallback)) {
    return null;
  }
  const record = fallback as Record<string, unknown>;
  const result: MeditorExternalBlockFallback = {};
  if (typeof record.title === 'string' && record.title.length > 0) {
    result.title = truncate(record.title, EMBED_FALLBACK_TITLE_MAX);
  }
  if (typeof record.text === 'string' && record.text.length > 0) {
    result.text = truncate(record.text, EMBED_FALLBACK_TEXT_MAX);
  }
  return Object.keys(result).length > 0 ? result : null;
};

/**
 * 解码围栏体为块载荷(严格校验;非法返回 null)。
 * - 顶层必须是普通对象;version 必须是 ≥1 的整数(未知大版本照样通过——
 *   降级渲染由展示层按 version !== 当前协议版本 提示,数据无损保留);
 * - blockId/type 必须是非空字符串(长度上限 128/100);
 * - 其余键收进 data(平铺);fallback 单独规范化。
 */
export interface DecodedEmbedPayload {
  version: number;
  blockId: string;
  type: string;
  data: Record<string, unknown>;
  fallback: MeditorExternalBlockFallback | null;
}

export const decodeEmbedPayload = (value: string): DecodedEmbedPayload | null => {
  if (typeof value !== 'string' || value.length === 0) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const record = parsed as Record<string, unknown>;
  const version = record.version;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) return null;
  const blockId = record.blockId;
  if (typeof blockId !== 'string' || blockId.length === 0 || blockId.length > 128) return null;
  const type = record.type;
  if (typeof type !== 'string' || type.length === 0 || type.length > 100) return null;
  const data: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(record)) {
    if (key === 'fallback') continue;
    if (!RESERVED_KEYS.has(key)) data[key] = item;
  }
  return { version, blockId, type, data, fallback: normalizeEmbedFallback(record.fallback) };
};

/**
 * 生成块实例 ID(UUID;运行环境缺 crypto.randomUUID 时退化为随机串)。
 */
export const newEmbedBlockId = (): string => {
  const globalCrypto = typeof crypto !== 'undefined' ? crypto : undefined;
  if (globalCrypto && typeof globalCrypto.randomUUID === 'function') {
    return globalCrypto.randomUUID();
  }
  return `embed-${Math.random().toString(36).slice(2)}-${Math.random().toString(36).slice(2)}`;
};

/**
 * 编码插入载荷为围栏 JSON(键序:version → blockId → type → fallback → data 平铺)。
 * 超出字节上限返回 null(调用方按失败处理,不静默截断)。
 */
export const encodeEmbedBlock = (
  spec: MeditorExternalBlockInsertSpec,
  blockId: string,
): string | null => {
  if (typeof spec.type !== 'string' || spec.type.length === 0 || spec.type.length > 100) {
    return null;
  }
  const version = spec.version ?? MEDITOR_EMBED_PROTOCOL_VERSION;
  if (typeof version !== 'number' || !Number.isInteger(version) || version < 1) return null;
  const payload: Record<string, unknown> = { version, blockId, type: spec.type };
  const fallback = normalizeEmbedFallback(spec.fallback);
  if (fallback) payload.fallback = fallback;
  if (spec.data !== null && spec.data !== undefined && typeof spec.data === 'object' && !Array.isArray(spec.data)) {
    for (const [key, item] of Object.entries(spec.data)) {
      if (!RESERVED_KEYS.has(key)) payload[key] = item;
    }
  }
  const encoded = JSON.stringify(payload);
  return byteLengthOf(encoded) <= EMBED_MAX_JSON_BYTES ? encoded : null;
};

/**
 * 按更新补丁合并既有围栏 JSON(返回新 JSON 文本;非法/超限返回 null)。
 * - 保留键 version/blockId/type 原样保留(身份不可改写);
 * - fallback 整体替换(补丁未带 fallback 则保留原值);
 * - data 键平铺合并:既有键序保持,新键追加;
 * - 未知键 / 未知 version 原样保留(无损)。
 */
export const applyEmbedBlockUpdate = (
  currentValue: string,
  update: MeditorExternalBlockUpdateSpec,
): string | null => {
  const decoded = decodeEmbedPayload(currentValue);
  if (!decoded) return null;
  // 以既有 JSON 的原始键序为基准重建(保留未知键在原位)。
  let original: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(currentValue);
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    original = parsed as Record<string, unknown>;
  } catch {
    return null;
  }
  const payload: Record<string, unknown> = {};
  const patch = update.data;
  const hasPatch = patch !== null && patch !== undefined && typeof patch === 'object' && !Array.isArray(patch);
  // fallback 裁决:update 带 fallback → 原位替换(规范化为空时赋 undefined,
  // JSON.stringify 会丢弃该键,语义即移除);未带 → 原样保留。
  const fallbackOverridden = update.fallback !== undefined;
  const fallbackOverride = fallbackOverridden ? normalizeEmbedFallback(update.fallback) : null;
  // 既有键序输出;patch 命中的键取新值,未命中的取原值。
  for (const [key, item] of Object.entries(original)) {
    if (key === 'fallback') {
      payload.fallback = fallbackOverridden ? (fallbackOverride ?? undefined) : item;
      continue;
    }
    if (hasPatch && !RESERVED_KEYS.has(key) && Object.prototype.hasOwnProperty.call(patch, key)) {
      payload[key] = (patch as Record<string, unknown>)[key];
      continue;
    }
    payload[key] = item;
  }
  if (hasPatch) {
    for (const [key, item] of Object.entries(patch as Record<string, unknown>)) {
      if (!RESERVED_KEYS.has(key) && !Object.prototype.hasOwnProperty.call(payload, key)) {
        payload[key] = item;
      }
    }
  }
  if (fallbackOverridden && !Object.prototype.hasOwnProperty.call(original, 'fallback') && fallbackOverride) {
    payload.fallback = fallbackOverride;
  }
  const encoded = JSON.stringify(payload);
  return byteLengthOf(encoded) <= EMBED_MAX_JSON_BYTES ? encoded : null;
};

/**
 * 围栏 lang 是否为本插件接管的外部内容块(大小写/空白归一化)。
 */
export const isEmbedFenceLang = (lang: string): boolean =>
  String(lang ?? '').trim().toLowerCase() === EMBED_FENCE_LANG;
