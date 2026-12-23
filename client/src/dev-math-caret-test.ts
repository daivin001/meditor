/**
 * dev-math-caret-test.ts — 公式块源码输入框光标可见性修复验证页(仅 dev 使用)
 *
 * 背景:点击公式块进入编辑态时,ProseMirror 对 atom 节点建 NodeSelection
 * (visible=false),给根节点挂 .ProseMirror-hideselection;editor.css 的
 * `.ProseMirror-hideselection { caret-color: transparent }` 被 textarea 继承,
 * 源码输入框能输入但光标不可见。修复:math-block.css 为 textarea 显式恢复
 * caret-color 与 ::selection 背景。
 * 浏览器访问 /dev-math-caret-test.html 后在控制台跑 `await window.__runMathCaretChecks()`。
 * 不参与生产构建。
 */
import '@meditor/editor/style.css';
import { createMeditor, type MeditorApi } from '@meditor/editor';

const MATH_SAMPLE = [
  '公式块上方的段落，先在这里点一下让编辑器获得焦点。',
  '',
  '$$',
  '\\int_{-\\infty}^{\\infty} e^{-x^2} \\, dx = \\sqrt{\\pi}',
  '$$',
  '',
  '公式块下方的段落。',
  ''
].join('\n');

const app = document.getElementById('app') as HTMLDivElement;

const root = document.createElement('div');
app.appendChild(root);
const api: MeditorApi = createMeditor({
  root,
  defaultValue: MATH_SAMPLE,
  locale: 'zh-CN',
  theme: 'light',
  toolbar: { mode: 'full', align: 'center' },
  placeholder: 'dev 测试'
});

interface MathCaretCheckResult {
  name: string;
  passed: boolean;
  detail?: string;
}

/** 等待(轮询)断言条件成立。 */
const waitFor = async (condition: () => boolean, timeoutMs = 5000, intervalMs = 100): Promise<boolean> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (condition()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return condition();
};

async function runMathCaretChecks(): Promise<MathCaretCheckResult[]> {
  const results: MathCaretCheckResult[] = [];
  const wrapper = root.querySelector<HTMLElement>('.zt-md');
  const mathBlock = wrapper?.querySelector<HTMLElement>('.zt-md-math-block');
  const textarea = wrapper?.querySelector<HTMLTextAreaElement>('.zt-md-math-block-textarea');
  if (!wrapper || !mathBlock || !textarea) {
    return [{ name: 'math block mounted', passed: false, detail: '公式块未挂载' }];
  }
  results.push({ name: 'math block mounted', passed: true });

  // 1. 点击公式块(预览区)进入编辑态,textarea 获得焦点。
  const preview = mathBlock.querySelector<HTMLElement>('.zt-md-math-block-preview');
  (preview ?? mathBlock).click();
  const editing = await waitFor(
    () => mathBlock.classList.contains('zt-md-math-block-editing') && document.activeElement === textarea
  );
  results.push({ name: 'click enters editing + textarea focused', passed: editing });

  // 2. 复现条件成立:NodeSelection 使根节点挂上 ProseMirror-hideselection。
  const prosemirrorRoot = wrapper.querySelector<HTMLElement>('.ProseMirror');
  const hideselection = await waitFor(() => prosemirrorRoot?.classList.contains('ProseMirror-hideselection') ?? false);
  results.push({
    name: 'ProseMirror-hideselection present (repro condition)',
    passed: hideselection,
    detail: hideselection ? undefined : 'NodeSelection 未触发 hideselection,复现条件不成立'
  });

  // 3. 核心修复断言:textarea 计算样式的 caret-color 不再是 transparent。
  const caretColor = getComputedStyle(textarea).caretColor;
  results.push({
    name: 'textarea caret visible',
    passed: caretColor !== 'transparent' && caretColor !== 'rgba(0, 0, 0, 0)',
    detail: `caretColor=${caretColor}`
  });

  // 4. 选区高亮同步恢复:hideselection 的 *::selection 不再吞掉 textarea 选区。
  textarea.focus();
  textarea.setSelectionRange(0, Math.min(4, textarea.value.length));
  const selectionBg = getComputedStyle(textarea, '::selection').backgroundColor;
  results.push({
    name: 'textarea selection highlight visible',
    passed: selectionBg !== 'transparent' && selectionBg !== 'rgba(0, 0, 0, 0)',
    detail: `::selection bg=${selectionBg}`
  });

  // 5. 编辑链路不受影响:输入仍实时更新节点与预览。
  textarea.value = 'E = mc^2';
  textarea.dispatchEvent(new Event('input'));
  const rendered = await waitFor(() => (api.getMarkdown().includes('E = mc^2')));
  results.push({ name: 'input still updates node', passed: rendered });

  return results;
}

declare global {
  interface Window {
    __runMathCaretChecks: typeof runMathCaretChecks;
    __mathCaretApi: MeditorApi;
  }
}
window.__runMathCaretChecks = runMathCaretChecks;
window.__mathCaretApi = api;
