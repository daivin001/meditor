/**
 * embed-block.test.ts — 通用外部结构化内容块自测(纯函数 + headless ProseMirror)
 *
 * 覆盖:围栏 lang 解析、mdast 往返(合法/非法/嵌套)、载荷编解码(保留键/未知字段/
 * 大小上限/未知版本)、blockId 更新合并(键序保持/保留键保护)、插入/更新/删除命令
 * (含只读拒绝、undo 恢复、双块独立性)、粘贴重块号(新 ID + 源身份保留)。
 */
import { describe, expect, it } from 'vitest';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { Fragment, Schema, Slice, type Node as ProseNode } from '@milkdown/prose/model';
import { EditorState } from '@milkdown/prose/state';
import { history, undo } from '@milkdown/prose/history';
import { NodeSelection } from '@milkdown/prose/state';
import {
  EMBED_BLOCK_NODE_NAME,
  applyEmbedBlockUpdate,
  decodeEmbedPayload,
  encodeEmbedBlock,
  isEmbedFenceLang,
  newEmbedBlockId,
  normalizeEmbedFallback,
} from './embed-block-payload';
import { transformEmbedCode } from './embed-block-plugin';
import {
  findEmbedBlock,
  insertEmbedBlockTransaction,
  removeEmbedBlockTransaction,
  reblockEmbedSlice,
  updateEmbedBlockTransaction,
} from './embed-block-commands';
import { createEmbedExtensionRegistry } from './embed-block-registry';

describe('isEmbedFenceLang', () => {
  it('精确匹配(大小写/空白归一化)', () => {
    expect(isEmbedFenceLang('yunbiji-embed')).toBe(true);
    expect(isEmbedFenceLang('  YUNBIJI-EMBED ')).toBe(true);
  });

  it('其它语言不劫持', () => {
    expect(isEmbedFenceLang('ts')).toBe(false);
    expect(isEmbedFenceLang('json')).toBe(false);
    expect(isEmbedFenceLang('yunbiji-embed:mail')).toBe(false);
    expect(isEmbedFenceLang('')).toBe(false);
  });
});

describe('transformEmbedCode(mdast 级往返)', () => {
  const parseTopLevelTypes = (md: string): Array<{ type: string; value?: string }> => {
    const tree = unified().use(remarkParse).parse(md) as {
      children: Array<{ type: string; value?: string }>;
    };
    transformEmbedCode(tree as never);
    return tree.children;
  };

  const MAIL_MD = [
    '```yunbiji-embed',
    '{"version":1,"blockId":"b1","type":"ibuddy.mail","fallback":{"title":"周报"}}',
    '```',
  ].join('\n');

  it('合法围栏改写为内容块节点', () => {
    expect(parseTopLevelTypes(MAIL_MD).map((n) => n.type)).toEqual(['yunbiji-embed']);
  });

  it('非法 JSON 围栏保留为普通 code 节点', () => {
    const md = ['```yunbiji-embed', '这不是 JSON', '```'].join('\n');
    const nodes = parseTopLevelTypes(md);
    expect(nodes.map((n) => n.type)).toEqual(['code']);
    expect(nodes[0]?.value).toContain('这不是 JSON');
  });

  it('普通语言围栏不受影响', () => {
    const md = ['```ts', 'const a = 1;', '```'].join('\n');
    expect(parseTopLevelTypes(md).map((n) => n.type)).toEqual(['code']);
  });

  it('嵌套容器(引用块)内同样改写', () => {
    const inner = MAIL_MD.split('\n').map((line) => `> ${line}`).join('\n');
    const md = ['> 引导', '>', inner].join('\n');
    const tree = unified().use(remarkParse).parse(md) as never as {
      type: string;
      children: Array<{ type: string; children?: Array<{ type: string }> }>;
    };
    transformEmbedCode(tree);
    expect(tree.type).toBe('root');
    const quote = tree.children[0];
    expect(quote?.type).toBe('blockquote');
    expect(quote?.children?.some((c) => c.type === EMBED_BLOCK_NODE_NAME)).toBe(true);
  });
});

