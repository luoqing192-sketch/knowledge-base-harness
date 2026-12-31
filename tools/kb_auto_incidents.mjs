#!/usr/bin/env node
/**
 * kb_auto_incidents.mjs — 从已结束的会话自动沉淀 eval 回归用例。
 *
 * 扫描 kb/.kb/sessions 下尚未处理过的 ended 会话，按保守规则提取候选：
 *   1) missed-reference：提问时召回未命中某篇「当时已存在」的笔记，但该会话实际写入/更新了它
 *      → query=提问，expect=该笔记
 *   2) false-trigger：纯闲聊/应答（谢谢、好的…）却注入了知识页
 *      → query=该句，forbid=被注入的页
 *   3) gate：会话里通过 kb_note 落库的结论，judgeConclusion 必须接受
 *      → text=结论，expected=accept
 *
 * 每个候选先用当前的 kb recall / judgeConclusion 校验：
 *   - 通过 → 追加到 eval/cases/incidents.jsonl（回归护栏，不会让当天 eval 变红）
 *   - 未通过 → 写入 eval/cases/incidents.pending.jsonl（待人工确认/修复规则后再转正）
 * 追加后调用 kb_incident.mjs sync 重建 INCIDENTS.md 台账。
 * 已处理的会话 id 记在 .kb/state/auto-incidents.json，重复运行幂等。
 *
 * 用法：
 *   node tools/kb_auto_incidents.mjs [--dry-run] [--json] [--max-add=N]
 * 退出码：0 正常（含无候选）；1 运行出错。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KB = path.resolve(HERE, '..');
const KNOWLEDGE = path.join(KB, 'knowledge');
const SESSIONS = path.join(KB, '.kb', 'sessions');
const CASES = path.join(KB, 'eval', 'cases');
const INCIDENTS = path.join(CASES, 'incidents.jsonl');
const PENDING = path.join(CASES, 'incidents.pending.jsonl');
const STATE_FILE = path.join(KB, '.kb', 'state', 'auto-incidents.json');
const CLI = path.join(KB, 'dist', 'cli.js');
const DISTILL = path.join(KB, 'dist', 'core', 'distill.js');
const EVAL_ENV = {
  ...process.env,
  KB_CONFIG: path.join(KB, 'kb.config.json'),
  KB_ROOT: KNOWLEDGE,
  KB_DATA_DIR: path.join(KB, 'eval', '.data'),
};
const RETRIEVAL_LIMIT = 5;

const CHITCHAT =
  /^(谢谢|感谢|多谢|好的?|好嘞|好滴|嗯+|哦+|行|可以|收到|继续|先这样|晚安|辛苦了|明白|了解|ok|okay|thanks|thx)[\s，,。.!！?？~～]*$/i;
const QUESTIONISH = /[?？]|什么|怎么|为什么|为啥|哪|吗|如何|是否|能不能|会不会|可以吗/;
const META_TASK = /(生成|更新|写入|整理|同步).{0,6}(kb|知识库|笔记|记忆)|提测文档|MR|提交代码|重启|curl|飞书文档/;
const TAGS = /<pasted_content|<task-notification|tool_use/;

export function normalizeText(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

export function tokens(s) {
  const text = String(s || '').toLowerCase();
  const out = new Set();
  for (const w of text.match(/[a-z0-9_]{3,}/g) || []) out.add(w);
  const cjk = text.replace(/[^\u4e00-\u9fff]/g, '');
  for (let i = 0; i + 1 < cjk.length; i++) out.add(cjk.slice(i, i + 2));
  return out;
}

export function overlapCount(a, b, stop) {
  const ta = tokens(a);
  const tb = tokens(b);
  let n = 0;
  for (const t of ta) if (tb.has(t) && !(stop && stop.has(t))) n++;
  return n;
}

/** Generic bigrams that match almost any note; never evidence of relevance. */
export const GENERIC_TOKENS = new Set([
  '前端', '后端', '代码', '分支', '接口', '配置', '本地', '环境', '文档', '问题', '验证', '排查',
  '项目', '服务', '流程', '如何', '什么', '怎么', '这个', '可以', '需要', '是否', '一个', '我们',
  '以及', '说明', '设计', '方案', '使用', '进行', '通过', '没有', '如果', '或者', '还是', '一下',
  '帮我', '看看', '支持', '实现', '测试', '数据', '系统', '页面', '字段', '请求', '返回', '处理',
  '的时', '时候', '不是', '就是', '现在', '已经', '应该', '如何', '哪些', '相关',
]);

