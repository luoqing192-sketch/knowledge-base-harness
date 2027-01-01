import { describe, it, expect } from 'vitest';
import { cosine, encodeVec, decodeVec, hashText, pageEmbedText, readDaemonState, daemonStateFile } from '../src/core/embed.js';
import { recall } from '../src/core/recall.js';
import { sandbox, type Sandbox } from './helpers.js';

describe('embedding helpers', () => {
  it('round-trips a vector through base64', () => {
    const v = new Float32Array([0.1, -0.2, 0.3, 0.4]);
    const back = decodeVec(encodeVec(v));
    expect(Array.from(back).map((x) => Math.round(x * 100) / 100)).toEqual([0.1, -0.2, 0.3, 0.4]);
  });

  it('cosine is 1 for identical, 0 for orthogonal, 0 for zero vectors', () => {
    const a = new Float32Array([1, 0, 0]);
    const b = new Float32Array([0, 1, 0]);
    expect(cosine(a, a)).toBeCloseTo(1, 5);
    expect(cosine(a, b)).toBeCloseTo(0, 5);
    expect(cosine(a, new Float32Array([0, 0, 0]))).toBe(0);
  });

  it('hashText is stable and short', () => {
    expect(hashText('abc')).toBe(hashText('abc'));
    expect(hashText('abc')).not.toBe(hashText('abd'));
    expect(hashText('abc')).toHaveLength(16);
  });

  it('pageEmbedText includes title, summary and tags', () => {
    const text = pageEmbedText({
      meta: {
        path: 'wes/a.md',
        absolute: '',
        frontmatter: { title: 'T', summary: 'S', tags: ['wes', 'x'] } as never,
        headings: ['H1'],
        text: 'body',
        sizeBytes: 4,
        mtimeMs: 0,
      },
    } as never);
    expect(text).toContain('T');
    expect(text).toContain('S');
    expect(text).toContain('wes');
    expect(text).toContain('body');
  });
});

describe('daemon helpers', () => {
  it('readDaemonState returns null when no state file exists', () => {
    const sb = sandbox();
    try {
      expect(daemonStateFile(sb.engine.store)).toContain('embed-daemon.json');
      expect(readDaemonState(sb.engine.store)).toBeNull();
    } finally {
      sb.cleanup();
    }
  });

  it('hybrid with daemon provider falls back to lexical when no daemon is reachable', () => {
    const prev = process.env['KB_EMBED_NO_AUTOSTART'];
    process.env['KB_EMBED_NO_AUTOSTART'] = '1';
    const sb = sandbox({ embedProvider: 'daemon' });
    try {
      sb.engine.addManualConclusions(['库存扣减必须走 updateStock 唯一入口 (commit 111aaaa)'], 'wes/stock.md');
      const hits = recall(sb.engine.store, '库存扣减 updateStock', { limit: 5, scorer: 'hybrid' });
      expect(hits.length).toBeGreaterThan(0);
      expect(hits[0]!.path).toBe('wes/stock.md');
    } finally {
      sb.cleanup();
      if (prev === undefined) delete process.env['KB_EMBED_NO_AUTOSTART'];
      else process.env['KB_EMBED_NO_AUTOSTART'] = prev;
    }
  });
});

describe('hybrid recall fallback', () => {
  let sb: Sandbox;
  it('falls back to lexical when embedProvider is off', () => {
    sb = sandbox();
    try {
      sb.engine.addManualConclusions(
        ['库存扣减必须走 updateStock 唯一入口 (commit 111aaaa)'],
        'wes/stock.md',
      );
      const hits = recall(sb.engine.store, '库存扣减 updateStock', { limit: 5, scorer: 'hybrid' });
      expect(hits.length).toBeGreaterThan(0);
      expect(hits[0]!.path).toBe('wes/stock.md');
    } finally {
      sb.cleanup();
    }
  });
});
