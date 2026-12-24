import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { sandbox, type Sandbox } from './helpers.js';
import { sessionHitSummaries } from '../src/core/session.js';
import { callKbTool } from '../src/mcp/tools.js';
import { StatsStore } from '../src/core/evolve.js';
import { USER_PROMPT } from './fixtures.js';

let sb: Sandbox;

beforeEach(() => {
  sb = sandbox();
});

afterEach(() => {
  sb.cleanup();
});

describe('session hit-rate summary', () => {
  it('counts hit prompts, average hits and adoption fallback from touched ∩ hitPaths', () => {
    const dir = path.join(sb.dataDir, 'sessions');
    fs.mkdirSync(dir, { recursive: true });
    const write = (id: string, payload: unknown) => {
      fs.writeFileSync(path.join(dir, `${id}.json`), JSON.stringify(payload));
    };
    write('s1', {
      id: 's1',
      harness: 'claude-code',
      startedAt: '2026-12-24T01:00:00Z',
      status: 'ended',
      prompts: [
        { at: '2026-12-24T01:00:01Z', text: 'a', hitPaths: ['wes/a.md', 'wes/b.md'] },
        { at: '2026-12-24T01:00:02Z', text: 'b', hitPaths: [] },
        { at: '2026-12-24T01:00:03Z', text: 'c', hitPaths: ['wes/a.md'] },
      ],
      touched: ['wes/a.md'],
      notes: [],
    });
    write('s2', {
      id: 's2',
      harness: 'claude-code',
      startedAt: '2026-12-24T02:00:00Z',
      status: 'ended',
      prompts: [
        { at: '2026-12-24T02:00:01Z', text: 'd', hitPaths: ['wes/c.md'] },
      ],
      touched: ['wes/c.md'],
      adoptedPaths: ['wes/c.md'],
      notes: [],
    });

    const summaries = sessionHitSummaries(dir);
    expect(summaries.map((s) => s.id)).toEqual(['s2', 's1']);

    const s1 = summaries.find((s) => s.id === 's1')!;
    expect(s1.prompts).toBe(3);
    expect(s1.hitPrompts).toBe(2);
    expect(s1.hitRate).toBeCloseTo(2 / 3);
    expect(s1.avgHits).toBeCloseTo(1);
    expect(s1.hitPages).toBe(2);
    expect(s1.adoptedPages).toBe(1);
    expect(s1.adoptionRate).toBeCloseTo(0.5);

    const s2 = summaries.find((s) => s.id === 's2')!;
    expect(s2.hitRate).toBe(1);
    expect(s2.adoptionRate).toBe(1);
  });

  it('records adoptedPaths when a recalled page is written by the session', () => {
    const e = sb.engine;
    e.addManualConclusions(
      ['库存扣减必须走 updateStock 唯一入口，不能直接改表，否则事件溯源对不上 (src/persist/StockRepo.java)'],
      'wes/stock.md',
    );
    e.store.syncFolderIndex('');

    const session = e.startSession('claude-code', sb.root);
    const prompt = e.onPrompt('claude-code', USER_PROMPT, sb.root);
    const page = prompt.hits[0]?.path;
    expect(page).toBeTruthy();
    expect(page).toBe('wes/stock.md');

    const res = e.endSession({
      harness: 'claude-code',
      cwd: sb.root,
      extraConclusions: ['确认了：库存扣减必须走 updateStock 唯一入口，新增字段也要同步事件 (commit abc1234)'],
      evolve: false,
    });
    expect(res.concluded.length).toBe(1);

    const saved = e.sessions.load(session.id);
    expect(saved?.adoptedPaths).toContain('wes/stock.md');
    const stats = e.stats.load();
    expect(stats.pages['wes/stock.md']?.adopted).toBe(1);
  });

  it('counts MCP kb_query + kb_note in hitPaths and adoptedPaths', async () => {
    const e = sb.engine;
    e.addManualConclusions(
      ['库存扣减必须走 updateStock 唯一入口，不能直接改表，否则事件溯源对不上 (src/persist/StockRepo.java)'],
      'wes/stock.md',
    );
    e.store.syncFolderIndex('');
    const session = e.startSession('claude-code', sb.root);
    e.onPrompt('claude-code', 'zzzzzzzzzzzz qqqqqq', sb.root);
    expect(e.sessions.load(session.id)?.prompts[0]?.hitPaths).toEqual([]);

    await callKbTool(e, 'kb_query', { query: '库存扣减 updateStock 事件溯源' });
    await callKbTool(e, 'kb_note', {
      conclusion: '确认了：库存扣减必须走 updateStock 唯一入口，新增字段也要同步事件 (commit abc1234)',
    });

    const saved = e.sessions.load(session.id);
    expect(saved?.recalledPaths).toContain('wes/stock.md');
    expect(saved?.prompts[0]?.hitPaths).toContain('wes/stock.md');
    expect(saved?.adoptedPaths).toContain('wes/stock.md');
    expect(e.stats.load().pages['wes/stock.md']?.adopted).toBe(1);

    e.endSession({ harness: 'claude-code', cwd: sb.root, evolve: false });
    const summaries = sessionHitSummaries(path.join(e.cfg.dataDir, 'sessions'));
    const s = summaries.find((x) => x.id === session.id)!;
    expect(s.hitRate).toBe(1);
    expect(s.adoptionRate).toBe(1);
  });

  it('reloads stats.json written by another process', () => {
    const a = new StatsStore(sb.dataDir);
    a.bump('wes/a.md', 'recalls');
    a.save();
    const b = new StatsStore(sb.dataDir);
    b.bump('wes/b.md', 'writes');
    b.save();
    const a2 = new StatsStore(sb.dataDir);
    expect(a2.load().pages['wes/a.md']?.recalls).toBe(1);
    expect(a2.load().pages['wes/b.md']?.writes).toBe(1);
  });
});