export function matchesPath(hitPath, pat) {
  const p = String(pat).replace(/\\/g, '/').replace(/\.md$/, '');
  const h = String(hitPath).replace(/\\/g, '/').replace(/\.md$/, '');
  if (p.endsWith('/')) return h.startsWith(p.slice(0, -1));
  return h === p || h.endsWith('/' + p);
}

function readPageInfo(page) {
  const rel = page.endsWith('.md') ? page : `${page}.md`;
  const file = path.join(KNOWLEDGE, rel);
  try {
    const st = fs.statSync(file);
    const head = fs.readFileSync(file, 'utf8').slice(0, 1200);
    const m = head.match(/^title:\s*"?([^"\r\n]+)"?/m);
    return { path: rel.replace(/\.md$/, ''), mtimeMs: st.mtimeMs, title: m ? m[1] : '' };
  } catch {
    return null;
  }
}

/**
 * Pure candidate extraction for one session.
 * `pageInfo(page)` returns `{ mtimeMs, text } | null`.
 */
export function extractCandidates(session, pageInfo) {
  const out = [];
  if (!session || session.status !== 'ended' || !Array.isArray(session.prompts)) return out;
  const touched = [
    ...new Set(
      (session.touched || [])
        .map((p) => String(p).replace(/\\/g, '/').replace(/\.md$/, ''))
        .filter((p) => p && !p.startsWith('_archive/') && !p.startsWith('memory/')),
    ),
  ];

  for (const prompt of session.prompts || []) {
    const text = normalizeText(prompt.text);
    if (!text || TAGS.test(text)) continue;
    const hits = (prompt.hitPaths || []).map((h) => String(h).replace(/\.md$/, ''));

    if (CHITCHAT.test(text)) {
      if (hits.length > 0) {
        out.push({
          kind: 'false-trigger',
          query: text,
          forbid: hits.slice(0, 6),
          note: `闲聊/应答「${text}」注入了 ${hits.length} 篇知识页（会话 ${session.id}）`,
          source: `auto:${session.id}`,
        });
      }
      continue;
    }

    if (text.length < 8 || text.length > 160) continue;
    if (META_TASK.test(text)) continue;

    // recall-guard：这次召回命中了、且会话确实写入了的页 —— 真实提问→笔记的
    // 回归护栏（当前必过，用来锁住现有召回质量）。
    const guardPages = hits.filter((h) => touched.some((t) => matchesPath(t, h)));
    for (const page of guardPages.slice(0, 2)) {
      out.push({
        kind: 'recall-guard',
        query: text,
        expect: [page],
        note: `真实提问召回并采纳了 ${page}（会话 ${session.id}）`,
        source: `auto:${session.id}`,
      });
    }

    if (!QUESTIONISH.test(text)) continue;
    // 每条提问最多取 1 篇「标题真正相关」的笔记，避免把同一会话里顺手改过的
    // 其它页面都配成用例（宁可少收，不要收错）。
    let best = null;
    for (const page of touched) {
      if (hits.some((h) => matchesPath(h, page))) continue;
      const info = pageInfo(page);
      if (!info) continue;
      // 只认「提问当时已存在的笔记」：后来新建的笔记不算漏读。
      if (typeof prompt.at === 'string' && Date.parse(prompt.at) <= info.mtimeMs) continue;
      const score = overlapCount(text, info.title || '', GENERIC_TOKENS);
      if (score < 2) continue;
      if (!best || score > best.score) best = { page, score };
    }
    if (best) {
      out.push({
        kind: 'missed-reference',
        query: text,
        expect: [best.page],
        note: `提问未召回已有笔记 ${best.page}，但会话中实际写入了它（会话 ${session.id}）`,
        source: `auto:${session.id}`,
      });
    }
  }

  for (const note of session.notes || []) {
    const text = normalizeText(note && note.text);
    if (!text || text.length < 8) continue;
    out.push({
      kind: 'gate',
      text,
      expected: 'accept',
      note: `会话中 kb_note 落库的结论，门控应继续接受（会话 ${session.id}）`,
      source: `auto:${session.id}`,
    });
  }
  return out;
}

