/**
 * plugins/custom/embed-block/embed-block-node-view.ts — 通用外部内容块 NodeView
 *
 * 按 payload.type 分发到宿主注册的扩展渲染(createMeditor({ extensions })),
 * 未注册 type / 未知 version / 解析失败时渲染内置通用降级卡(fallback 快照或
 * 原始 JSON 保留),原始围栏无损。块内交互控件事件就地消费(不进 PM 管线),
 * 其余事件(点选块/方向键)交还 ProseMirror;数据变更(value attr 变化)
 * 整体重渲染(扩展视图轻量,渲染成本低)。
 */
import type { Node as ProseNode } from '@milkdown/prose/model';
import type { EditorView, NodeView, NodeViewConstructor } from '@milkdown/prose/view';
import { moveSelectionFromSpecialBlock } from '../cursor';
import {
  EMBED_BLOCK_NODE_NAME,
  decodeEmbedPayload,
} from './embed-block-payload';
import type { MeditorExternalBlockRegistry } from './embed-block-types';
import './embed-block.css';

/**
 * 判断当前编辑器是否可编辑。
 */
const isEditorViewEditable = (view: EditorView): boolean => {
  if (typeof view.props.editable === 'function') {
    return view.props.editable(view.state);
  }

  return view.editable;
};

/**
 * 解析 NodeView 的节点位置。
 */
const resolveNodePosition = (getPos: boolean | (() => number)): number | null => {
  if (typeof getPos !== 'function') {
    return null;
  }

  return getPos();
};

/**
 * 块内交互控件选择器(命中即就地消费事件,不进 ProseMirror 管线)。
 */
const INTERACTIVE_SELECTOR = "button, a, input, textarea, select, [contenteditable], [data-embed-interactive='true']";

/**
 * 通用降级卡:未注册 type / 未知 version 的安全展示(fallback 快照,纯文本)。
 */
const renderGenericFallbackCard = (
  host: HTMLElement,
  payload: NonNullable<ReturnType<typeof decodeEmbedPayload>>,
  readOnly: boolean,
): void => {
  const card = document.createElement('div');
  card.className = 'zt-md-embed-fallback';

  const head = document.createElement('div');
  head.className = 'zt-md-embed-fallback-head';
  const typeLabel = document.createElement('span');
  typeLabel.className = 'zt-md-embed-fallback-type';
  typeLabel.textContent = payload.type;
  head.appendChild(typeLabel);
  if (payload.version !== 1) {
    const versionLabel = document.createElement('span');
    versionLabel.className = 'zt-md-embed-fallback-version';
    versionLabel.textContent = `v${payload.version}`;
    head.appendChild(versionLabel);
  }
  card.appendChild(head);

  const fallback = payload.fallback;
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

  const notice = document.createElement('div');
  notice.className = 'zt-md-embed-fallback-notice';
  notice.textContent = payload.version !== 1
    ? '此内容块使用了更新版本的协议,当前版本以快照展示(内容无损保留)。'
    : readOnly
      ? '此内容块类型未提供定制展示,以只读快照呈现(内容无损保留)。'
      : '此内容块类型在当前环境未注册,以只读快照呈现(内容无损保留)。';
  card.appendChild(notice);

  host.appendChild(card);
};

/**
 * 数据损坏卡:围栏体不是合法载荷时保留原文展示(可读可复制,便于就地修复)。
 */
const renderBrokenCard = (host: HTMLElement, value: string): void => {
  const card = document.createElement('div');
  card.className = 'zt-md-embed-fallback zt-md-embed-broken';
  const label = document.createElement('div');
  label.className = 'zt-md-embed-fallback-type';
  label.textContent = '内容块数据损坏';
  card.appendChild(label);
  const pre = document.createElement('pre');
  pre.className = 'zt-md-embed-broken-raw';
  pre.textContent = value;
  card.appendChild(pre);
  host.appendChild(card);
};

/**
 * 通用外部内容块 NodeView。
 */
class EmbedBlockNodeView implements NodeView {
  // 当前节点快照。
  node: ProseNode;
  // 节点根容器。
  dom: HTMLDivElement;
  // 渲染宿主。
  private readonly host: HTMLDivElement;
  // 编辑器视图。
  private readonly view: EditorView;
  // 节点位置获取器。
  private readonly getPos: boolean | (() => number);
  // 扩展注册表(实例级)。
  private readonly registry: MeditorExternalBlockRegistry;
  // 当前扩展渲染句柄。
  private currentView: { destroy?(): void } | null = null;
  // 当前渲染的围栏 JSON(变更检测键)。
  private currentValue = '';

  /**
   * 初始化视图。
   */
  constructor(
    node: ProseNode,
    view: EditorView,
    getPos: boolean | (() => number),
    registry: MeditorExternalBlockRegistry,
  ) {
    this.node = node;
    this.view = view;
    this.getPos = getPos;
    this.registry = registry;

    this.dom = document.createElement('div');
    this.dom.dataset.type = EMBED_BLOCK_NODE_NAME;
    this.dom.dataset.editable = isEditorViewEditable(view) ? 'true' : 'false';

    this.host = document.createElement('div');
    this.host.className = 'zt-md-embed-host';
    this.dom.appendChild(this.host);

    this.renderNode(node);
  }

