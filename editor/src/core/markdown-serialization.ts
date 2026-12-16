/**
 * core/markdown-serialization.ts — Markdown 换行与空段落的原生序列化
 *
 * Milkdown 默认用 `<br />` 占位保留非末尾空段落。对内那是编辑器节点，
 * 存盘则统一走 CommonMark 语法：硬换行输出尾随双空格，空段落输出空行。
 */
import type { Ctx } from '@milkdown/ctx';
import { editorViewCtx } from '@milkdown/core';
import { paragraphSchema } from '@milkdown/preset-commonmark';
import type { GetNodeSchema } from '@milkdown/utils';

/** remark-stringify 节点结构，只取这里判断所需的字段。 */
interface RemarkNodeLike {
  type?: string;
  children?: unknown[];
}

/**
 * Shift+Enter 硬换行：CommonMark 的「两个尾随空格 + LF」。
 * 统一所有 markdown 出口（getMarkdown、源码模式、块映射），不写 HTML `<br>`。
 */
export const serializeNativeHardBreak = (): string => '  \n';

/**
 * 空段落只保留普通空行分隔，不生成 `<br />` 占位。
 * 返回 0 = 相邻块之间单换行；其他块交给既有 join 规则。
 */
export const joinNativeEmptyParagraph = (
  left: RemarkNodeLike,
  right: RemarkNodeLike,
): 0 | undefined => {
  const emptyLeft = left.type === 'paragraph' && left.children?.length === 0;
  const emptyRight = right.type === 'paragraph' && right.children?.length === 0;
  return emptyLeft || emptyRight ? 0 : undefined;
};

/**
 * 包装 Milkdown 段落 schema：空段落输出空 mdast paragraph，而非 html `<br />`。
 * 普通段落完全沿用上游 runner（含尾随 hardbreak 的边界处理）。
 */
export const configureNativeMarkdownParagraphs = (ctx: Ctx): void => {
  const previousSchema = ctx.get(paragraphSchema.key) as GetNodeSchema;
  const wrapped: GetNodeSchema = (ctx) => {
    const schema = previousSchema(ctx);
    return {
      ...schema,
      toMarkdown: {
        ...schema.toMarkdown,
        runner: (state, node) => {
          const view = ctx.get(editorViewCtx);
          const lastNode = view.state?.doc.lastChild;
          if ((!node.content || node.content.size === 0) && node !== lastNode) {
            state.openNode('paragraph');
            state.closeNode();
            return;
          }
          schema.toMarkdown.runner(state, node);
        }
      }
    };
  };
  ctx.set(paragraphSchema.key, wrapped);
};