export function caseKey(row) {
  const parts = [row.kind, normalizeText(row.query || row.text || '')];
  if (Array.isArray(row.expect) && row.expect.length) parts.push([...row.expect].sort().join(','));
  if (Array.isArray(row.forbid) && row.forbid.length) parts.push([...row.forbid].sort().join(','));
  return parts.join('|');
}

/**
 * Validate a candidate against current behaviour.
 * `deps.recall(query, limit)` returns hit paths; `deps.judge(text)` returns
 * `{ accepted }`.
 */
export function validateCandidate(row, deps) {
  if (row.kind === 'gate') {
    const v = deps.judge(row.text);
    const want = String(row.expected).toLowerCase() === 'accept';
    return { pass: v.accepted === want, detail: { accepted: v.accepted, reason: v.reason } };
  }
  const top = (deps.recall(row.query, RETRIEVAL_LIMIT) || []).map((h) =>
    typeof h === 'string' ? h : h.path,
  );
  const expect = row.expect || [];
  const forbid = row.forbid || [];
  const missing = expect.filter((e) => !top.some((h) => matchesPath(h, e)));
  const violated = forbid.filter((f) => top.some((h) => matchesPath(h, f)));
  return { pass: missing.length === 0 && violated.length === 0, detail: { top, missing, violated } };
}

// ---------------------------------------------------------------- runtime deps

