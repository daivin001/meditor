/**
 * slash-menu-custom.test.ts — 宿主扩展项(slash customItems)纯逻辑自测
 *
 * 覆盖:customItems 追加到默认集/显式集尾部、keywords 参与 slash 过滤、
 * onSelect 项与内置项共用同一管线、无 customItems 行为不变(零回归闸)。
 */
import { describe, expect, it } from 'vitest';
import { resolveSlashMenuItems, filterSlashMenuItems } from './slash-menu-logic';

describe('resolveSlashMenuItems(宿主扩展项合并)', () => {
  const custom = [
    {
      id: 'ext-mail',
      label: '邮件',
      group: '插入',
      svg: '<path d="M2 4h20v16H2z"/>',
      command: 'ext:insert-mail' as const,
      keywords: ['mail', 'youjian'],
      onSelect: () => undefined,
    },
    {
      id: 'ext-file',
      label: '文件',
      group: '插入',
      icon: 'fileAddition',
      command: 'ext:insert-file' as const,
      keywords: ['file', 'wenjian', 'fujian'],
      onSelect: () => undefined,
    },
  ];

  it('默认集 + customItems:追加到尾部,默认集零改动', () => {
    const baseline = resolveSlashMenuItems(undefined, 'zh-CN');
    const merged = resolveSlashMenuItems({ customItems: custom }, 'zh-CN');
    expect(merged.length).toBe(baseline.length + 2);
    expect(merged.slice(0, baseline.length).some((i) => i.id === 'bullet-list')).toBe(true);
    expect(merged[baseline.length]?.id).toBe('ext-mail');
    expect(merged[baseline.length + 1]?.id).toBe('ext-file');
  });

  it('显式 items + customItems 并存:追加到显式集尾部', () => {
    const merged = resolveSlashMenuItems(
      { items: [{ id: 'only', label: '唯一', group: '', command: 'heading1' }], customItems: custom },
      'zh-CN',
    );
    expect(merged.map((i) => i.id)).toEqual(['only', 'ext-mail', 'ext-file']);
  });

  it('无 customItems:行为不变(零回归闸)', () => {
    const baseline = resolveSlashMenuItems(undefined, 'zh-CN');
    expect(resolveSlashMenuItems(undefined, 'zh-CN').length).toBe(baseline.length);
    expect(resolveSlashMenuItems({}, 'zh-CN').length).toBe(baseline.length);
    const explicit = resolveSlashMenuItems({ items: [{ id: 'only', label: '唯一', group: '', command: 'heading1' }] }, 'zh-CN');
    expect(explicit.map((i) => i.id)).toEqual(['only']);
  });

  it('keywords 参与 slash 过滤(拼音/子串命中扩展项)', () => {
    const merged = resolveSlashMenuItems({ customItems: custom }, 'zh-CN');
    const byLabel = filterSlashMenuItems(merged, '邮件');
    expect(byLabel.some((i) => i.id === 'ext-mail')).toBe(true);
    const byKeyword = filterSlashMenuItems(merged, 'fujian');
    expect(byKeyword.some((i) => i.id === 'ext-file')).toBe(true);
    const byPinyin = filterSlashMenuItems(merged, 'youjian');
    expect(byPinyin.some((i) => i.id === 'ext-mail')).toBe(true);
    const byCommand = filterSlashMenuItems(merged, 'ext:insert');
    expect(byCommand.length).toBe(2);
  });
});
