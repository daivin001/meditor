/**
 * preload.js — MEditor Linux 壳(Electron)的 Tauri API 兼容层
 *
 * 前端(client/src)是按 Tauri 写的:@tauri-apps/api 的全部调用都汇入
 * window.__TAURI_INTERNALS__(invoke/transformCallback/convertFileSrc/metadata/
 * plugins.path),事件反注册走 __TAURI_EVENT_PLUGIN_INTERNALS__。本 preload 把这个
 * 契约原样补齐(contextIsolation 下必须经 contextBridge 暴露,页面主世界才可见),
 * 前端 dist **零改动**同跑两壳(Tauri/Windows 与 Electron/麒麟):
 *
 *   invoke(cmd, args)
 *     ├─ plugin:event|listen / unlisten / emit / emit_to
 *     │                    事件注册表(主进程配 eventId↔渲染回调 id);壳侧拖放/尺寸
 *     │                    变化复用 emit_to 通道派发 tauri://drag-drop、tauri://resize
 *     ├─ plugin:window|minimize|toggle_maximize|is_maximized|close(关闭拦截链)
 *     ├─ plugin:dialog|open|save|message  原生文件对话框/问询框(对齐 plugin-dialog
 *     │                                    的 buttons 约定:message 返回所点按钮文案)
 *     ├─ plugin:path|resolve_directory    BaseDirectory 数字枚举 → 壳数据目录
 *     └─ 其余 = 应用命令(read_file/save_session/…),主进程逐一对齐 Rust 语义
 *
 *   事件主→渲染:ipc 'meditor:event'(name, payload, eventId, handlerId),按回调 id
 *   派发,once 语义就地消费。
 *
 * 另补三件 Tauri 运行时能力,前端对此无感知:
 *   - data-tauri-drag-region 拖拽区:CSS -webkit-app-region 等价实现(Chromium 规则与
 *     Tauri 不同——交互子树必须显式 no-drag,否则页签/菜单/窗口钮会被拖拽吞掉点击);
 *     双击拖拽区 = 最大化/还原。
 *   - 文件拖放:Tauri 的 onDragDropEvent 是原生事件,这里用 DOM drop 事件 +
 *     webUtils.getPathForFile 取真实路径,经 emit_to 合成 tauri://drag-drop(前端只
 *     消费 drop 分支的 paths;enter/over/leave 无消费者,不合成)。
 *   - convertFileSrc:资源协议等价物——file:// 页面引用 file:// 图片合法,直接拼
 *     本地绝对路径(encodeURI 处理空格/中文)。
 */
const { contextBridge, ipcRenderer, webUtils } = require('electron');

// ---- 回调注册表(transformCallback 契约:渲染层持有 id,主进程事件按 id 派发) ----

const callbacks = new Map();
let callbackSeq = 1;

ipcRenderer.on('meditor:event', (_event, name, payload, eventId, handlerId) => {
  const entry = callbacks.get(handlerId);
  if (!entry) return;
  if (entry.once) callbacks.delete(handlerId);
  try {
    entry.fn({ event: name, id: eventId, payload });
  } catch (error) {
    console.error('[tauri-shim] 事件回调异常', name, error);
  }
});

contextBridge.exposeInMainWorld('__TAURI_INTERNALS__', {
  metadata: {
    currentWindow: { label: 'main' },
    currentWebview: { label: 'main' }
  },
  plugins: {
    path: { sep: '/', delimiter: ':' }
  },
  transformCallback(fn, once = false) {
    const id = callbackSeq;
    callbackSeq += 1;
    callbacks.set(id, { fn, once: !!once });
    return id;
  },
  unregisterCallback(id) {
    callbacks.delete(id);
  },
  convertFileSrc(filePath, protocol = 'asset') {
    void protocol;
    return encodeURI(`file://${filePath}`);
  },
  invoke(cmd, args) {
    // 主进程 {ok,value}|{ok:false,error} 信封:error 以**原始字符串**抛出,
    // 前端 String(err) 与 Tauri(拒绝值就是错误串)逐字一致
    return ipcRenderer.invoke('meditor:invoke', String(cmd), args ?? {}).then((res) => {
      if (res && res.ok) return res.value;
      throw (res && res.error !== undefined ? res.error : new Error('壳命令执行失败'));
    });
  }
});

// event.js 的 _unlisten 会调用这里;后端注册表由 plugin:event|unlisten 负责
contextBridge.exposeInMainWorld('__TAURI_EVENT_PLUGIN_INTERNALS__', {
  unregisterListener() { /* 渲染层回调按 once 语义消费;后端注册表走 plugin:event|unlisten */ }
});

// ---- data-tauri-drag-region:拖拽区(等同 Tauri:属性元素自身可拖,子树一律可点) ----

const dragStyle = document.createElement('style');
dragStyle.textContent =
  '[data-tauri-drag-region]{-webkit-app-region:drag}' +
  '[data-tauri-drag-region] *{-webkit-app-region:no-drag}';
const mountDragStyle = () => {
  if (!document.getElementById('meditor-drag-region-style') && document.head) {
    dragStyle.id = 'meditor-drag-region-style';
    document.head.appendChild(dragStyle);
  }
};
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', mountDragStyle, { once: true });
} else {
  mountDragStyle();
}

// 双击拖拽区 = 最大化/还原(Tauri 运行时内置行为,Chromium 不自带)
document.addEventListener('dblclick', (event) => {
  const target = event.target;
  if (target instanceof Element && target.hasAttribute('data-tauri-drag-region')) {
    void ipcRenderer.invoke('meditor:invoke', 'plugin:window|toggle_maximize', { label: 'main' });
  }
});

// ---- 文件拖放:DOM drop → tauri://drag-drop({paths, position}) ----
// 前端 onDragDropEvent 只消费 drop 分支的 paths;dragover/dragenter 必须 preventDefault
// 才能触发 drop,并阻止 Electron 对拖入文件的默认导航。

function droppedPaths(event) {
  const files = Array.from((event.dataTransfer && event.dataTransfer.files) || []);
  const paths = [];
  for (const file of files) {
    try {
      const p = webUtils.getPathForFile(file);
      if (p) paths.push(p);
    } catch {
      /* 拿不到真实路径的拖入项(如页内元素)跳过 */
    }
  }
  return paths;
}

window.addEventListener('dragover', (event) => {
  event.preventDefault();
});
window.addEventListener('dragenter', (event) => {
  event.preventDefault();
});
window.addEventListener('drop', (event) => {
  event.preventDefault();
  const paths = droppedPaths(event);
  if (paths.length === 0) return;
  // 拖入路径先登记壳侧文件许可域(合成 drop 事件前发送,IPC 保序保证
  // 渲染层随后 read_file 时域已生效)
  ipcRenderer.send('meditor:register-paths', paths);
  const dpr = window.devicePixelRatio || 1;
  ipcRenderer.invoke('meditor:invoke', 'plugin:event|emit_to', {
    target: { kind: 'AnyLabel', label: 'main' },
    event: 'tauri://drag-drop',
    payload: {
      paths,
      position: { x: Math.round(event.clientX * dpr), y: Math.round(event.clientY * dpr) }
    }
  }).catch(() => {});
});
