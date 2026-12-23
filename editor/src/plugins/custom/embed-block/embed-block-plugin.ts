/**
 * plugins/custom/embed-block/embed-block-plugin.ts — 通用外部结构化内容块插件
 *
 * markdown 表示:```yunbiji-embed 围栏代码块,围栏内容为单个 JSON 对象
 * {version, blockId, type, fallback?, ...宿主数据}(协议见 embed-block-types.ts)。
 * - 解析:remark transformer 在 mdast 层把 lang=yunbiji-embed 且**JSON 可解析**
 *   的 code 节点就地改写为同名自定义类型(不与 code_block 争抢 mdast 类型);
 *   JSON 非法的围栏不劫持,保留为普通代码块(可读可编辑,lang 原样保留),
 *   就地修好后由 embedFenceRecovery 自动转回;
 * - 未注册 type / 未知 version:节点照常建立,展示层(NodeView)按通用降级卡
 *   渲染 fallback 快照,原始围栏无损保留——编辑相邻文字不会移除未知块;
 * - 序列化:toMarkdown 还原为 lang=yunbiji-embed 的 code mdast 节点,由
 *   remark-stringify 原生打印围栏(其他渲染器优雅降级为普通代码块,JSON 可读);
 * - 粘贴重块号:粘贴/拖放切片中的内容块一律重新生成 blockId(源身份保留),
 *   避免复制卡片产生重复实例 ID。
 * 插件聚合注册进 preset(preset-common.ts),NodeView 经 createEditor 按实例
 * 注册(registry 由宿主经 createMeditor({ extensions }) 传入)。
 */
import type { MilkdownPlugin } from '@milkdown/ctx';
import type { NodeSchema } from '@milkdown/transformer';
import { $nodeSchema, $prose, $remark } from '@milkdown/utils';
import { Plugin, PluginKey } from '@milkdown/prose/state';
import { reblockEmbedSlice } from './embed-block-commands';
import {
  EMBED_BLOCK_NODE_NAME,
  decodeEmbedPayload,
  isEmbedFenceLang,
} from './embed-block-payload';

/** mdast 节点最小结构(transformer 只消费 type/children/lang/value)。 */
interface MdastNodeLike {
  type: string;
  children?: MdastNodeLike[];
  lang?: string | null | undefined;
  value?: string | null | undefined;
  [key: string]: unknown;
}

/**
 * mdast 遍历:把 lang=yunbiji-embed 且 JSON 可解析的 code 节点就地改写为
 * yunbiji-embed 节点(引用替换,不影响兄弟节点;遍历覆盖嵌套容器)。
 * JSON 非法(手工写坏/粘贴损坏)的围栏不劫持,保留为普通代码块。
 */
export const transformEmbedCode = (node: MdastNodeLike): void => {
  const children = node.children;
  if (!Array.isArray(children)) {
    return;
  }
  for (let index = 0; index < children.length; index += 1) {
    const child = children[index];
    if (!child) {
      continue;
    }
    if (child.type === 'code' && typeof child.lang === 'string' && isEmbedFenceLang(child.lang)) {
      const value = typeof child.value === 'string' ? child.value : '';
      if (decodeEmbedPayload(value)) {
        children[index] = {
          type: EMBED_BLOCK_NODE_NAME,
          value
        };
        continue;
      }
    }
    transformEmbedCode(child);
  }
};

/**
 * remark 插件包装器(mdast 层 transformer 扩展,非 micromark 语法扩展)。
 */
export const remarkEmbedBlockPlugin = $remark<'remarkEmbedBlock', undefined>('remarkEmbedBlock', () => {
  // unified 插件:返回 mdast transformer。
  const plugin = () => (tree: MdastNodeLike) => {
    transformEmbedCode(tree);
  };
  return plugin as never;
});

/**
 * 外部内容块 schema spec(单节点;payload 全量存 value attr,展示层解码)。
 */