describe('decodeEmbedPayload / encodeEmbedBlock', () => {
  it('编码键序:version → blockId → type → fallback → data 平铺', () => {
    const encoded = encodeEmbedBlock(
      { type: 'ibuddy.mail', data: { mode: 'snapshot', extra: 1 }, fallback: { title: '标题' } },
      'id-1',
    );
    expect(encoded).not.toBeNull();
    const keys = Object.keys(JSON.parse(encoded as string));
    expect(keys).toEqual(['version', 'blockId', 'type', 'fallback', 'mode', 'extra']);
    const payload = JSON.parse(encoded as string) as Record<string, unknown>;
    expect(payload.version).toBe(1);
    expect(payload.blockId).toBe('id-1');
    expect(payload.type).toBe('ibuddy.mail');
  });

  it('data 中的保留键被忽略(身份不可注入)', () => {
    const encoded = encodeEmbedBlock(
      { type: 'ibuddy.mail', data: { version: 99, blockId: 'hack', type: 'hack', mode: 'snapshot' } },
      'id-2',
    );
    const payload = JSON.parse(encoded as string) as Record<string, unknown>;
    expect(payload.version).toBe(1);
    expect(payload.blockId).toBe('id-2');
    expect(payload.type).toBe('ibuddy.mail');
    expect(payload.mode).toBe('snapshot');
  });

  it('超限载荷返回 null(不静默截断)', () => {
    const encoded = encodeEmbedBlock(
      { type: 'ibuddy.mail', data: { blob: 'x'.repeat(64 * 1024 + 10) } },
      'id-3',
    );
    expect(encoded).toBeNull();
  });

  it('非法 type / version 返回 null', () => {
    expect(encodeEmbedBlock({ type: '' }, 'id')).toBeNull();
    expect(encodeEmbedBlock({ type: 'x'.repeat(101) }, 'id')).toBeNull();
    expect(encodeEmbedBlock({ type: 't', version: 0 }, 'id')).toBeNull();
    expect(encodeEmbedBlock({ type: 't', version: 1.5 }, 'id')).toBeNull();
  });

  it('解码:未知字段收进 data 平铺保留,未知大版本照样通过', () => {
    const value = JSON.stringify({
      version: 9,
      blockId: 'b9',
      type: 'ibuddy.mail',
      mode: 'snapshot',
      source: { accountId: 'a', folder: 'INBOX', uid: 42, part: 3 },
      fallback: { title: '标题', text: '摘要' },
    });
    const payload = decodeEmbedPayload(value);
    expect(payload).not.toBeNull();
    expect(payload?.version).toBe(9);
    expect(payload?.data.mode).toBe('snapshot');
    expect((payload?.data.source as Record<string, unknown>).uid).toBe(42);
    expect(payload?.fallback?.title).toBe('标题');
  });

  it('解码拒绝:非对象/数组/缺 blockId/空 type/坏 version', () => {
    expect(decodeEmbedPayload('null')).toBeNull();
    expect(decodeEmbedPayload('[1,2]')).toBeNull();
    expect(decodeEmbedPayload('not json')).toBeNull();
    expect(decodeEmbedPayload(JSON.stringify({ version: 1, type: 't' }))).toBeNull();
    expect(decodeEmbedPayload(JSON.stringify({ version: 1, blockId: 'b' }))).toBeNull();
    expect(decodeEmbedPayload(JSON.stringify({ version: 0, blockId: 'b', type: 't' }))).toBeNull();
    expect(decodeEmbedPayload(JSON.stringify({ version: '1', blockId: 'b', type: 't' }))).toBeNull();
  });

  it('fallback 规范化:超限截断/空对象归 null', () => {
    expect(normalizeEmbedFallback({ title: 't'.repeat(300) })?.title?.length).toBe(200);
    expect(normalizeEmbedFallback({ text: 'x'.repeat(3000) })?.text?.length).toBe(2000);
    expect(normalizeEmbedFallback({})).toBeNull();
    expect(normalizeEmbedFallback('text')).toBeNull();
  });
});

