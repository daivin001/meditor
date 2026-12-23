/**
 * plugins/custom/embed-block/embed-block-commands.ts — 外部内容块命令层(纯状态函数)
 *
 * 全部以 ProseMirror 状态入参、Transaction 出参的纯函数形态实现(headless 可测),
 * 调用方(createEditor 运行时)负责取视图、判只读并 dispatch。
 * 插入语义:选区/光标处 replaceSelectionWith(文本选区被替换,空选区按光标拆段插入);
 * 无可用落点时兜底文末追加并显式补尾随段落。撤销/重做走 ProseMirror history
 * (常规事务,无自定义 meta),块选区/复制粘贴由 schema atom + 粘贴重块号插件承接。
 */
import { Fragment, Slice, type Node as ProseNode } from '@milkdown/prose/model';
import { NodeSelection, TextSelection, type EditorState, type Transaction } from '@milkdown/prose/state';
import type {
  MeditorExternalBlockInsertResult,
  MeditorExternalBlockInsertSpec,
  MeditorExternalBlockUpdateSpec,
} from './embed-block-types';
import {
  EMBED_BLOCK_NODE_NAME,
  applyEmbedBlockUpdate,
  decodeEmbedPayload,
  encodeEmbedBlock,
  newEmbedBlockId,
} from './embed-block-payload';

/**
 * 在文档中按 blockId 查找外部内容块(首个匹配;未找到返回 null)。
 */
export const findEmbedBlock = (
  doc: ProseNode,
  blockId: string,
): { node: ProseNode; pos: number; size: number } | null => {
  let found: { node: ProseNode; pos: number; size: number } | null = null;
  doc.descendants((node, pos) => {
    if (found) return false;
    if (node.type.name !== EMBED_BLOCK_NODE_NAME) return true;
    const decoded = decodeEmbedPayload(String(node.attrs.value ?? ''));
    if (decoded && decoded.blockId === blockId) {
      found = { node, pos, size: node.nodeSize };
      return false;
    }
    return true;
  });
  return found;
};

/**
 * 在光标/选区处插入外部内容块;无可用落点时兜底文末追加。
 * 只读(或 schema 未注册/载荷超限)返回 null,不产生事务。
 */
export const insertEmbedBlockTransaction = (
  state: EditorState,
  spec: MeditorExternalBlockInsertSpec,
  options: { readOnly?: boolean } = {},
): { tr: Transaction; result: MeditorExternalBlockInsertResult } | null => {
  if (options.readOnly) return null;
  const nodeType = state.schema.nodes[EMBED_BLOCK_NODE_NAME];
  if (!nodeType) return null;
  const blockId = spec.blockId || newEmbedBlockId();
  const encoded = encodeEmbedBlock(spec, blockId);
  if (encoded === null) return null;
  const blockNode = nodeType.create({ value: encoded });

  // 首选光标/选区处:replaceSelectionWith 由 fit 自动拆段安放块节点
  // (与 slash 菜单插入 csvdata/layout 块同一模式)。
  const cursorTr = state.tr.replaceSelectionWith(blockNode, false);
  const placed = findEmbedBlock(cursorTr.doc, blockId);
  if (placed) {
    cursorTr.setSelection(NodeSelection.create(cursorTr.doc, placed.pos));
    return { tr: cursorTr, result: { blockId, position: 'cursor' } };
  }

  // 兜底:文末追加 + 尾随空段落(块后保持可输入位;trailingParagraph 插件在场时幂等)。
  const endTr = state.tr;
  const endPos = endTr.doc.content.size;
  endTr.insert(endPos, blockNode);
  const paragraphType = state.schema.nodes.paragraph;
  const afterEnd = endPos + blockNode.nodeSize;
  if (paragraphType) {
    endTr.insert(afterEnd, paragraphType.create());
  }
  const placedAtEnd = findEmbedBlock(endTr.doc, blockId);
  if (placedAtEnd) {
    endTr.setSelection(NodeSelection.create(endTr.doc, placedAtEnd.pos));
  }
  return { tr: endTr, result: { blockId, position: 'end' } };
};

/**
 * 按 blockId 更新外部内容块载荷(字段级合并;只读由调用方拦截)。
 * 未找到块/合并超限返回 null。
 */
export const updateEmbedBlockTransaction = (
  state: EditorState,
  blockId: string,
  update: MeditorExternalBlockUpdateSpec,
): Transaction | null => {
  const found = findEmbedBlock(state.doc, blockId);
  if (!found) return null;
  const nextValue = applyEmbedBlockUpdate(String(found.node.attrs.value ?? ''), update);
  if (nextValue === null) return null;
  if (nextValue === found.node.attrs.value) {
    return null;
  }
  const tr = state.tr;
  tr.setNodeMarkup(found.pos, undefined, { ...found.node.attrs, value: nextValue });
  return tr;
};

/**
 * 按 blockId 删除外部内容块;光标落在删除点近旁(文本位置)。
 * 未找到返回 null。
 */
export const removeEmbedBlockTransaction = (
  state: EditorState,
  blockId: string,
): Transaction | null => {
  const found = findEmbedBlock(state.doc, blockId);
  if (!found) return null;
  const tr = state.tr;
  tr.delete(found.pos, found.pos + found.size);
  const resolved = tr.doc.resolve(Math.min(found.pos, tr.doc.content.size));
  tr.setSelection(TextSelection.near(resolved));
  return tr;
};

/**
 * 粘贴/拖放切片重块号:切片内的外部内容块一律生成新 blockId(源身份字段原样保留),
 * 避免「复制卡片再粘贴」产生重复实例 ID。非嵌入节点递归处理子内容。
 */
export const reblockEmbedSlice = (slice: Slice): Slice => {
  const reblockFragment = (fragment: Fragment): Fragment => {
    const nodes: ProseNode[] = [];
    fragment.forEach((child) => {
      if (child.type.name === EMBED_BLOCK_NODE_NAME) {
        const value = String(child.attrs.value ?? '');
        try {
          const parsed: unknown = JSON.parse(value);
          if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
            (parsed as Record<string, unknown>).blockId = newEmbedBlockId();
            nodes.push(child.type.create({ value: JSON.stringify(parsed) }, child.content, child.marks));
            return;
          }
        } catch {
          /* 解析失败按原节点保留 */
        }
      }
      if (child.childCount > 0) {
        nodes.push(child.copy(reblockFragment(child.content)));
        return;
      }
      nodes.push(child);
    });
    return Fragment.fromArray(nodes);
  };
  return new Slice(reblockFragment(slice.content), slice.openStart, slice.openEnd);
};
