/**
 * dev-jsondata-fence-test.ts — jsondata-view 围栏 lang 解析修复验证页(仅 dev 使用)
 *
 * 背景:修复前 parseJsondataViewFenceLang 把裸 lang(text/table/list 等)也当作
 * jsondata-view:<kind>,导致普通 ```text 围栏(如 PagePen 计划文档里的 ASCII 示意图)
 * 被劫持成 JSON 数据视图块,解析失败后降级为「数据格式无效,已降级为只读展示」。
 * 修复后仅 jsondata-view:<kind> 前缀(及旧 meditor-db)进入数据视图。
 * 浏览器访问 /dev-jsondata-fence-test.html 后在控制台跑 `await window.__runJsondataFenceChecks()`。
 * 不参与生产构建。
 */
import '@meditor/editor/style.css';
import { createMeditor, type MeditorApi } from '@meditor/editor';

// PagePen docs/plans/single-user-design-workbench-plan.md §2 与 §5.3 原文摘录(触发段)。
const PAGEPEN_SECTION = [
  '# 2. 一份真实的页面需求应该怎样读',
  '',
  '以下以「费用报销申请」为设计示例,业务规则仅用于演示。左边是运行中的页面,右边是该页唯一的说明正文。两侧各自滚动。',
  '',
  '```text',
  '费用报销申请                                  页面说明   跟随选中 ✓   放大',
  '┌───────────────────────────────┬─────────────────────────────────────┐',
  '│ 申请人   王宁    部门  研发部   │ 费用报销申请                          │',
  '│                               │ 1. 页面用途与角色                     │',
  '│ 费用明细                       │ 2. 费用明细                           │',
  '│ 日期      类型       金额      │    2.1 金额与合计                     │',
  '│ 12/18     交通费     800.00   │    2.2 附件要求                       │',
  '│ + 新增明细                     │ 3. 操作                              │',
  '│                               │    3.1 暂存草稿                       │',
  '│ 合计                 800.00   │  ▸ 3.2 提交审批              [定位]   │',
  '│                               │    仅本人且单据为草稿时允许提交。       │',
  '│  [暂存草稿]   [提交审批] ◀─────┼─   合计达到 10,000 元时增加财务审批。  │',
  '│                               │    同一份草稿重复提交只生成一条审批。   │',
  '│                               │ 4. 跨区域规则和异常处理               │',
  '└───────────────────────────────┴─────────────────────────────────────┘',
  '```',
  '',
  '### 5.3 前端呈现与定位流程',
  '',
  '在 PagePen 侧增加一层整页说明视图。',
  '',
  '```text',
  '页面点选 → 捕获点击路径 + 当前逻辑页 → 匹配目标 → 查 nodeId → sectionId 索引',
  '         → 展开父章节 → 滚动到标题 → 短暂高亮(不改正文、不夺焦点)',
  '',
  '正文定位 → sectionId → 查询本页 targets → 解析当前可见 DOM 实例',
  '         → 选定目标 → 滚动、高亮或提示切换页面状态(不触发业务 click)',
  '```',
  ''
].join('\n');

// 数据视图回归样本:标准 jsondata-view:table + 旧 meditor-db。
const JSONDATA_SAMPLE = [
  '# 数据视图回归',
  '',
  '```jsondata-view:table',
  JSON.stringify({
    version: 1,
    fields: [
      { id: 'f1', name: '名称', type: 'text' },
      { id: 'f2', name: '金额', type: 'number' }
    ],
    records: [
      { id: 'r1', cells: { f1: '交通费', f2: 800 } }
    ]
  }),
  '```',
  '',
  '```meditor-db',
  JSON.stringify({
    version: 1,
    fields: [
      { id: 'f1', name: '名称', type: 'text' }
    ],
    records: [
      { id: 'r1', cells: { f1: '甲' } }
    ]
  }),
  '```',
  ''
].join('\n');

const app = document.getElementById('app') as HTMLDivElement;

const mount = (markdown: string): { api: MeditorApi; root: HTMLDivElement } => {
  const root = document.createElement('div');
  app.appendChild(root);
  const api = createMeditor({
    root,
    defaultValue: markdown,
    locale: 'zh-CN',
    theme: 'light',
    toolbar: { mode: 'full', align: 'center' },
    placeholder: 'dev 测试'
  });
  return { api, root };
};

