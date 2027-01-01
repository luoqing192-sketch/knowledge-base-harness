#!/usr/bin/env node
/**
 * recall_bench.mjs — 召回打分器 A/B 对比（词法 containment vs BM25）。
 * 跑 retrieval.jsonl + retrieval.paraphrase.jsonl + 闲聊 forbid 用例，
 * 输出每条 pass/fail 与汇总，供是否切换打分器决策。
 * 用法：node scripts/recall_bench.mjs [--limit=5]
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KB = path.resolve(HERE, '..');
const CLI = path.join(KB, 'dist', 'cli.js');
const CASES = path.join(KB, 'eval', 'cases');
const ENV = {
  ...process.env,
  KB_CONFIG: path.join(KB, 'kb.config.json'),
  KB_ROOT: path.join(KB, 'knowledge'),
  KB_DATA_DIR: path.join(KB, 'eval', '.data'),
};
const limitArg = process.argv.find((a) => a.startsWith('--limit='));
const LIMIT = limitArg ? Number(limitArg.split('=')[1]) : 5;
const scorerArg = process.argv.find((a) => a.startsWith('--scorer='));
const SCORER = scorerArg ? scorerArg.split('=')[1] : 'lexical';

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((l) => JSON.parse(l));
}

function matches(hitPath, pat) {
  const p = String(pat).replace(/\\/g, '/').replace(/\.md$/, '');
  const h = String(hitPath).replace(/\.md$/, '');
  if (p.endsWith('/')) return h.startsWith(p.slice(0, -1));
  return h === p || h.endsWith('/' + p);
}

function recall(query, limit) {
  const env = { ...ENV };
  if (SCORER !== 'lexical') env.KB_RECALL_SCORER = SCORER;
  if (SCORER === 'hybrid') env.KB_EMBED_PROVIDER = process.env.KB_BENCH_PROVIDER || 'local';
  const r = spawnSync(process.execPath, [CLI, 'recall', query, '--json', '--limit', String(limit)], { encoding: 'utf8', env });
  try {
    return JSON.parse((r.stdout || '').trim() || '[]').map((h) => h.path);
  } catch {
    return [];
  }
}

const sets = [
  { name: 'seed(retrieval.jsonl)', cases: readJsonl(path.join(CASES, 'retrieval.jsonl')) },
  { name: 'paraphrase', cases: readJsonl(path.join(CASES, 'retrieval.paraphrase.jsonl')) },
];

for (const set of sets) {
  let pass = 0;
  const fails = [];
  let mrrSum = 0;
  for (const c of set.cases) {
    const top = recall(c.query, LIMIT);
    const expect = c.expect || [];
    const forbid = c.forbid || [];
    const missing = expect.filter((e) => !top.slice(0, LIMIT).some((h) => matches(h, e)));
    const violated = forbid.filter((f) => top.slice(0, LIMIT).some((h) => matches(h, f)));
    const ok = missing.length === 0 && violated.length === 0;
    if (ok) pass++;
    else fails.push(`${c.id} [${c.query}] missing=${missing.join(',')} violated=${violated.join(',')} top=${top.slice(0, 3).join(' | ')}`);
    if (expect.length) {
      const ranks = expect.map((e) => top.findIndex((h) => matches(h, e)) + 1).filter((r) => r > 0);
      mrrSum += ranks.length ? 1 / Math.min(...ranks) : 0;
    }
  }
  const expectCases = set.cases.filter((c) => (c.expect || []).length).length;
  console.log(`== ${set.name} | scorer=${SCORER} | pass ${pass}/${set.cases.length} | MRR ${(mrrSum / Math.max(1, expectCases)).toFixed(3)}`);
  for (const f of fails) console.log('  FAIL ' + f);
}