function recallNow(query, limit) {
  const res = spawnSync(process.execPath, [CLI, 'recall', query, '--json', '--limit', String(limit)], {
    encoding: 'utf8',
    env: EVAL_ENV,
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

async function loadJudge() {
  const mod = await import(pathToFileURL(DISTILL).href);
  return mod.judgeConclusion;
}

function readJsonl(file) {
  if (!fs.existsSync(file)) return [];
  return fs
    .readFileSync(file, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => {
      try {
        return JSON.parse(l);
      } catch {
        return null;
      }
    })
    .filter(Boolean);
}

function readState() {
  try {
    const j = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'));
    return { lastRunAt: j.lastRunAt || null, processed: Array.isArray(j.processed) ? j.processed : [] };
  } catch {
    return { lastRunAt: null, processed: [] };
  }
}

function stamp() {
  const now = new Date();
  const pad = (n, w = 2) => String(n).padStart(w, '0');
  return `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}-${pad(now.getMilliseconds(), 3)}`;
}

function listEndedSessions() {
  let names = [];
  try {
    names = fs.readdirSync(SESSIONS).filter((n) => n.endsWith('.json') && !n.startsWith('.'));
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    try {
      const s = JSON.parse(fs.readFileSync(path.join(SESSIONS, n), 'utf8'));
      if (s && s.status === 'ended' && s.id) out.push(s);
    } catch {
      /* skip corrupt session */
    }
  }
  out.sort((a, b) => String(a.endedAt || a.startedAt || '').localeCompare(String(b.endedAt || b.startedAt || '')));
  return out;
}

async function main() {
  const argv = new Set(process.argv.slice(2));
  const dryRun = argv.has('--dry-run');
  const asJson = argv.has('--json');
  const maxArg = [...argv].find((a) => a.startsWith('--max-add='));
  const maxAdd = maxArg ? Math.max(0, parseInt(maxArg.split('=')[1], 10) || 0) : 10;
  const maxPending = 20;

  const state = readState();
  const processed = new Set(state.processed);
  const sessions = listEndedSessions().filter((s) => !processed.has(s.id));

  const existingKeys = new Set([
    ...readJsonl(INCIDENTS).map(caseKey),
    ...readJsonl(PENDING).map(caseKey),
  ]);

  const candidates = [];
  for (const s of sessions) {
    for (const c of extractCandidates(s, readPageInfo)) {
      const key = caseKey(c);
      if (existingKeys.has(key)) continue;
      existingKeys.add(key);
      candidates.push({ ...c, sessionId: s.id });
    }
  }

  const judge = await loadJudge();
  const added = [];
  const pending = [];
  const skipped = [];
  const baseStamp = stamp();
  let seq = 0;

  for (const c of candidates) {
    let verdict;
    try {
      verdict = validateCandidate(c, { recall: recallNow, judge });
    } catch (e) {
      skipped.push({ kind: c.kind, query: c.query || c.text, reason: String(e.message || e) });
      continue;
    }
    const id = `inc-${baseStamp}-${String(++seq).padStart(3, '0')}`;
    const row = {
      id,
      kind: c.kind,
      date: new Date().toISOString(),
      note: c.note,
      source: c.source,
    };
    if (c.kind === 'gate') {
      row.text = c.text;
      row.expected = c.expected;
    } else {
      row.query = c.query;
      if (c.expect && c.expect.length) row.expect = c.expect;
      if (c.forbid && c.forbid.length) row.forbid = c.forbid;
      row.limit = RETRIEVAL_LIMIT;
    }
    if (verdict.pass) {
      if (added.length < maxAdd) added.push(row);
      else skipped.push({ kind: c.kind, query: c.query || c.text, reason: 'max-add reached' });
    } else {
      if (pending.length < maxPending) {
        pending.push({ ...row, pendingReason: '当前 recall/门控未通过，修复后再转正', observed: verdict.detail });
      } else {
        skipped.push({ kind: c.kind, query: c.query || c.text, reason: 'max-pending reached' });
      }
    }
  }

  if (!dryRun) {
    fs.mkdirSync(CASES, { recursive: true });
    if (added.length > 0) {
      fs.appendFileSync(INCIDENTS, added.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
      spawnSync(process.execPath, [path.join(HERE, 'kb_incident.mjs'), 'sync'], { encoding: 'utf8' });
    }
    if (pending.length > 0) {
      fs.appendFileSync(PENDING, pending.map((r) => JSON.stringify(r)).join('\n') + '\n', 'utf8');
    }
    fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true });
    const nextProcessed = [...state.processed, ...sessions.map((s) => s.id)].slice(-500);
    fs.writeFileSync(
      STATE_FILE,
      JSON.stringify({ lastRunAt: new Date().toISOString(), processed: nextProcessed }, null, 2) + '\n',
      'utf8',
    );
  }

  const summary = {
    ok: true,
    dryRun,
    sessionsScanned: sessions.length,
    candidates: candidates.length,
    added: added.length,
    pending: pending.length,
    skipped: skipped.length,
    addedIds: added.map((r) => r.id),
    pendingIds: pending.map((r) => r.id),
    addedItems: added.map((r) => ({ id: r.id, kind: r.kind, query: r.query || r.text, expect: r.expect, forbid: r.forbid })),
    pendingItems: pending.map((r) => ({ id: r.id, kind: r.kind, query: r.query || r.text, observed: r.observed })),
    skippedItems: skipped.slice(0, 20),
  };

  if (asJson) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(
      `kb_auto_incidents: scanned ${sessions.length} session(s), candidates ${candidates.length}, added ${added.length}, pending ${pending.length}, skipped ${skipped.length}${dryRun ? ' (dry-run)' : ''}`,
    );
    for (const r of added) console.log(`  + ${r.id} [${r.kind}] ${r.query || r.text} -> ${(r.expect || r.forbid || []).join(',')}`);
    for (const r of pending) console.log(`  ~ ${r.id} [${r.kind}] ${r.query || r.text} (pending)`);
  }
}

const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  main().catch((e) => {
    console.error(`kb_auto_incidents failed: ${e && e.stack ? e.stack : e}`);
    process.exit(1);
  });
}