const pagepen = mount(PAGEPEN_SECTION);
const jsondata = mount(JSONDATA_SAMPLE);

// 降级托底样本:无法识别的数据格式块(非法 JSON)+ setDoc 恢复用合法数据。
const INVALID_JSON = '这不是 JSON,只是普通文本。\n第二行内容也要看得见。';
const INVALID_SAMPLE = ['# 降级托底', '', '```jsondata-view:table', INVALID_JSON, '```', ''].join('\n');
const RECOVER_JSON = JSON.stringify({
  version: 1,
  fields: [{ id: 'f1', name: '名称', type: 'text' }],
  records: [{ id: 'r1', cells: { f1: '恢复成功' } }]
});
const invalidBlock = mount(INVALID_SAMPLE);

interface FenceCheckResult {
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

async function runJsondataFenceChecks(): Promise<FenceCheckResult[]> {
  const results: FenceCheckResult[] = [];
  const wrapper1 = pagepen.root.querySelector<HTMLElement>('.zt-md');
  const wrapper2 = jsondata.root.querySelector<HTMLElement>('.zt-md');
  if (!wrapper1 || !wrapper2) {
    return [{ name: 'wrapper', passed: false, detail: '编辑器未挂载' }];
  }

  // 1. 两个 ```text 围栏按代码块渲染(pre[data-language="text"]),不再进入 jsondata 视图。
  const textBlocks = wrapper1.querySelectorAll('.zt-md-code-block pre[data-language="text"]');
  results.push({ name: 'text fence → code block', passed: textBlocks.length === 2, detail: `count=${textBlocks.length}` });

  // 2. 无降级提示(数据格式无效)。
  const invalidNotice = wrapper1.querySelector('.zt-jsonview-invalid');
  const invalidText = (wrapper1.textContent ?? '').includes('数据格式无效');
  results.push({ name: 'no degradation notice', passed: invalidNotice === null && !invalidText });

  // 3. ASCII 示意图内容原样可见(box-drawing 字符进入代码块)。
  const diagramPre = Array.from(wrapper1.querySelectorAll('.zt-md-code-block pre')).find((pre) =>
    (pre.textContent ?? '').includes('┌')
  );
  results.push({
    name: 'ascii diagram preserved',
    passed: diagramPre !== undefined && (diagramPre.textContent ?? '').includes('费用报销申请') && (diagramPre.textContent ?? '').includes('│ 申请人')
  });

  // 4. round-trip:text 围栏序列化保持 lang=text(不迁移成 jsondata-view)。
  const markdown1 = pagepen.api.getMarkdown();
  const textFenceCount = (markdown1.match(/^```text$/gm) ?? []).length;
  results.push({ name: 'round-trip keeps ```text', passed: textFenceCount === 2 && !markdown1.includes('jsondata-view'), detail: `count=${textFenceCount}` });

  // 5. 数据视图回归:jsondata-view:table 与旧 meditor-db 仍渲染数据视图块。
  const dataBlocks = wrapper2.querySelectorAll('.zt-md-jsondata-view-block');
  const kinds = Array.from(dataBlocks).map((block) => block.getAttribute('data-type'));
  results.push({
    name: 'jsondata blocks still parsed',
    passed: kinds.includes('jsondata-view:table') && kinds.filter((k) => k === 'jsondata-view:table').length === 2,
    detail: kinds.join(',')
  });

  // 6. 数据视图内容合法渲染(无降级提示,表格视图出现记录;记录单元格以
  // input value 承载,需读 value 而非 textContent;虚拟列表按 scroll/resize/
  // ResizeObserver 触发测量后异步画行,滚动并补发一次 resize 再轮询)。
  for (const block of wrapper2.querySelectorAll('.zt-md-jsondata-view-block')) {
    block.scrollIntoView({ block: 'center' });
  }
  window.dispatchEvent(new Event('resize'));
  const recordReady = await waitFor(() => {
    return Array.from(wrapper2.querySelectorAll('.zt-md-jsondata-view-host input.zt-jsonview-input')).some(
      (input) => (input as HTMLInputElement).value.includes('交通费')
    );
  }, 6000);
  const dataInvalid = wrapper2.querySelectorAll('.zt-jsonview-invalid');
  results.push({ name: 'jsondata view renders records', passed: dataInvalid.length === 0 && recordReady });

  // 7. round-trip:数据视图块序列化还原 jsondata-view:table 围栏。
  const markdown2 = jsondata.api.getMarkdown();
  const dataFenceCount = (markdown2.match(/^```jsondata-view:table$/gm) ?? []).length;
  results.push({ name: 'round-trip keeps jsondata-view:table', passed: dataFenceCount === 2, detail: `count=${dataFenceCount}` });

  // 8. 降级托底:非法数据围栏保留为标准代码块,按 text 处理——语言签显示 text、
  // 语言下拉当前项为 text,与普通 ```text 块一致;内容原样可见、可编辑,
  // 不再出现数据视图 chrome。
  const wrapper3 = invalidBlock.root.querySelector<HTMLElement>('.zt-md');
  if (!wrapper3) {
    results.push({ name: 'invalid fence → text code block', passed: false, detail: '第三实例未挂载' });
    return results;
  }
  const degradedBlocks = Array.from(wrapper3.querySelectorAll('.zt-md-code-block')).filter((block) =>
    (block.querySelector('pre')?.textContent ?? '').includes('这不是 JSON')
  );
  const degradedBlock = degradedBlocks[0];
  const degradedTrigger = degradedBlock?.querySelector<HTMLElement>('.zt-md-code-block-lang-trigger') ?? null;
  results.push({
    name: 'invalid fence → text code block',
    passed:
      degradedBlocks.length === 1 &&
      (degradedBlock?.querySelector('pre')?.textContent ?? '').includes('第二行内容') &&
      degradedTrigger !== null &&
      (degradedTrigger.textContent ?? '').trim() === 'text' &&
      degradedTrigger.dataset.language === 'text' &&
      wrapper3.querySelector('.zt-jsonview-wrapper') === null
  });

  // 9. round-trip:非法围栏序列化保持 lang=jsondata-view:table + 原文(重开文档
  // 再解析时仍走同一降级/恢复语义)。
  const markdown3 = invalidBlock.api.getMarkdown();
  const invalidFenceCount = (markdown3.match(/^```jsondata-view:table$/gm) ?? []).length;
  results.push({
    name: 'round-trip keeps invalid fence lang',
    passed: invalidFenceCount === 1 && markdown3.includes('这不是 JSON'),
    detail: `count=${invalidFenceCount}`
  });

  // 10. 重新解析恢复:合法化内容后 setMarkdown → 围栏转回数据视图,记录渲染
  // (虚拟列表需块入视口,滚动 + 补发 resize 后轮询)。会话内就地编辑代码块
  // 的自愈(appendTransaction)由浏览器键入演示人工验证。
  const markdown2Fixed = markdown3.replace(INVALID_JSON, RECOVER_JSON);
  invalidBlock.api.setMarkdown(markdown2Fixed);
  const block3 = wrapper3.querySelector('.zt-md-jsondata-view-block');
  if (block3) {
    block3.scrollIntoView({ block: 'center' });
  }
  window.dispatchEvent(new Event('resize'));
  const recovered = await waitFor(() => {
    const host = wrapper3.querySelector('.zt-md-jsondata-view-host');
    return (
      host !== null &&
      Array.from(host.querySelectorAll('input.zt-jsonview-input')).some(
        (input) => (input as HTMLInputElement).value.includes('恢复成功')
      )
    );
  }, 6000);
  results.push({ name: 'valid content parses to data view', passed: recovered });

  return results;
}

declare global {
  interface Window {
    __runJsondataFenceChecks: typeof runJsondataFenceChecks;
    __jsondataFenceApis: [MeditorApi, MeditorApi, MeditorApi];
  }
}
window.__runJsondataFenceChecks = runJsondataFenceChecks;
window.__jsondataFenceApis = [pagepen.api, jsondata.api, invalidBlock.api];
