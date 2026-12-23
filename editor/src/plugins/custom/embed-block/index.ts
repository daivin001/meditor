/**
 * plugins/custom/embed-block — 通用外部结构化内容块
 *
 * 版本化 Markdown 围栏(yunbiji-embed)承载宿主外部内容(邮件卡/附件卡等):
 * 插件(schema/remark/自愈/粘贴重块号)注册进 preset,展示经 NodeView 分发到
 * 宿主经 createMeditor({ extensions }) 注册的扩展,实例 API
 * insertBlock / updateBlock / removeBlock / flush 提供受控操作面。
 */
export * from './embed-block-types';
export * from './embed-block-payload';
export * from './embed-block-commands';
export * from './embed-block-plugin';
export * from './embed-block-registry';
export { createEmbedBlockNodeView } from './embed-block-node-view';
