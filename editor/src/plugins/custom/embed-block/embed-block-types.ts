/**
 * plugins/custom/embed-block/embed-block-types.ts — 通用外部结构化内容块(公开类型)
 *
 * 宿主(meditor 使用方)经 createMeditor({ extensions: [...] }) 注册外部内容块扩展,
 * 并经实例 API insertBlock / updateBlock / removeBlock 以受控方式操作块;
 * 块的持久化表示是版本化 Markdown 围栏(```yunbiji-embed,围栏体为单个 JSON 对象):
 *
 * ```yunbiji-embed
 * {"version":1,"blockId":"<uuid>","type":"<provider.object>","fallback":{...},...宿主数据}
 * ```
 *
 * 协议级保留键:version / blockId / type / fallback(meditor 负责维护);
 * 其余键为宿主域数据(insertBlock 的 data 与 fallback 平铺合并,保持平铺可读)。
 * 未注册 type / 未知 version 在编辑器内按通用安全降级卡渲染(fallback 快照),
 * 原始围栏无损保留,编辑相邻文字不会移除未知块。
 */

/**
 * 内容块协议版本(meditor 维护的协议级字段;宿主数据语义由宿主自治)。
 */
export const MEDITOR_EMBED_PROTOCOL_VERSION = 1;

/**
 * 脱离宿主时的可读快照(协议级字段)。
 * 通用降级渲染(未注册 type / 未传 extensions 的宿主)读取 title/text 展示;
 * 长度上限由解析层强制(title ≤ 200,text ≤ 2000,超限截断)。
 */
export interface MeditorExternalBlockFallback {
  /** 快照标题(如邮件主题)。 */
  title?: string;
  /** 快照正文摘要(纯文本)。 */
  text?: string;
}

/**
 * insertBlock 入参:待插入的外部内容块描述。
 * data 与 fallback 平铺为围栏 JSON 顶层键(version/blockId/type 为保留键,冲突忽略)。
 */
export interface MeditorExternalBlockInsertSpec {
  /** 扩展类型标识(如 'ibuddy.mail');须与注册的 extension.type 匹配才有定制渲染。 */
  type: string;
  /** 协议版本(缺省 MEDITOR_EMBED_PROTOCOL_VERSION)。 */
  version?: number;
  /** 块实例 ID(缺省由编辑器生成 UUID;重复 ID 的查找语义为首个匹配)。 */
  blockId?: string;
  /** 宿主域数据(平铺合并)。 */
  data?: Record<string, unknown>;
  /** 脱离宿主时的可读快照。 */
  fallback?: MeditorExternalBlockFallback;
}

/**
 * updateBlock 入参:按 blockId 对既有块做字段级合并。
 * fallback 整体替换;data 键平铺合并;version/blockId/type 保留键不可改写。
 */
export interface MeditorExternalBlockUpdateSpec {
  /** 宿主域数据(平铺合并到既有 JSON)。 */
  data?: Record<string, unknown>;
  /** 可读快照(整体替换)。 */
  fallback?: MeditorExternalBlockFallback;
}

/**
 * insertBlock 返回值。
 */
export interface MeditorExternalBlockInsertResult {
  /** 实际写入的块实例 ID。 */
  blockId: string;
  /** 实际插入位置:cursor=光标/选区处;end=文末兜底(无可用选区时)。 */
  position: 'cursor' | 'end';
}

/**
 * 扩展渲染上下文(每次渲染传入;data 为围栏 JSON 去除保留键后的宿主域平铺)。
 */
export interface MeditorExternalBlockRenderContext {
  /** 渲染宿主容器(扩展向其中追加/清空 DOM)。 */
  element: HTMLElement;
  /** 块实例 ID。 */
  blockId: string;
  /** 扩展类型。 */
  type: string;
  /** 协议版本。 */
  version: number;
  /** 宿主域数据(不含 version/blockId/type/fallback)。 */
  data: Record<string, unknown>;
  /** 可读快照(缺失为 null)。 */
  fallback: MeditorExternalBlockFallback | null;
  /** 编辑器是否只读(扩展据此禁用自己的修改入口)。 */
  readOnly: boolean;
}

/**
 * 扩展渲染返回句柄(可选 destroy;块销毁或数据变更重渲染时回调)。
 */
export interface MeditorExternalBlockView {
  destroy?(): void;
}

/**
 * 宿主注册的外部内容块扩展。
 * render 直接向 context.element 渲染(同步 DOM);未注册 type 的块由 meditor
 * 内置通用降级卡渲染(fallback 快照),两态互不干扰。
 */
export interface MeditorExternalBlockExtension {
  /** 扩展类型标识(与围栏 JSON 的 type 匹配)。 */
  type: string;
  /** 渲染块(可返回带 destroy 的句柄;不返回句柄写 `return undefined` 或直接结束)。 */
  render(context: MeditorExternalBlockRenderContext): MeditorExternalBlockView | undefined;
}

/**
 * 扩展注册表(实例级;按 type 查找,重复 type 首个生效)。
 */
export interface MeditorExternalBlockRegistry {
  /** 按类型取扩展;未注册返回 undefined。 */
  get(type: string): MeditorExternalBlockExtension | undefined;
}
