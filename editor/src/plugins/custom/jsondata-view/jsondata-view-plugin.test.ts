/**
 * jsondata-view 围栏 lang 解析契约自测(纯函数)。
 */
import { describe, expect, it } from 'vitest';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import {
  isJsondataViewFenceLang,
  parseJsondataViewFenceLang,
  parseJsondataViewNodeName,
  transformJsondataViewCode,
} from './jsondata-view-plugin';
import {
  resolveCodeBlockDisplayLanguage,
  resolveCodeBlockLanguageLabel,
} from '../code-block/code-block-language';

describe('parseJsondataViewFenceLang', () => {
  it('jsondata-view:<kind> 前缀解析为对应视图', () => {
    expect(parseJsondataViewFenceLang('jsondata-view:table')).toBe('table');
    expect(parseJsondataViewFenceLang('jsondata-view:text')).toBe('text');
    expect(parseJsondataViewFenceLang('jsondata-view:gantt')).toBe('gantt');
  });

  it('大小写与首尾空白归一化', () => {
    expect(parseJsondataViewFenceLang('  JSONDATA-VIEW:Kanban ')).toBe('kanban');
  });

  it('旧 meditor-db 围栏兼容为 table', () => {
    expect(parseJsondataViewFenceLang('meditor-db')).toBe('table');
    expect(parseJsondataViewFenceLang(' MEDITOR-DB ')).toBe('table');
  });

  it('裸 kind 是常见普通代码块语言,不劫持为 jsondata-view', () => {
    expect(parseJsondataViewFenceLang('text')).toBeNull();
    expect(parseJsondataViewFenceLang('table')).toBeNull();
    expect(parseJsondataViewFenceLang('list')).toBeNull();
    expect(parseJsondataViewFenceLang('TEXT')).toBeNull();
  });

  it('未知语言返回 null', () => {
    expect(parseJsondataViewFenceLang('ts')).toBeNull();
    expect(parseJsondataViewFenceLang('jsondata-view:unknown')).toBeNull();
    expect(parseJsondataViewFenceLang('')).toBeNull();
  });
});

describe('parseJsondataViewNodeName', () => {
  it('节点名 jsondata-view:<kind> 解析为对应视图', () => {
    expect(parseJsondataViewNodeName('jsondata-view:table')).toBe('table');
    expect(parseJsondataViewNodeName('jsondata-view:text')).toBe('text');
  });

  it('非前缀节点名返回 null', () => {
    expect(parseJsondataViewNodeName('code_block')).toBeNull();
    expect(parseJsondataViewNodeName('text')).toBeNull();
  });
});

describe('transformJsondataViewCode(mdast 级往返)', () => {
  /** 解析 markdown 后应用 transformer,返回顶层节点类型序列。 */
  const parseTopLevelTypes = (md: string): string[] => {
    const tree = unified().use(remarkParse).parse(md) as { children: Array<{ type: string; lang?: string }> };
    transformJsondataViewCode(tree as never);
    return tree.children.map((child) => child.type);
  };

  it('普通 ```text 围栏(ASCII 图)保持 code 节点', () => {
    const md = ['以下以「费用报销申请」为设计示例。', '', '```text', '费用报销申请          页面说明', '┌────┬────┐', '│ 甲 │ 乙 │', '└────┴────┘', '```', ''].join('\n');
    expect(parseTopLevelTypes(md)).toEqual(['paragraph', 'code']);
  });

  it('常见语言围栏(ts/table)不被劫持', () => {
    const md = ['```ts', 'const a = 1;', '```', '', '```table', '甲', '```'].join('\n');
    expect(parseTopLevelTypes(md)).toEqual(['code', 'code']);
  });

  it('jsondata-view:<kind> 与旧 meditor-db 围栏(内容合法)改写为数据视图节点', () => {
    const md = [
      '```jsondata-view:text',
      '{"version":1,"fields":[],"records":[]}',
      '```',
      '',
      '```meditor-db',
      '{"version":1,"fields":[],"records":[]}',
      '```'
    ].join('\n');
    expect(parseTopLevelTypes(md)).toEqual(['jsondata-view:text', 'jsondata-view:table']);
  });

  it('jsondata-view 围栏内容非法时保留为普通 code 节点(标准代码块托底)', () => {
    const md = [
      '```jsondata-view:table',
      '这不是 JSON,只是普通文本。',
      '```',
      '',
      '```meditor-db',
      '{"version":2,"fields":[],"records":[]}',
      '```',
      '',
      '```jsondata-view:table',
      '{"fields":[],"records":[]}',
      '```'
    ].join('\n');
    expect(parseTopLevelTypes(md)).toEqual(['code', 'code', 'code']);
  });
});

describe('数据格式围栏按 text 代码块展示', () => {
  it('isJsondataViewFenceLang:仅认带前缀的 lang 与旧 meditor-db', () => {
    expect(isJsondataViewFenceLang('jsondata-view:table')).toBe(true);
    expect(isJsondataViewFenceLang('meditor-db')).toBe(true);
    expect(isJsondataViewFenceLang('text')).toBe(false);
    expect(isJsondataViewFenceLang('json')).toBe(false);
  });

  it('展示语言解析为 text(语言签与语言下拉当前项)', () => {
    expect(resolveCodeBlockDisplayLanguage('jsondata-view:table')).toBe('text');
    expect(resolveCodeBlockDisplayLanguage('jsondata-view:kanban')).toBe('text');
    expect(resolveCodeBlockDisplayLanguage('meditor-db')).toBe('text');
  });

  it('语言签文案与普通 text 代码块一致', () => {
    expect(resolveCodeBlockLanguageLabel('jsondata-view:table')).toBe(
      resolveCodeBlockLanguageLabel('text')
    );
  });

  it('其他语言不受影响', () => {
    expect(resolveCodeBlockDisplayLanguage('TypeScript')).toBe('typescript');
    expect(resolveCodeBlockLanguageLabel('TypeScript')).toBe('TypeScript');
    expect(resolveCodeBlockDisplayLanguage('')).toBe('text');
  });
});
