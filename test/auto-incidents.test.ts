import { describe, it, expect } from 'vitest';
// @ts-ignore - plain ESM tool script, no type declarations
import {
  normalizeText,
  matchesPath,
  extractCandidates,
  validateCandidate,
  caseKey,
} from '../tools/kb_auto_incidents.mjs';

const pageInfo = (map: Record<string, { mtimeMs: number; title: string }>) => (page: string) =>
  map[page] ?? null;

describe('kb_auto_incidents helpers', () => {
  it('normalizeText collapses whitespace', () => {
    expect(normalizeText('  a\n\t b  ')).toBe('a b');
    expect(normalizeText(null)).toBe('');
  });

  it('matchesPath matches exact, suffix and directory prefix', () => {
    expect(matchesPath('wes/04-排障/a.md', 'wes/04-排障/a')).toBe(true);
    expect(matchesPath('wes/04-排障/a.md', 'a.md')).toBe(true);
    expect(matchesPath('wes/04-排障/a.md', 'wes/04-排障/')).toBe(true);
    expect(matchesPath('imhs/01-接口链路/a.md', 'wes/04-排障/')).toBe(false);
  });
});

describe('extractCandidates', () => {
  const t0 = Date.parse('2026-12-30T10:00:00.000Z');

  it('ignores active sessions', () => {
    const s = { id: 's1', status: 'active', prompts: [{ at: '2026-12-30T10:00:01.000Z', text: '这个接口为什么会超时？', hitPaths: [] }], touched: ['wes/a'] };
    expect(extractCandidates(s, pageInfo({ 'wes/a': { mtimeMs: t0 - 1000, title: '接口超时排查' } }))).toEqual([]);
  });

  it('emits missed-reference when an existing note was not recalled but touched', () => {
    const s = {
      id: 's1',
      status: 'ended',
      touched: ['wes/04-排障/接口超时排查.md'],
      prompts: [{ at: '2026-12-30T10:00:01.000Z', text: '冻结容器为什么会超时？帮我看看', hitPaths: ['other/x.md'] }],
    };
    const info = pageInfo({ 'wes/04-排障/接口超时排查': { mtimeMs: t0 - 5000, title: '冻结容器超时排查与根因分析' } });
    const c = extractCandidates(s, info);
    expect(c).toHaveLength(1);
    expect(c[0].kind).toBe('missed-reference');
    expect(c[0].expect).toEqual(['wes/04-排障/接口超时排查']);
    expect(c[0].source).toBe('auto:s1');
  });

  it('emits recall-guard for a recalled page the session then wrote', () => {
    const s = {
      id: 's1',
      status: 'ended',
      touched: ['wes/04-排障/接口超时排查'],
      prompts: [{ at: '2026-12-30T10:00:01.000Z', text: '冻结容器为什么会超时？帮我看看', hitPaths: ['wes/04-排障/接口超时排查.md'] }],
    };
    const c = extractCandidates(s, pageInfo({ 'wes/04-排障/接口超时排查': { mtimeMs: t0 + 5000, title: '冻结容器超时排查' } }));
    expect(c).toHaveLength(1);
    expect(c[0].kind).toBe('recall-guard');
    expect(c[0].expect).toEqual(['wes/04-排障/接口超时排查']);
  });

  it('skips pages created after the prompt', () => {
    const s = {
      id: 's1',
      status: 'ended',
      touched: ['wes/04-排障/接口超时排查'],
      prompts: [{ at: '2026-12-30T10:00:01.000Z', text: '这个接口为什么会超时？帮我看看', hitPaths: [] }],
    };
    const info = pageInfo({ 'wes/04-排障/接口超时排查': { mtimeMs: t0 + 5000, title: '接口超时排查' } });
    expect(extractCandidates(s, info)).toEqual([]);
  });

  it('skips meta/task prompts and non-question commands', () => {
    const info = pageInfo({ 'wes/a': { mtimeMs: t0 - 5000, title: '生成 kb 笔记 更新' } });
    const s = {
      id: 's1',
      status: 'ended',
      touched: ['wes/a'],
      prompts: [
        { at: '2026-12-30T10:00:01.000Z', text: '更新记忆和kb知识库', hitPaths: [] },
        { at: '2026-12-30T10:00:02.000Z', text: '提交代码到远程吧', hitPaths: [] },
      ],
    };
    expect(extractCandidates(s, info)).toEqual([]);
  });

  it('emits false-trigger for chitchat that still recalled pages', () => {
    const s = {
      id: 's2',
      status: 'ended',
      touched: [],
      prompts: [{ at: '2026-12-30T10:00:01.000Z', text: '谢谢！', hitPaths: ['wes/a.md', 'dp/b.md'] }],
    };
    const c = extractCandidates(s, () => null);
    expect(c).toHaveLength(1);
    expect(c[0].kind).toBe('false-trigger');
    expect(c[0].forbid).toEqual(['wes/a', 'dp/b']);
  });

  it('does not emit false-trigger when nothing was recalled', () => {
    const s = { id: 's3', status: 'ended', touched: [], prompts: [{ at: '2026-12-30T10:00:01.000Z', text: '好的', hitPaths: [] }] };
    expect(extractCandidates(s, () => null)).toEqual([]);
  });

  it('emits gate accept candidates from session notes', () => {
    const s = {
      id: 's4',
      status: 'ended',
      touched: [],
      prompts: [],
      notes: [{ text: '确认根因是 commit 4e871a50bb 里返仓未回传 SN，已修复' }],
    };
    const c = extractCandidates(s, () => null);
    expect(c).toHaveLength(1);
    expect(c[0]).toMatchObject({ kind: 'gate', expected: 'accept' });
  });
});

describe('validateCandidate', () => {
  const deps = {
    recall: () => [{ path: 'wes/a.md' }, { path: 'dp/b.md' }],
    judge: (t: string) => ({ accepted: !t.includes('可能'), reason: 'test' }),
  };

  it('passes retrieval case when expect is in top and forbid is not', () => {
    expect(validateCandidate({ kind: 'missed-reference', query: 'q', expect: ['wes/a'] }, deps).pass).toBe(true);
    expect(validateCandidate({ kind: 'missed-reference', query: 'q', expect: ['wes/missing'] }, deps).pass).toBe(false);
  });

  it('fails false-trigger case when forbid page is still recalled', () => {
    const v = validateCandidate({ kind: 'false-trigger', query: '谢谢', forbid: ['wes/a'] }, deps);
    expect(v.pass).toBe(false);
    expect(v.detail.violated).toEqual(['wes/a']);
  });

  it('checks gate expectations', () => {
    expect(validateCandidate({ kind: 'gate', text: '确认已修复', expected: 'accept' }, deps).pass).toBe(true);
    expect(validateCandidate({ kind: 'gate', text: '可能是缓存问题', expected: 'accept' }, deps).pass).toBe(false);
    expect(validateCandidate({ kind: 'gate', text: '可能是缓存问题', expected: 'reject' }, deps).pass).toBe(true);
  });
});

describe('caseKey', () => {
  it('dedupes by kind, query and sorted expect/forbid', () => {
    const a = caseKey({ kind: 'missed-reference', query: 'q  q', expect: ['b', 'a'] });
    const b = caseKey({ kind: 'missed-reference', query: 'q q', expect: ['a', 'b'] });
    expect(a).toBe(b);
    expect(a).not.toBe(caseKey({ kind: 'rework', query: 'q q', expect: ['a', 'b'] }));
  });
});