export const buildEmbedBlockSpec = (): NodeSchema => {
  return {
    group: 'block',
    atom: true,
    isolating: true,
    // 不设 draggable——与 mtable/jsondata-view 同理,避免块内交互误触发浏览器拖拽。
    attrs: {
      value: {
        default: ''
      }
    },
    parseDOM: [
      {
        tag: `div[data-type="${EMBED_BLOCK_NODE_NAME}"]`,
        getAttrs: (dom) => {
          // 容器节点;围栏体非法(粘贴损坏数据等)时不匹配本规则,
          // 内容按普通文本降级,与 mdast 层解析语义一致。
          const element = dom as HTMLElement;
          const value = element.dataset?.value ?? '';
          if (!decodeEmbedPayload(value)) {
            return false;
          }
          return { value };
        }
      }
    ],
    toDOM: (node) => {
      // 当前围栏 JSON 文本。
      const json = String(node.attrs.value ?? '');
      // 容器(无 NodeView 场景的降级渲染,如剪贴板 HTML 序列化)。
      const dom = document.createElement('div');
      dom.dataset.type = EMBED_BLOCK_NODE_NAME;
      dom.dataset.value = json;
      dom.className = 'zt-md-embed-block';
      const decoded = decodeEmbedPayload(json);
      if (decoded) {
        const fallback = decoded.fallback;
        const card = document.createElement('div');
        card.className = 'zt-md-embed-fallback';
        const label = document.createElement('div');
        label.className = 'zt-md-embed-fallback-type';
        label.textContent = decoded.type;
        card.appendChild(label);
        if (fallback?.title) {
          const title = document.createElement('div');
          title.className = 'zt-md-embed-fallback-title';
          title.textContent = fallback.title;
          card.appendChild(title);
        }
        if (fallback?.text) {
          const text = document.createElement('div');
          text.className = 'zt-md-embed-fallback-text';
          text.textContent = fallback.text;
          card.appendChild(text);
        }
        dom.appendChild(card);
      } else {
        const pre = document.createElement('pre');
        pre.textContent = json;
        dom.appendChild(pre);
      }
      return dom;
    },
    parseMarkdown: {
      match: ({ type }) => {
        return type === EMBED_BLOCK_NODE_NAME;
      },
      runner: (state, node, type) => {
        // 围栏内的 JSON 文本。
        const json = String(node.value ?? '');
        state.addNode(type, { value: json });
      }
    },
    toMarkdown: {
      match: (node) => {
        return node.type.name === EMBED_BLOCK_NODE_NAME;
      },
      runner: (state, node) => {
        // 还原为 lang=yunbiji-embed 的围栏代码块(mdast code 节点,remark-stringify
        // 原生打印;value 全量保真,未知字段无损往返)。
        const json = String(node.attrs.value ?? '');
        state.addNode('code', undefined, json, { lang: EMBED_BLOCK_NODE_NAME });
      }
    }
  };
};

/**
 * 外部内容块 schema($nodeSchema 单例,多实例共用同一节点类型)。
 */
export const embedBlockSchema = $nodeSchema(EMBED_BLOCK_NODE_NAME, () => buildEmbedBlockSpec());

/**
 * 会话内围栏自愈插件:code_block(lang=yunbiji-embed)的内容被就地编辑成
 * 合法载荷后,自动转换为内容块节点。转换不入 PM 历史(addToHistory=false):
 * 撤销回到的是编辑前的代码块内容,不会出现「转换↔代码块」来回拉锯。
 */
const EMBED_FENCE_RECOVERY_KEY = new PluginKey('zt-md-embed-fence-recovery');

const createEmbedFenceRecoveryPlugin = (): Plugin => {
  return new Plugin({
    key: EMBED_FENCE_RECOVERY_KEY,
    appendTransaction: (transactions, _oldState, newState) => {
      // 自身触发的转换事务不重入;无文档变更不处理。
      if (transactions.some((tr) => tr.getMeta(EMBED_FENCE_RECOVERY_KEY))) {
        return null;
      }
      if (!transactions.some((tr) => tr.docChanged)) {
        return null;
      }
      const schema = newState.schema;
      // 先收集后替换(descending pos),避免转换过程中的位置漂移。
      const candidates: Array<{ pos: number; size: number; value: string }> = [];
      newState.doc.descendants((node, pos) => {
        if (node.type.name !== 'code_block') {
          return;
        }
        if (!isEmbedFenceLang(String(node.attrs.language ?? ''))) {
          return;
        }
        const value = node.textContent;
        if (!decodeEmbedPayload(value)) {
          return;
        }
        if (!schema.nodes[EMBED_BLOCK_NODE_NAME]) {
          return;
        }
        candidates.push({ pos, size: node.nodeSize, value });
      });
      if (candidates.length === 0) {
        return null;
      }
      const tr = newState.tr;
      const targetType = schema.nodes[EMBED_BLOCK_NODE_NAME];
      if (!targetType) {
        return null;
      }
      for (let index = candidates.length - 1; index >= 0; index -= 1) {
        const candidate = candidates[index];
        if (!candidate) {
          continue;
        }
        tr.replaceWith(candidate.pos, candidate.pos + candidate.size, targetType.create({ value: candidate.value }));
      }
      tr.setMeta(EMBED_FENCE_RECOVERY_KEY, true);
      tr.setMeta('addToHistory', false);
      return tr;
    }
  });
};

/**
 * 围栏自愈插件($prose 返回单个 MilkdownPlugin)。
 */
export const embedFenceRecovery = $prose(createEmbedFenceRecoveryPlugin);

/**
 * 粘贴重块号插件:粘贴/拖放切片内的内容块重新生成 blockId(复制卡片 =
 * 新实例 ID,源身份字段保留;切片来自外部文本时同样成立)。
 */
const EMBED_PASTE_REBLOCK_KEY = new PluginKey('zt-md-embed-paste-reblock');

const createEmbedPasteReblockPlugin = (): Plugin => {
  return new Plugin({
    key: EMBED_PASTE_REBLOCK_KEY,
    props: {
      transformPasted: (slice) => reblockEmbedSlice(slice)
    }
  });
};

/**
 * 粘贴重块号插件($prose 单插件)。
 */
export const embedPasteReblock = $prose(createEmbedPasteReblockPlugin);

/**
 * 外部内容块插件聚合(mdast 转换 + schema + 围栏自愈 + 粘贴重块号;
 * $Remark/$NodeSchema 是 [ctx, plugin] 元组逐元素展开,$prose 是单个插件)。
 */
export const embedBlock: MilkdownPlugin[] = [
  ...remarkEmbedBlockPlugin,
  ...embedBlockSchema,
  embedFenceRecovery,
  embedPasteReblock
];