describe('applyEmbedBlockUpdate(字段级合并,无损往返)', () => {
  const BASE = JSON.stringify({
    version: 1,
    blockId: 'b1',
    type: 'ibuddy.mail',
    mode: 'snapshot',
    source: { accountId: 'a', folder: 'INBOX', uid: 42 },
    fallback: { title: '旧标题', text: '旧摘要' },
  });

  it('既有键序保持,新键追加,未知键无损', () => {
    const next = applyEmbedBlockUpdate(BASE, { data: { source: { accountId: 'a', folder: 'INBOX', uid: 43 }, extra: true } });
    expect(next).not.toBeNull();
    const keys = Object.keys(JSON.parse(next as string));
    expect(keys).toEqual(['version', 'blockId', 'type', 'mode', 'source', 'fallback', 'extra']);
    const payload = JSON.parse(next as string) as Record<string, unknown>;
    expect((payload.source as Record<string, unknown>).uid).toBe(43);
    expect(payload.mode).toBe('snapshot');
  });

  it('fallback 整体替换;未带 fallback 的更新保留原值', () => {
    const replaced = applyEmbedBlockUpdate(BASE, { fallback: { title: '新标题' } });
    const payload = JSON.parse(replaced as string) as Record<string, unknown>;
    expect(payload.fallback).toEqual({ title: '新标题' });

    const kept = applyEmbedBlockUpdate(BASE, { data: { extra: 1 } });
    const keptPayload = JSON.parse(kept as string) as Record<string, unknown>;
    expect(keptPayload.fallback).toEqual({ title: '旧标题', text: '旧摘要' });
  });

  it('保留键不可经 patch 改写', () => {
    const next = applyEmbedBlockUpdate(BASE, { data: { version: 9, blockId: 'x', type: 'y' } });
    const payload = JSON.parse(next as string) as Record<string, unknown>;
    expect(payload.version).toBe(1);
    expect(payload.blockId).toBe('b1');
    expect(payload.type).toBe('ibuddy.mail');
  });

  it('基础围栏非法返回 null', () => {
    expect(applyEmbedBlockUpdate('not json', { data: { a: 1 } })).toBeNull();
  });

  it('合并后超限返回 null', () => {
    const base = JSON.stringify({ version: 1, blockId: 'b', type: 't', pad: 'x'.repeat(63 * 1024) });
    expect(applyEmbedBlockUpdate(base, { data: { blob: 'y'.repeat(10 * 1024) } })).toBeNull();
  });
});

/** headless 最小 schema(doc/paragraph/text/内容块)。 */
const makeSchema = () => new Schema({
  nodes: {
    doc: { content: 'block+' },
    paragraph: { group: 'block', content: 'inline*' },
    text: { group: 'inline' },
    [EMBED_BLOCK_NODE_NAME]: {
      group: 'block',
      atom: true,
      isolating: true,
      attrs: { value: { default: '' } },
    },
  },
});

const MAIL_SPEC = {
  type: 'ibuddy.mail',
  data: { mode: 'snapshot', source: { accountId: 'acc', folder: 'INBOX', uid: 7 } },
  fallback: { title: '邮件主题', text: '发件人 · 摘要' },
};

/** 建一个含一段文本的状态,光标置于文本末尾。 */
const makeStateWithText = (text: string) => {
  const schema = makeSchema();
  const doc = schema.node('doc', null, [
    schema.node('paragraph', null, text ? [schema.text(text)] : []),
  ]);
  return EditorState.create({ doc, plugins: [history()] });
};

