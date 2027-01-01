#!/usr/bin/env node
/**
 * kb_eval.mjs — 新知识库的回归评测。
 * 1) retrieval.jsonl + incidents.jsonl 里的检索/误触发/漏读/返工用例：跑 kb recall 校验 expect/forbid；
 * 2) gate.jsonl + incidents.jsonl 的 gate 用例：跑 harness 的 judgeConclusion（结论门控）；
 * 3) kb_lint.py 结构/词表/断链校验（0 error 才算过）。
 * 结果写 kb/eval/results/latest.json + latest.md；有任何失败退出码 1。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KB = path.resolve(HERE, '..');
const WS = path.resolve(KB, '..');
const HARNESS = KB; // engine source/dist live in kb/
const CLI = path.join(HARNESS, 'dist', 'cli.js');
const DISTILL = path.join(HARNESS, 'dist', 'core', 'distill.js');
const CASES = path.join(KB, 'eval', 'cases');
const RESULTS = path.join(KB, 'eval', 'results');
const EVAL_DATA = path.join(KB, 'eval', '.data');
const ENV = {
  ...process.env,
  KB_CONFIG: path.join(KB, 'kb.config.json'),
  KB_ROOT: path.join(KB, 'knowledge'),
  KB_DATA_DIR: EVAL_DATA,
};
const RETRIEVAL_KINDS = new Set(['missed-reference', 'false-trigger', 'rework', 'recall-guard']);

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean)
    .map((l, i) => {
      try {
        return JSON.parse(l);
      } catch (e) {
        throw new Error(`${path.basename(file)}:${i + 1} invalid JSON: ${e.message}`);
      }
    });
}

function asArr(v) {
  if (v === undefined || v === null || v === '') return [];
  return Array.isArray(v) ? v : String(v).split(',').map((s) => s.trim()).filter(Boolean);
}

function matches(hitPath, pat) {
  const p = String(pat).replace(/\\/g, '/').replace(/\.md$/, '');
  const h = hitPath.replace(/\.md$/, '');
  if (p.endsWith('/')) return h.startsWith(p.slice(0, -1));
  return h === p || h.endsWith('/' + p);
}

function recall(query, limit) {
  const res = spawnSync(process.execPath, [CLI, 'recall', query, '--json', '--limit', String(limit)], {
    encoding: 'utf8',
    env: ENV,
  });
  if (res.error) throw res.error;
  const out = (res.stdout || '').trim();
  if (!out) return [];
  try {
    const arr = JSON.parse(out);
    return Array.isArray(arr) ? arr : [];
  } catch {
    return [];
  }
}

const retrievalSeeds = readJsonl(path.join(CASES, 'retrieval.jsonl'));
const paraphraseSeeds = readJsonl(path.join(CASES, 'retrieval.paraphrase.jsonl'));
const gateSeeds = readJsonl(path.join(CASES, 'gate.jsonl'));
const incidents = readJsonl(path.join(CASES, 'incidents.jsonl'));

const retrievalCases = [
  ...retrievalSeeds.map((c) => ({ ...c, origin: 'retrieval.jsonl' })),
  ...paraphraseSeeds.map((c) => ({ ...c, origin: 'retrieval.paraphrase.jsonl' })),
  ...incidents
    .filter((c) => RETRIEVAL_KINDS.has(c.kind))
    .map((c) => ({
      id: c.id,
      query: c.query,
      expect: asArr(c.expect),
      forbid: asArr(c.forbid),
      limit: c.limit || c.rankMax || 5,
      note: c.note || '',
      origin: `incident:${c.kind}`,
    })),
];
const gateCases = [
  ...gateSeeds.map((c) => ({ ...c, origin: 'gate.jsonl' })),
  ...incidents
    .filter((c) => c.kind === 'gate')
    .map((c) => ({ id: c.id, text: c.text, expect: c.expected || c.expect, note: c.note || '', origin: 'incident:gate' })),
];

// ---------------------------------------------------------------- retrieval
const retrievalResults = [];
for (const c of retrievalCases) {
  const limit = Math.max(1, Number(c.limit) || 5);
  const expect = asArr(c.expect);
  const forbid = asArr(c.forbid);
  const hits = c.query ? recall(c.query, limit) : [];
  const hitPaths = hits.map((h) => h.path);
  const top = hitPaths.slice(0, limit);
  const missing = expect.filter((e) => !top.some((h) => matches(h, e)));
  const violated = forbid.filter((f) => top.some((h) => matches(h, f)));
  const pass = missing.length === 0 && violated.length === 0;
  retrievalResults.push({
    id: c.id,
    query: c.query,
    origin: c.origin,
    pass,
    missing,
    violated,
    top: top.slice(0, Math.min(5, top.length)),
    note: c.note || '',
  });
}

// ---------------------------------------------------------------- gate
let judgeConclusion = null;
let gateImportError = null;
try {
  ({ judgeConclusion } = await import(pathToFileURL(DISTILL).href));
} catch (e) {
  gateImportError = String(e && e.message ? e.message : e);
}
const gateResults = [];
for (const c of gateCases) {
  if (!judgeConclusion) {
    gateResults.push({ id: c.id, pass: false, detail: gateImportError, text: c.text });
    continue;
  }
  const v = judgeConclusion(c.text);
  const wantAccept = String(c.expect).toLowerCase() === 'accept';
  const pass = v.accepted === wantAccept;
  gateResults.push({ id: c.id, text: c.text, expect: c.expect, accepted: v.accepted, confidence: v.confidence, reason: v.reason, pass, origin: c.origin });
}

// ---------------------------------------------------------------- lint
const lintScript = path.join(HERE, 'kb_lint.py');
const py = process.platform === 'win32' ? { cmd: 'py', args: ['-3'] } : { cmd: 'python3', args: [] };
const lintRun = spawnSync(py.cmd, [...py.args, '-X', 'utf8', lintScript, '--json'], { encoding: 'utf8', env: ENV });
let lint = { errors: -1, warnings: -1, by_code: {}, issues: [], parseError: '' };
try {
  lint = JSON.parse((lintRun.stdout || '').trim());
} catch (e) {
  lint.parseError = `kb_lint output not JSON: ${(lintRun.stdout || '').slice(0, 300)} ${(lintRun.stderr || '').slice(0, 300)}`;
}
const lintPass = lint.errors === 0;

const fragile = incidents.filter((c) => c.kind === 'fragile-step');
const fragileResults = fragile.map((c) => ({
  id: c.id,
  note: c.note || '',
  script: c.script || '',
  scriptExists: c.script ? fs.existsSync(path.resolve(KB, c.script)) || fs.existsSync(path.resolve(WS, c.script)) : false,
  pass: c.script ? fs.existsSync(path.resolve(KB, c.script)) || fs.existsSync(path.resolve(WS, c.script)) : true,
}));

const summary = {
  runAt: new Date().toISOString(),
  ok: false,
  retrieval: {
    total: retrievalResults.length,
    passed: retrievalResults.filter((r) => r.pass).length,
    failed: retrievalResults.filter((r) => !r.pass),
  },
  gate: {
    total: gateResults.length,
    passed: gateResults.filter((r) => r.pass).length,
    failed: gateResults.filter((r) => !r.pass),
  },
  lint: { pass: lintPass, errors: lint.errors, warnings: lint.warnings, by_code: lint.by_code || {}, parseError: lint.parseError || '' },
  fragileSteps: { total: fragileResults.length, passed: fragileResults.filter((r) => r.pass).length, items: fragileResults },
};
summary.ok =
  summary.retrieval.failed.length === 0 &&
  summary.gate.failed.length === 0 &&
  summary.lint.pass &&
  summary.fragileSteps.passed === summary.fragileSteps.total;

fs.mkdirSync(RESULTS, { recursive: true });
fs.writeFileSync(path.join(RESULTS, 'latest.json'), JSON.stringify(summary, null, 2) + '\n', 'utf8');

const md = [];
md.push('# KB 评测结果', '');
md.push(`- 时间：${summary.runAt}`);
md.push(`- 结论：${summary.ok ? '**PASS**' : '**FAIL**'}`);
md.push(`- 检索：${summary.retrieval.passed}/${summary.retrieval.total}`);
md.push(`- 门控：${summary.gate.passed}/${summary.gate.total}`);
md.push(`- Lint：${lintPass ? 'PASS' : 'FAIL'}（errors=${lint.errors}, warnings=${lint.warnings}）`);
md.push(`- 脆弱步骤脚本化：${summary.fragileSteps.passed}/${summary.fragileSteps.total}`, '');
if (summary.retrieval.failed.length) {
  md.push('## 检索失败', '');
  for (const f of summary.retrieval.failed) {
    md.push(`- \`${f.id}\` ${f.query} — missing=${JSON.stringify(f.missing)} violated=${JSON.stringify(f.violated)} top=${JSON.stringify(f.top)}`);
  }
  md.push('');
}
if (summary.gate.failed.length) {
  md.push('## 门控失败', '');
  for (const f of summary.gate.failed) md.push(`- \`${f.id}\` expect=${f.expect} got=${f.accepted} ${f.reason} — ${f.text}`);
  md.push('');
}
if (!lintPass) {
  md.push('## Lint errors', '');
  for (const i of (lint.issues || []).filter((x) => x.level === 'error').slice(0, 30)) {
    md.push(`- [${i.code}] ${i.path}: ${i.message}`);
  }
  md.push('');
}
fs.writeFileSync(path.join(RESULTS, 'latest.md'), md.join('\n') + '\n', 'utf8');

console.log(
  `kb_eval: ${summary.ok ? 'PASS' : 'FAIL'} | retrieval ${summary.retrieval.passed}/${summary.retrieval.total} | gate ${summary.gate.passed}/${summary.gate.total} | lint ${lintPass ? 'PASS' : 'FAIL'} (errors=${lint.errors}) | fragile ${summary.fragileSteps.passed}/${summary.fragileSteps.total}`,
);
for (const f of summary.retrieval.failed) {
  console.log(`  retrieval FAIL ${f.id}: query="${f.query}" missing=${JSON.stringify(f.missing)} violated=${JSON.stringify(f.violated)} top=${JSON.stringify(f.top)}`);
}
for (const f of summary.gate.failed) console.log(`  gate FAIL ${f.id}: expect=${f.expect} got=${f.accepted} (${f.reason}) "${f.text}"`);
if (!lintPass) console.log(`  lint FAIL: ${lint.parseError || JSON.stringify(lint.by_code)}`);
process.exit(summary.ok ? 0 : 1);
