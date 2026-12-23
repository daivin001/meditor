/**
 * plugins/custom/embed-block/embed-block-registry.ts — 扩展注册表(实例级)
 *
 * createMeditor({ extensions: [...] }) 的注册表构建:重复 type 首个生效,
 * 非法项忽略;查找 O(1)。
 */
import type { MeditorExternalBlockExtension, MeditorExternalBlockRegistry } from './embed-block-types';

/**
 * 构建扩展注册表。
 */
export const createEmbedExtensionRegistry = (
  extensions: readonly MeditorExternalBlockExtension[] | undefined,
): MeditorExternalBlockRegistry => {
  const byType = new Map<string, MeditorExternalBlockExtension>();
  for (const extension of extensions ?? []) {
    if (!extension || typeof extension.type !== 'string' || extension.type.length === 0) {
      continue;
    }
    if (typeof extension.render !== 'function') {
      continue;
    }
    if (!byType.has(extension.type)) {
      byType.set(extension.type, extension);
    }
  }
  return {
    get: (type: string) => byType.get(type),
  };
};