describe('insertEmbedBlockTransaction(headless 命令)', () => {
  it('光标处插入:文档获得块,选区为 NodeSelection,position=cursor', () => {
    const state = makeStateWithText('前言');
    const outcome = insertEmbedBlockTransaction(state, MAIL_SPEC, { readOnly: false });
    expect(outcome).not.toBeNull();
    expect(outcome?.result.position).toBe('cursor');
    const tr = outcome?.tr as never as { doc: ProseNode };
    const found = findEmbedBlock(tr.doc, outcome?.result.blockId as string);
    expect(found).not.toBeNull();
    const decoded = decodeEmbedPayload(String(found?.node.attrs.value ?? ''));
    expect(decoded?.type).toBe('ibuddy.mail');
    expect(decoded?.data.mode).toBe('snapshot');
    expect(outcome?.tr.selection instanceof NodeSelection).toBe(true);
  });

  it('只读拒绝(无事务)', () => {
    const state = makeStateWithText('');
    expect(insertEmbedBlockTransaction(state, MAIL_SPEC, { readOnly: true })).toBeNull();
  });

  it('载荷超限拒绝', () => {
    const state = makeStateWithText('');
    expect(
      insertEmbedBlockTransaction(
        state,
        { type: 'ibuddy.mail', data: { blob: 'x'.repeat(64 * 1024 + 10) } },
        {},
      ),
    ).toBeNull();
  });
});

describe('update / remove(headless 命令)', () => {
  const insertTwo = () => {
    const schema = makeSchema();
    const valueA = encodeEmbedBlock({ ...MAIL_SPEC, blockId: 'A' }, 'A') as string;
    const valueB = encodeEmbedBlock(
      { type: 'ibuddy.mail-attachment-ref', data: { source: { accountId: 'acc', folder: 'INBOX', uid: 7, part: 1 } }, fallback: { title: '附件' } },
      'B',
    ) as string;
    const doc = schema.node('doc', null, [
      schema.node(EMBED_BLOCK_NODE_NAME, { value: valueA }),
      schema.node(EMBED_BLOCK_NODE_NAME, { value: valueB }),
      schema.node('paragraph', null, []),
    ]);
    return EditorState.create({ doc, plugins: [history()] });
  };

  it('按 blockId 精确更新:目标变更,邻块不动', () => {
    const state = insertTwo();
    const tr = updateEmbedBlockTransaction(state, 'A', { data: { source: { accountId: 'acc', folder: 'INBOX', uid: 8 } }, fallback: { title: '改' } });
    expect(tr).not.toBeNull();
    const next = state.apply(tr as never);
    const a = findEmbedBlock(next.doc, 'A');
    const b = findEmbedBlock(next.doc, 'B');
    const decodedA = decodeEmbedPayload(String(a?.node.attrs.value ?? ''));
    expect((decodedA?.data.source as Record<string, unknown>).uid).toBe(8);
    expect(decodedA?.fallback?.title).toBe('改');
    const decodedB = decodeEmbedPayload(String(b?.node.attrs.value ?? ''));
    expect(decodedB?.type).toBe('ibuddy.mail-attachment-ref');
    expect((decodedB?.data.source as Record<string, unknown>).uid).toBe(7);
  });

  it('更新不存在的块返回 null', () => {
    expect(updateEmbedBlockTransaction(insertTwo(), 'missing', { data: { a: 1 } })).toBeNull();
  });

  it('按 blockId 删除:目标消失,邻块保持,选区落在合法位置', () => {
    const state = insertTwo();
    const tr = removeEmbedBlockTransaction(state, 'A');
    expect(tr).not.toBeNull();
    const next = state.apply(tr as never);
    expect(findEmbedBlock(next.doc, 'A')).toBeNull();
    expect(findEmbedBlock(next.doc, 'B')).not.toBeNull();
    // 删除点近旁是邻块(原子节点)时 Selection.near 会选中它——合法可交互位置。
    expect(next.selection.from).toBeGreaterThanOrEqual(0);
  });

  it('删除后 undo 恢复块(常规事务入历史)', () => {
    const state = insertTwo();
    const tr = removeEmbedBlockTransaction(state, 'A') as never;
    const next = state.apply(tr);
    expect(findEmbedBlock(next.doc, 'A')).toBeNull();
    let undone = next;
    const ok = undo(next, (t) => {
      undone = next.apply(t);
    });
    expect(ok).toBe(true);
    expect(findEmbedBlock(undone.doc, 'A')).not.toBeNull();
  });

  it('两块互相独立:同名 type 不同 blockId 更新互不串扰', () => {
    const schema = makeSchema();
    const valueX = encodeEmbedBlock({ ...MAIL_SPEC, blockId: 'X' }, 'X') as string;
    const valueY = encodeEmbedBlock({ ...MAIL_SPEC, blockId: 'Y' }, 'Y') as string;
    const doc = schema.node('doc', null, [
      schema.node(EMBED_BLOCK_NODE_NAME, { value: valueX }),
      schema.node(EMBED_BLOCK_NODE_NAME, { value: valueY }),
    ]);
    const state = EditorState.create({ doc, plugins: [history()] });
    const tr = updateEmbedBlockTransaction(state, 'Y', { data: { tag: 'y-only' } });
    const next = state.apply(tr as never);
    const x = decodeEmbedPayload(String(findEmbedBlock(next.doc, 'X')?.node.attrs.value ?? ''));
    const y = decodeEmbedPayload(String(findEmbedBlock(next.doc, 'Y')?.node.attrs.value ?? ''));
    expect(x?.data.tag).toBeUndefined();
    expect(y?.data.tag).toBe('y-only');
  });
});