  /**
   * 按当前节点载荷渲染(扩展分发或通用降级;整卡重建)。
   */
  private renderNode(node: ProseNode): void {
    this.destroyCurrentView();
    this.host.textContent = '';
    const value = String(node.attrs.value ?? '');
    this.currentValue = value;
    const decoded = decodeEmbedPayload(value);
    if (!decoded) {
      renderBrokenCard(this.host, value);
      return;
    }
    const extension = this.registry.get(decoded.type);
    if (!extension) {
      renderGenericFallbackCard(this.host, decoded, !isEditorViewEditable(this.view));
      return;
    }
    try {
      const returned = extension.render({
        element: this.host,
        blockId: decoded.blockId,
        type: decoded.type,
        version: decoded.version,
        data: decoded.data,
        fallback: decoded.fallback,
        readOnly: !isEditorViewEditable(this.view),
      });
      this.currentView = returned && typeof returned === 'object' ? returned : null;
    } catch (error) {
      // 扩展渲染异常按降级卡兜底(不丢块、不崩编辑器)。
      console.error('[meditor] embed-block extension render failed', error);
      renderGenericFallbackCard(this.host, decoded, !isEditorViewEditable(this.view));
    }
  }

  /** 回收当前扩展句柄。 */
  private destroyCurrentView(): void {
    if (this.currentView && typeof this.currentView.destroy === 'function') {
      try {
        this.currentView.destroy();
      } catch (error) {
        console.error('[meditor] embed-block extension destroy failed', error);
      }
    }
    this.currentView = null;
  }

  /**
   * 处理节点更新:value 变化即整体重渲染(载荷结构/类型都可能变化)。
   */
  update(node: ProseNode): boolean {
    if (node.type.name !== EMBED_BLOCK_NODE_NAME) {
      return false;
    }

    this.node = node;
    this.dom.dataset.editable = isEditorViewEditable(this.view) ? 'true' : 'false';

    const value = String(node.attrs.value ?? '');
    if (value !== this.currentValue) {
      this.renderNode(node);
    }
    return true;
  }

  /**
   * 交互控件内的事件就地消费(按钮/输入/链接不进 PM 管线);
   * 焦点在块内首/末可聚焦控件时 ArrowUp/ArrowDown 移出块外(边界逃生);
   * 其余事件交还 ProseMirror(点选块→NodeSelection/复制/方向键等照常工作)。
   */
  stopEvent(event: Event): boolean {
    // 事件目标节点。
    const target = event.target;
    if (!(target instanceof Node)) {
      return false;
    }
    if (!this.dom.contains(target)) {
      return false;
    }

    const targetElement = target instanceof Element ? target : (target.parentElement ?? null);
    const isInteractive = !!targetElement?.closest(INTERACTIVE_SELECTOR);

    if (event.type === 'keydown' && isEditorViewEditable(this.view)) {
      const keyEvent = event as KeyboardEvent;
      // 方向键边界逃生:焦点在块内首/末可聚焦控件时按 ArrowUp/ArrowDown 移出块外。
      if (
        (keyEvent.key === 'ArrowDown' || keyEvent.key === 'ArrowUp') &&
        !keyEvent.metaKey &&
        !keyEvent.ctrlKey &&
        !keyEvent.altKey
      ) {
        const nodePosition = resolveNodePosition(this.getPos);
        if (
          nodePosition !== null &&
          this.isFocusAtBlockBoundary(keyEvent.key)
        ) {
          if (moveSelectionFromSpecialBlock(this.view, nodePosition, this.node, keyEvent.key)) {
            keyEvent.preventDefault();
            keyEvent.stopPropagation();
            return true;
          }
        }
      }
    }

    return isInteractive;
  }

  /**
   * 判断块内焦点是否处于指定方向的内容边界:
   * 上 = 焦点在首个可聚焦控件;下 = 焦点在末个可聚焦控件。
   */
  private isFocusAtBlockBoundary(key: 'ArrowUp' | 'ArrowDown'): boolean {
    const activeElement = this.dom.ownerDocument.activeElement;
    if (!(activeElement instanceof HTMLElement) || !this.dom.contains(activeElement)) {
      return false;
    }

    const focusables = this.dom.querySelectorAll<HTMLElement>(
      "button, input, select, textarea, [tabindex]:not([tabindex='-1'])"
    );
    const index = Array.prototype.indexOf.call(focusables, activeElement);
    if (index < 0) {
      return false;
    }
    if (key === 'ArrowUp' ? index !== 0 : index !== focusables.length - 1) {
      return false;
    }
    return true;
  }

  /**
   * 忽略 NodeView 内部的 DOM 变更观察(DOM 视图自身管理)。
   */
  ignoreMutation(): boolean {
    return true;
  }

  /**
   * 销毁扩展句柄。
   */
  destroy(): void {
    this.destroyCurrentView();
  }
}

/**
 * 创建外部内容块的 NodeView 构造器(注册表由 createEditor 按实例注入)。
 */
export const createEmbedBlockNodeView = (
  registry: MeditorExternalBlockRegistry,
): NodeViewConstructor => {
  return (node, view, getPos) => {
    // 将 NodeViewConstructor 的可选 getPos 统一收敛到当前实现可接受的类型范围。
    const resolvedGetPos =
      typeof getPos === 'function'
        ? () => {
            const nextPosition = getPos();
            return typeof nextPosition === 'number' ? nextPosition : 0;
          }
        : false;
    return new EmbedBlockNodeView(node, view, resolvedGetPos, registry);
  };
};
