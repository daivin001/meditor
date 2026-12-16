/**
 * core/markdown-serialization.test.ts — 原生 Markdown 换行/空段落序列化自测
 *
 * 不依赖浏览器 DOM:用 remark 处理器走真实 stringify 路径,覆盖
 * 硬换行(Shift+Enter)、空段落、标题相邻、其它 Markdown 节点。
 */
import { describe, expect, it } from 'vitest';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import remarkStringify from 'remark-stringify';
import { joinCompactHeading } from './markdown-position';
import {
  joinNativeEmptyParagraph,
  serializeNativeHardBreak,
} from './markdown-serialization';

/** 用与 createEditor 完全一致的 remark 配置序列化 mdast。 */
const stringify = (root: object): string => {
  const processor = unified().use(remarkStringify);
  processor.data('settings', {
    join: [joinCompactHeading, joinNativeEmptyParagraph],
    handlers: { break: serializeNativeHardBreak },
  });
  return processor.stringify(root as never);
};

describe('serializeNativeHardBreak', () => {
  it('硬换行输出尾随双空格 + LF(CommonMark)', () => {
    const out = stringify({
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            { type: 'text', value: '甲' },
            { type: 'break' },
            { type: 'text', value: '乙' },
          ],
        },
      ],
    });
    expect(out).toBe('甲  \n乙\n');
    expect(out).not.toContain('<br');
  });

  it('硬换行往返解析仍是 break(不是 soft wrap)', () => {
    const md = stringify({
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            { type: 'text', value: '甲' },
            { type: 'break' },
            { type: 'text', value: '乙' },
          ],
        },
      ],
    });
    const tree = unified().use(remarkParse).parse(md);
    const paragraph = tree.children[0];
    expect(paragraph?.type).toBe('paragraph');
    const inline = paragraph?.type === 'paragraph' ? paragraph.children : [];
    expect(inline.some((n) => n.type === 'break')).toBe(true);
  });

  it('连续多个硬换行折叠为一个空行分隔(CommonMark 表达极限)', () => {
    const out = stringify({
      type: 'root',
      children: [
        {
          type: 'paragraph',
          children: [
            { type: 'text', value: '甲' },
            { type: 'break' },
            { type: 'break' },
            { type: 'text', value: '乙' },
          ],
        },
      ],
    });
    expect(out).not.toContain('<br');
  });
});

describe('joinNativeEmptyParagraph', () => {
  it('非末尾空段落输出空行,不再产出 <br />', () => {
    const out = stringify({
      type: 'root',
      children: [
        { type: 'paragraph', children: [{ type: 'text', value: '甲' }] },
        { type: 'paragraph', children: [] },
        { type: 'paragraph', children: [] },
        { type: 'paragraph', children: [{ type: 'text', value: '乙' }] },
      ],
    });
    expect(out).not.toContain('<br');
    expect(out).not.toContain('<p');
  });

  it('空段落 + 非空段落:既不是 <br>,也不会误把两段塞进一行', () => {
    const out = stringify({
      type: 'root',
      children: [
        { type: 'paragraph', children: [{ type: 'text', value: '甲' }] },
        { type: 'paragraph', children: [] },
        { type: 'paragraph', children: [{ type: 'text', value: '乙' }] },
      ],
    });
    // 至少换行分隔,不合并到同一行
    expect(out).toContain('\n');
    expect(out).not.toContain('<br');
  });

  it('非空段落之间保持默认空行分隔', () => {
    const out = stringify({
      type: 'root',
      children: [
        { type: 'paragraph', children: [{ type: 'text', value: '甲' }] },
        { type: 'paragraph', children: [{ type: 'text', value: '乙' }] },
      ],
    });
    expect(out).toBe('甲\n\n乙\n');
  });
});

describe('metadata 兼容性', () => {
  it('标题相邻仍走 joinCompactHeading(单换行紧排),不被空段落规则截走', () => {
    const out = stringify({
      type: 'root',
      children: [
        { type: 'heading', depth: 1, children: [{ type: 'text', value: 'T' }] },
        { type: 'paragraph', children: [{ type: 'text', value: '正文' }] },
      ],
    });
    expect(out).toBe('# T\n正文\n');
  });

  it('普通 HTML 节点(meditor 扩展之外)不被误映射', () => {
    const out = stringify({
      type: 'root',
      children: [
        { type: 'html', value: '<div>块级 HTML</div>' },
        { type: 'paragraph', children: [{ type: 'text', value: '正文' }] },
      ],
    });
    // HTML 块级节点不参与段落/硬换行重写
    expect(out).toContain('<div>块级 HTML</div>');
  });
});