describe('reblockEmbedSlice(粘贴重块号)', () => {
  const embedNodeFor = (blockId: string, uid: number) => {
    const schema = makeSchema();
    const value = encodeEmbedBlock(
      { type: 'ibuddy.mail', data: { source: { accountId: 'acc', folder: 'INBOX', uid } } },
      blockId,
    ) as string;
    return schema.node(EMBED_BLOCK_NODE_NAME, { value });
  };

  /** 从切片顶层收集内容块的 (blockId, uid)。 */
  const collect = (slice: Slice): Array<{ id: string; uid: number }> => {
    const out: Array<{ id: string; uid: number }> = [];
    slice.content.forEach((child) => {
      if (child.type.name === EMBED_BLOCK_NODE_NAME) {
        const decoded = decodeEmbedPayload(String(child.attrs.value ?? ''));
        out.push({
          id: decoded?.blockId ?? '',
          uid: (decoded?.data.source as Record<string, unknown>).uid as number,
        });
      }
    });
    return out;
  };

  it('粘贴切片内的块获得新 blockId,源身份字段保留', () => {
    const schema = makeSchema();
    const node = embedNodeFor('src-1', 7);
    const para = schema.node('paragraph', null, [schema.text('tail')]);
    const slice = new Slice(Fragment.fromArray([node, para]), 0, 0);
    const collected = collect(reblockEmbedSlice(slice));
    expect(collected).toHaveLength(1);
    expect(collected[0]?.id).not.toBe('src-1');
    expect(collected[0]?.uid).toBe(7);
  });

  it('两次重块号得到不同 ID(重复粘贴不产生重复实例)', () => {
    const node = embedNodeFor('src-2', 9);
    const slice = new Slice(Fragment.fromArray([node]), 0, 0);
    const a = collect(reblockEmbedSlice(slice))[0]?.id;
    const b = collect(reblockEmbedSlice(slice))[0]?.id;
    expect(a).not.toBeNull();
    expect(b).not.toBeNull();
    expect(a).not.toBe(b);
    expect(a).not.toBe('src-2');
  });
});

describe('newEmbedBlockId / 注册表', () => {
  it('ID 唯一性(抽样)', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 1000; i += 1) seen.add(newEmbedBlockId());
    expect(seen.size).toBe(1000);
  });

  it('注册表:重复 type 首个生效,非法项忽略', () => {
    const registry = createEmbedExtensionRegistry([
      { type: 'ibuddy.mail', render: () => undefined },
      { type: 'ibuddy.mail', render: () => undefined },
      { type: '', render: () => undefined },
      { type: 'no-render', render: undefined as never },
    ]);
    expect(registry.get('ibuddy.mail')).toBeDefined();
    expect(registry.get('missing')).toBeUndefined();
    expect(registry.get('no-render')).toBeUndefined();
  });
});
