#!/usr/bin/env node
/**
 * kb_incident.mjs — 把线上问题沉淀成回归用例（反哺规则 / 脚本化）。
 *
 * 用法：
 *   node kb/tools/kb_incident.mjs add --kind missed-reference \
 *        --query "6001046 什么时候返回" --expect "wes/会话-20261219-....md" --note "AI 没读到纠偏后的会话"
 *   node kb/tools/kb_incident.mjs add --kind false-trigger \
 *        --query "谢谢你" --forbid "wes/,imhs/,dp/" --note "闲聊触发了知识注入"
 *   node kb/tools/kb_incident.mjs add --kind rework \
 *        --query "..." --expect "..." --note "同一结论返工了两次"
 *   node kb/tools/kb_incident.mjs add --kind gate --text "..." --expected reject --note "闲聊结论被写库"
 *   node kb/tools/kb_incident.mjs add --kind fragile-step --note "..." --script "kb/tools/kb_lint.py"
 *   node kb/tools/kb_incident.mjs list
 *
 * kind 与处理方式：
 *   missed-reference / rework → 生成 retrieval 用例（expect）
 *   false-trigger            → 生成 retrieval 用例（forbid；可同时带 expect）
 *   gate                      → 生成 judgeConclusion 门控用例
 *   fragile-step              → 记录为"脆弱步骤"，要求指定/补上脚本，kb_eval 检查脚本存在
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KB = path.resolve(HERE, '..');
const CASES_DIR = path.join(KB, 'eval', 'cases');
const INCIDENTS = path.join(CASES_DIR, 'incidents.jsonl');
const LOG = path.join(KB, 'eval', 'INCIDENTS.md');

function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const val = i + 1 < argv.length && !argv[i + 1].startsWith('--') ? argv[++i] : true;
      if (out[key] === undefined) out[key] = val;
      else if (Array.isArray(out[key])) out[key].push(val);
      else out[key] = [out[key], val];
    } else out._.push(a);
  }
  return out;
}

function asList(v) {
  if (v === undefined || v === null || v === true) return [];
  const arr = Array.isArray(v) ? v : [v];
  return arr.flatMap((x) => String(x).split(',')).map((s) => s.trim()).filter(Boolean);
}

const LEDGER_HEADER =
  '# 线上问题沉淀台账\n\n每条记录经 `kb/tools/kb_incident.mjs` 写入 `kb/eval/cases/incidents.jsonl`，自动进入 `kb_eval.mjs` 回归。\n' +
  '处理原则：**能规则化的反哺门控/词表；能脚本化的改成 `kb/tools/*.py|mjs`**（`fragile-step` 必须指向脚本）。\n\n';

function readRows(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => JSON.parse(l));
}

function ledgerDetail(r) {
  if (r.kind === 'gate') return `text="${r.text}" expected=${r.expected}`;
  if (r.kind === 'fragile-step') return `script=${r.script || '(none)'}`;
  return `query="${r.query}" expect=${(r.expect || []).join(',')} forbid=${(r.forbid || []).join(',')}`;
}

/** INCIDENTS.md is a derived view of incidents.jsonl — always rebuilt, never appended. */
function syncLedger() {
  const rows = readRows(INCIDENTS);
  let out = LEDGER_HEADER;
  for (const r of rows) {
    out += `## ${r.id} · ${r.kind}\n\n- 日期：${r.date}\n- 说明：${r.note}\n- 用例：${ledgerDetail(r)}\n- 来源：${r.source || 'manual'}\n\n`;
  }
  fs.mkdirSync(path.dirname(LOG), { recursive: true });
  fs.writeFileSync(LOG, out, 'utf8');
  return rows.length;
}

const args = parseArgs(process.argv.slice(2));
const cmd = args._[0] || 'add';

if (cmd === 'sync') {
  const n = syncLedger();
  console.log(`synced ${path.basename(LOG)} from ${n} incident(s)`);
  process.exit(0);
}

if (cmd === 'list') {
  const rows = readRows(INCIDENTS);
  if (rows.length === 0) console.log('(no incidents)');
  for (const r of rows) console.log(`${r.id} [${r.kind}] ${r.note || ''} | query=${r.query || ''} expect=${(r.expect || []).join(',')}`);
  const pending = readRows(path.join(CASES_DIR, 'incidents.pending.jsonl'));
  if (pending.length > 0) {
    console.log(`\n(pending, not evaluated: ${pending.length})`);
    for (const r of pending) console.log(`${r.id} [${r.kind}] ${r.note || ''} | query=${r.query || ''}`);
  }
  process.exit(0);
}

if (cmd !== 'add') {
  console.error('usage: kb_incident.mjs add|list|sync ...');
  process.exit(2);
}

const kind = String(args.kind || '');
const allowed = ['missed-reference', 'false-trigger', 'rework', 'recall-guard', 'gate', 'fragile-step'];
if (!allowed.includes(kind)) {
  console.error(`--kind must be one of: ${allowed.join(', ')}`);
  process.exit(2);
}
const note = args.note && args.note !== true ? String(args.note) : '';
if (!note) {
  console.error('--note is required (what went wrong, one sentence)');
  process.exit(2);
}
const now = new Date();
const pad = (n) => String(n).padStart(2, '0');
const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${String(now.getMilliseconds()).padStart(3, '0')}`;
const row = {
  id: `inc-${stamp}`,
  kind,
  date: now.toISOString(),
  note,
  source: args.source && args.source !== true ? String(args.source) : 'manual',
};

if (kind === 'gate') {
  const text = args.text && args.text !== true ? String(args.text) : '';
  const expected = String(args.expected || args.expect || '');
  if (!text || !['accept', 'reject'].includes(expected)) {
    console.error('gate incident requires --text "<conclusion>" --expected accept|reject');
    process.exit(2);
  }
  row.text = text;
  row.expected = expected;
} else if (kind === 'fragile-step') {
  row.script = args.script && args.script !== true ? String(args.script) : '';
  if (!row.script) console.error('warning: fragile-step has no --script yet; kb_eval will count it as unscripted only if you set one later');
} else {
  const query = args.query && args.query !== true ? String(args.query) : '';
  const expect = asList(args.expect);
  const forbid = asList(args.forbid);
  if (!query) {
    console.error(`${kind} incident requires --query "<what the user asked>"`);
    process.exit(2);
  }
  if (kind === 'false-trigger' && forbid.length === 0 && expect.length === 0) {
    console.error('false-trigger requires --forbid <path-or-prefix/>,... (optionally --expect)');
    process.exit(2);
  }
  if ((kind === 'missed-reference' || kind === 'rework' || kind === 'recall-guard') && expect.length === 0) {
    console.error(`${kind} requires --expect <path>[,<path>...]`);
    process.exit(2);
  }
  row.query = query;
  if (expect.length) row.expect = expect;
  if (forbid.length) row.forbid = forbid;
  if (args['rank-max'] || args.rankMax) row.rankMax = Number(args['rank-max'] || args.rankMax);
  if (args.limit) row.limit = Number(args.limit);
}

fs.mkdirSync(CASES_DIR, { recursive: true });
fs.appendFileSync(INCIDENTS, JSON.stringify(row) + '\n', 'utf8');
syncLedger();

console.log(`recorded ${row.id} (${kind}). Run: node kb/tools/kb_eval.mjs`);
