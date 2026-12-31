#!/usr/bin/env node
/**
 * kb_maintenance.mjs — 后台定时维护（Claude Agent SDK 修复 agent loop + 飞书通知）。
 *
 * 流程：
 *   1) 清理 kb/.kb/tmp 临时文件（绝不删除会话记录 / 对话记录 / 知识正文）
 *   2) 跑 kb_lint.py；若有 error，就用 Claude Agent SDK 起一个修复会话
 *      （Read/Write/Edit/Glob/Grep/Bash，提示词 tools/kb_fix_prompt.md），
 *      修完重新 lint，循环直到 errors=0 或达到轮次上限（默认 5 轮）
 *   3) 跑 kb_eval.mjs 回归评测
 *   4) 所有轮次结束后，只发一条飞书消息：完整运行过程 + 处理结果
 *
 * 配置：kb.feishu.local.json（或 env KB_FEISHU_WEBHOOK / KB_FEISHU_SECRET）
 * 结果写 kb/eval/results/maintenance-latest.json 并追加 maintenance.log。
 * 退出码：0 全部通过，1 有失败（lint / eval / agent）。
 * 调试参数：--no-agent 跳过 Agent 修复；--no-feishu 不发飞书；--max-rounds=N 覆盖轮次上限。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import https from 'node:https';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KB = path.resolve(HERE, '..');
const RESULTS = path.join(KB, 'eval', 'results');
const ENV = {
  ...process.env,
  KB_CONFIG: path.join(KB, 'kb.config.json'),
  KB_ROOT: path.join(KB, 'knowledge'),
  KB_DATA_DIR: path.join(KB, '.kb'),
};
const startedAt = new Date();
const ARGS = new Set(process.argv.slice(2));
const NO_AGENT = ARGS.has('--no-agent');
const NO_AUTO = ARGS.has('--no-auto');
const NO_FEISHU = ARGS.has('--no-feishu');
const MAX_ROUNDS_ARG = [...ARGS].find((a) => a.startsWith('--max-rounds='));
const MAX_ROUNDS = MAX_ROUNDS_ARG ? Math.max(1, parseInt(MAX_ROUNDS_ARG.split('=')[1], 10) || 5) : 5;

function run(cmd, args, opts = {}) {
  const t0 = Date.now();
  const r = spawnSync(cmd, args, { encoding: 'utf8', env: ENV, ...opts });
  return {
    ok: r.status === 0 && !r.error,
    status: r.status,
    durationMs: Date.now() - t0,
    stdout: r.stdout || '',
    stderr: r.stderr ? String(r.stderr).slice(0, 2000) : '',
    error: r.error ? String(r.error.message || r.error) : '',
  };
}

function py() {
  return process.platform === 'win32' ? { cmd: 'py', args: ['-3'] } : { cmd: 'python3', args: [] };
}

const defaultHealth = () => ({
  notes_checked: null,
  dead_links: 0,
  orphaned: 0,
  unfiled: 0,
  index_only: 0,
  dead_link_items: [],
  orphaned_paths: [],
  unfiled_paths: [],
  index_only_paths: [],
});

function runLint() {
  fs.mkdirSync(RESULTS, { recursive: true });
  const p = py();
  const r = run(p.cmd, [...p.args, '-X', 'utf8', path.join(HERE, 'kb_lint.py'), '--json']);
  let lint;
  try {
    lint = JSON.parse(r.stdout);
  } catch {
    lint = { errors: -1, warnings: -1, by_code: {}, issues: [], parseError: (r.stdout || r.stderr || '').slice(0, 500) };
  }
  if (!lint.health) lint.health = defaultHealth();
  return { run: r, lint };
}

// ---------------------------------------------------------------- cleanup
const cleanup = { tmpFilesRemoved: 0, errors: [] };

function rmRecursive(p) {
  fs.rmSync(p, { recursive: true, force: true });
}

const tmpDir = path.join(KB, '.kb', 'tmp');
if (fs.existsSync(tmpDir)) {
  for (const entry of fs.readdirSync(tmpDir)) {
    try {
      rmRecursive(path.join(tmpDir, entry));
      cleanup.tmpFilesRemoved++;
    } catch (e) {
      cleanup.errors.push(String(e.message || e));
    }
  }
}

// ---------------------------------------------------------------- agent (Claude Agent SDK)
function loadClaudeSettingsEnv() {
  const dirs = [process.env.CLAUDE_CONFIG_DIR, path.join(os.homedir(), '.claude')].filter(Boolean);
  const merged = {};
  for (const dir of dirs) {
    try {
      const file = path.join(dir, 'settings.json');
      if (!fs.existsSync(file)) continue;
      const cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (cfg && cfg.env && typeof cfg.env === 'object') Object.assign(merged, cfg.env);
    } catch {
      /* ignore malformed settings */
    }
  }
  return merged;
}

function formatLintForAgent(lint) {
  const errors = (lint.issues || []).filter((x) => x.level === 'error');
  const lines = [];
  lines.push(`当前 lint: errors=${lint.errors}, warnings=${lint.warnings}, by_code=${JSON.stringify(lint.by_code || {})}`);
  lines.push('errors:');
  if (errors.length === 0) lines.push('  (none)');
  for (const x of errors.slice(0, 40)) lines.push(`  - [${x.code}] ${x.path}: ${x.message}`);
  if (errors.length > 40) lines.push(`  - ... 其余 ${errors.length - 40} 条见 eval/results/lint.json`);
  return lines.join('\n');
}

async function runAgentFixRound(round, lint) {
  const t0 = Date.now();
  const promptFile = path.join(HERE, 'kb_fix_prompt.md');
  if (!fs.existsSync(promptFile)) {
    return { round, ok: false, durationMs: 0, toolCalls: 0, tools: [], transcript: [], conclusion: '', error: 'kb_fix_prompt.md missing' };
  }
  const systemPrompt = fs.readFileSync(promptFile, 'utf8');
  const prompt = [
    `第 ${round} 轮修复（最多 ${MAX_ROUNDS} 轮）。`,
    formatLintForAgent(lint),
    '',
    '请按系统提示直接修复以上 errors，修完运行 lint 与 eval 验证，然后输出结果。',
  ].join('\n');

  const transcript = [];
  const tools = [];
  const textParts = [];
  let resultInfo = null;
  let abortReason = null;
  let sessionId = null;

  try {
    const { query } = await import('@anthropic-ai/claude-agent-sdk');
    const env = { ...loadClaudeSettingsEnv(), ...process.env };
    const abortController = new AbortController();
    const timeout = setTimeout(() => {
      abortReason = 'agent timeout (8min)';
      abortController.abort();
    }, 8 * 60 * 1000);
    try {
      for await (const m of query({
        prompt,
        options: {
          cwd: KB,
          env,
          settingSources: [],
          tools: ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash'],
          allowedTools: ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash'],
          maxTurns: 40,
          maxBudgetUsd: 3.0,
          // Persist the full SDK session transcript so the repair loop can be
          // inspected afterwards: ~/.claude/projects/<slug>/<session_id>.jsonl
          // (here CLAUDE_CONFIG_DIR/projects/D--luoqing-proj-kb/).
          persistSession: true,
          systemPrompt: { type: 'custom', prompt: systemPrompt },
          abortController,
        },
      })) {
        if (m.type === 'system' && m.subtype === 'init') {
          sessionId = m.session_id || sessionId;
          transcript.push(`init: model=${m.model || '?'} tools=${(m.tools || []).join('/')} session=${sessionId || '?'}`);
        } else if (m.type === 'assistant') {
          for (const b of m.message?.content || []) {
            if (b.type === 'tool_use') {
              const input = b.input || {};
              const target = input.file_path || input.path || input.pattern || input.command || '';
              tools.push({ name: b.name, target: String(target).slice(0, 200) });
              transcript.push(`tool: ${b.name} ${String(target).slice(0, 200)}`);
            } else if (b.type === 'text' && b.text && b.text.trim()) {
              textParts.push(b.text.trim());
            }
          }
        } else if (m.type === 'result') {
          sessionId = m.session_id || sessionId;
          resultInfo = { subtype: m.subtype, numTurns: m.num_turns, totalCostUsd: m.total_cost_usd, isError: m.is_error, sessionId };
          if (typeof m.result === 'string' && m.result.trim() && textParts.length === 0) textParts.push(m.result.trim());
          transcript.push(`result: ${m.subtype} turns=${m.num_turns}`);
        }
      }
    } finally {
      clearTimeout(timeout);
    }
  } catch (e) {
    return {
      round,
      ok: false,
      durationMs: Date.now() - t0,
      toolCalls: tools.length,
      tools: tools.slice(0, 40),
      transcript: transcript.slice(-60),
      conclusion: textParts.join('\n').slice(-4000),
      sessionId,
      error: abortReason || String(e.message || e),
    };
  }

  const conclusion = textParts.join('\n').slice(-4000);
  const ok = Boolean(resultInfo && resultInfo.subtype === 'success' && !resultInfo.isError);
  return {
    round,
    ok,
    durationMs: Date.now() - t0,
    result: resultInfo,
    sessionId,
    toolCalls: tools.length,
    tools: tools.slice(0, 40),
    transcript: transcript.slice(-60),
    conclusion,
    ...(ok ? {} : { error: resultInfo ? `agent result ${resultInfo.subtype}` : 'agent produced no result' }),
  };
}

// ---------------------------------------------------------------- fix loop
const rounds = [];
let { run: lintRun, lint } = runLint();
const initialLint = { errors: lint.errors, warnings: lint.warnings, by_code: lint.by_code || {} };

if (!NO_AGENT) {
  for (let i = 1; i <= MAX_ROUNDS; i++) {
    if (lint.errors === 0) break;
    const r = await runAgentFixRound(i, lint);
    ({ run: lintRun, lint } = runLint());
    rounds.push({
      round: i,
      agent: {
        ok: r.ok,
        durationMs: r.durationMs,
        sessionId: r.sessionId || null,
        toolCalls: r.toolCalls,
        tools: r.tools,
        transcript: r.transcript,
        conclusion: r.conclusion,
        result: r.result,
        ...(r.error ? { error: r.error } : {}),
      },
      afterLint: { ok: lintRun.ok, errors: lint.errors, warnings: lint.warnings, by_code: lint.by_code || {} },
    });
    if (r.ok && lint.errors === 0) break;
  }
  // 若首轮前已经没有 error，也记录一条空轮次，便于报告里说明“无需修复”
  if (rounds.length === 0 && lint.errors !== 0) {
    rounds.push({ round: 0, agent: { ok: false, skipped: true, error: 'no round executed' }, afterLint: { ok: lintRun.ok, errors: lint.errors, warnings: lint.warnings, by_code: lint.by_code || {} } });
  }
}

const health = lint.health || defaultHealth();

// ---------------------------------------------------------------- auto eval cases
// 从上次维护以来新结束的会话里自动沉淀 eval 回归用例（通过的进 incidents.jsonl，
// 未通过的进 incidents.pending.jsonl 待人工确认），必须在 kb_eval 之前跑。
let autoIncidents = { ok: true, skipped: NO_AUTO, sessionsScanned: 0, candidates: 0, added: 0, pending: 0, skippedCount: 0 };
if (!NO_AUTO) {
  const autoRun = run(process.execPath, [path.join(HERE, 'kb_auto_incidents.mjs'), '--json']);
  try {
    const parsed = JSON.parse((autoRun.stdout || '').trim() || '{}');
    autoIncidents = {
      ok: autoRun.ok && parsed.ok !== false,
      skipped: false,
      sessionsScanned: parsed.sessionsScanned ?? 0,
      candidates: parsed.candidates ?? 0,
      added: parsed.added ?? 0,
      pending: parsed.pending ?? 0,
      skippedCount: parsed.skipped ?? 0,
      addedIds: parsed.addedIds || [],
      pendingIds: parsed.pendingIds || [],
      addedItems: parsed.addedItems || [],
      pendingItems: parsed.pendingItems || [],
    };
  } catch (e) {
    autoIncidents = { ...autoIncidents, ok: false, skipped: false, error: String((autoRun.stderr || autoRun.stdout || e.message || e)).slice(0, 500) };
  }
}

// ---------------------------------------------------------------- eval
const evalRun = run(process.execPath, [path.join(HERE, 'kb_eval.mjs')]);
let evalSummary = null;
try {
  evalSummary = JSON.parse(fs.readFileSync(path.join(RESULTS, 'latest.json'), 'utf8'));
} catch {
  /* leave null */
}

// ---------------------------------------------------------------- feishu notify
function loadFeishuConfig() {
  let cfg = {};
  const file = path.join(KB, 'kb.feishu.local.json');
  try {
    if (fs.existsSync(file)) cfg = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    /* ignore malformed file */
  }
  return {
    webhook: process.env.KB_FEISHU_WEBHOOK || cfg.webhook || '',
    secret: process.env.KB_FEISHU_SECRET || cfg.secret || '',
  };
}

function feishuSign(timestamp, secret) {
  const stringToSign = `${timestamp}\n${secret}`;
  return crypto.createHmac('sha256', stringToSign).update('').digest('base64');
}

function postJsonOnce(url, body, timeoutMs = 15000, addr = '') {
  return new Promise((resolve) => {
    const payload = JSON.stringify(body);
    const u = new URL(url);
    const req = https.request(
      {
        hostname: addr || u.hostname,
        port: u.port || 443,
        path: u.pathname + u.search,
        method: 'POST',
        ...(addr ? { servername: u.hostname } : {}),
        headers: {
          Host: u.hostname,
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Length': Buffer.byteLength(payload),
        },
        timeout: timeoutMs,
      },
      (res) => {
        let data = '';
        res.on('data', (chunk) => (data += chunk));
        res.on('end', () => resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, body: data.slice(0, 500) }));
      },
    );
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('error', (err) => {
      const detail = err && Array.isArray(err.errors) ? err.errors.map((e) => e.code || e.message).join(',') : '';
      resolve({ ok: false, status: 0, error: `${err.code || ''} ${err.message || err}${detail ? ' [' + detail + ']' : ''}`.trim() });
    });
    req.write(payload);
    req.end();
  });
}

function postJsonWithCurl(url, body, timeoutMs = 15000) {
  const tmp = path.join(os.tmpdir(), `kb-feishu-${process.pid}-${Date.now()}.json`);
  try {
    fs.writeFileSync(tmp, JSON.stringify(body), 'utf8');
    const curl = process.platform === 'win32' ? path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'curl.exe') : 'curl';
    const r = spawnSync(curl, ['-sS', '--max-time', String(Math.ceil(timeoutMs / 1000)), '-H', 'Content-Type: application/json', '--data-binary', `@${tmp}`, url], {
      encoding: 'utf8',
      timeout: timeoutMs + 5000,
    });
    const out = (r.stdout || '').trim();
    let parsed = null;
    try {
      parsed = JSON.parse(out);
    } catch {
      /* not json */
    }
    const ok = !r.error && r.status === 0 && parsed && parsed.code === 0;
    return { ok, status: ok ? 200 : r.status || 0, body: out.slice(0, 500), ...(ok ? {} : { error: r.error ? String(r.error.message || r.error) : out.slice(0, 300) }) };
  } finally {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {
      /* ignore */
    }
  }
}

async function postJson(url, body, timeoutMs = 15000, attempts = 4) {
  let last = { ok: false, status: 0, error: 'no attempt' };
  const u = new URL(url);
  let addrs = [];
  try {
    const dns = await import('node:dns/promises');
    addrs = (await dns.lookup(u.hostname, { all: true, family: 4 })).map((a) => a.address);
  } catch {
    addrs = [];
  }
  const targets = addrs.length ? addrs : [''];
  const errors = [];
  for (let i = 0; i < Math.min(attempts, targets.length); i++) {
    last = await postJsonOnce(url, body, timeoutMs, targets[i]);
    if (last.ok) return last;
    errors.push(`${targets[i] || u.hostname}: ${last.error || 'status ' + last.status}`);
    if (i < targets.length - 1) await new Promise((r) => setTimeout(r, 1500 * (i + 1)));
  }
  // 计划任务在非交互会话里 Node 有时无法直连外网；curl.exe 走另一个网络栈。
  const viaCurl = postJsonWithCurl(url, body, timeoutMs);
  if (viaCurl.ok) return viaCurl;
  errors.push(`curl: ${viaCurl.error || 'status ' + viaCurl.status}`);
  return { ...last, error: errors.join(' | ') };
}

function buildFeishuText(result) {
  const lines = [];
  const status = result.ok ? 'PASS' : 'FAIL';
  lines.push(`【kb 维护】${status} · ${result.runAt.replace('T', ' ').slice(0, 19)} UTC`);
  lines.push(`耗时 ${(result.durationMs / 1000).toFixed(1)}s`);
  lines.push('');
  lines.push('运行过程:');
  lines.push(`1. 清理 .kb/tmp: ${result.cleanup.tmpFilesRemoved} 个${result.cleanup.errors.length ? '，错误 ' + result.cleanup.errors.length : ''}`);
  lines.push(`2. 初始 kb_lint: errors=${result.initialLint.errors}, warnings=${result.initialLint.warnings}`);
  if (result.agent.skipped) {
    lines.push('3. Agent 修复: 已跳过（--no-agent）');
  } else if (result.rounds.length === 0) {
    lines.push('3. Agent 修复: 无需修复（初始 errors=0）');
  } else {
    lines.push(`3. Agent 修复: 共 ${result.rounds.length} 轮（上限 ${result.maxRounds}）`);
    for (const r of result.rounds) {
      lines.push(
        `   第 ${r.round} 轮: 工具调用=${r.agent.toolCalls || 0} 耗时=${((r.agent.durationMs || 0) / 1000).toFixed(1)}s -> errors=${r.afterLint.errors}${r.agent.error ? '（' + r.agent.error + '）' : ''}`,
      );
    }
  }
  lines.push(`4. 最终 kb_lint: ${result.lint.ok ? 'PASS' : 'FAIL'}（errors=${result.lint.errors}, warnings=${result.lint.warnings}）`);
  lines.push(
    `   健康检查: notes=${result.lint.health.notes_checked}, dead_links=${result.lint.health.dead_links}, orphaned=${result.lint.health.orphaned}, unfiled=${result.lint.health.unfiled}, index_only=${result.lint.health.index_only}`,
  );
  lines.push(
    `5. kb_eval: ${result.eval.ok ? 'PASS' : 'FAIL'}${
      result.eval.summary
        ? `（retrieval=${result.eval.summary.retrieval}, gate=${result.eval.summary.gate}, fragile=${result.eval.summary.fragile}）`
        : ''
    }`,
  );
  const ai = result.autoIncidents || {};
  if (ai.skipped) {
    lines.push('6. 自动沉淀 eval 用例: 已跳过（--no-auto）');
  } else if (!ai.ok) {
    lines.push(`6. 自动沉淀 eval 用例: 失败（${ai.error || 'unknown'}）`);
  } else {
    lines.push(`6. 自动沉淀 eval 用例: 扫描会话 ${ai.sessionsScanned || 0} 个，新增 ${ai.added || 0} 条，待确认 ${ai.pending || 0} 条（候选 ${ai.candidates || 0}）`);
    for (const x of (ai.addedItems || []).slice(0, 8)) lines.push(`   + [${x.kind}] ${String(x.query || '').slice(0, 60)} -> ${(x.expect || x.forbid || []).join(',')}`);
    for (const x of (ai.pendingItems || []).slice(0, 8)) lines.push(`   ~ [${x.kind}] ${String(x.query || '').slice(0, 60)}（待人工确认）`);
  }
  lines.push('');

  const finalErrors = result.lint.errors > 0 ? (lint.issues || []).filter((x) => x.level === 'error') : [];
  if (finalErrors.length) {
    lines.push(`剩余 lint errors（${finalErrors.length}）:`);
    for (const x of finalErrors.slice(0, 12)) lines.push(`- [${x.code}] ${x.path}: ${x.message}`);
    if (finalErrors.length > 12) lines.push(`- ... 其余 ${finalErrors.length - 12} 条见 eval/results/lint.json`);
    lines.push('');
  }
  if (result.agent.skipped || result.rounds.length === 0) {
    const unfiled = result.lint.health.unfiled_paths || [];
    if (unfiled.length) {
      lines.push(`未归档碎片（${unfiled.length}）:`);
      for (const x of unfiled.slice(0, 10)) lines.push(`- ${x}`);
      lines.push('');
    }
  }
  const conclusions = result.rounds.filter((r) => r.agent.conclusion && r.agent.conclusion.trim());
  if (conclusions.length) {
    lines.push('Agent 处理结论:');
    for (const r of conclusions) lines.push(`[第 ${r.round} 轮] ${r.agent.conclusion.trim().slice(0, 1500)}`);
  }
  return lines.join('\n').slice(0, 8000);
}

async function notifyFeishu(result) {
  if (NO_FEISHU) return { ok: true, skipped: true };
  const { webhook, secret } = loadFeishuConfig();
  if (!webhook) return { ok: false, skipped: false, error: 'webhook not configured' };
  const timestamp = String(Math.floor(Date.now() / 1000));
  const body = {
    msg_type: 'text',
    content: { text: buildFeishuText(result) },
  };
  if (secret) {
    body.timestamp = timestamp;
    body.sign = feishuSign(timestamp, secret);
  }
  return postJson(webhook, body);
}

const finishedAt = new Date();
const fixedByAgent = rounds.length === 0 ? !NO_AGENT : lint.errors === 0;
const result = {
  runAt: finishedAt.toISOString(),
  durationMs: finishedAt.getTime() - startedAt.getTime(),
  ok: lintRun.ok && evalRun.ok,
  maxRounds: MAX_ROUNDS,
  initialLint,
  lint: {
    ok: lintRun.ok,
    durationMs: lintRun.durationMs,
    errors: lint.errors,
    warnings: lint.warnings,
    by_code: lint.by_code || {},
    health: {
      notes_checked: health.notes_checked,
      dead_links: health.dead_links,
      orphaned: health.orphaned,
      unfiled: health.unfiled,
      index_only: health.index_only,
      orphaned_paths: health.orphaned_paths || [],
      unfiled_paths: health.unfiled_paths || [],
      index_only_paths: health.index_only_paths || [],
    },
  },
  eval: {
    ok: evalRun.ok,
    durationMs: evalRun.durationMs,
    summary: evalSummary
      ? {
          ok: evalSummary.ok,
          retrieval: `${evalSummary.retrieval?.passed}/${evalSummary.retrieval?.total}`,
          gate: `${evalSummary.gate?.passed}/${evalSummary.gate?.total}`,
          fragile: `${evalSummary.fragileSteps?.passed}/${evalSummary.fragileSteps?.total}`,
        }
      : null,
    output: evalRun.stdout.trim().split(/\r?\n/).slice(0, 5),
  },
  agent: {
    skipped: NO_AGENT,
    rounds: rounds.length,
    fixed: fixedByAgent,
  },
  rounds,
  autoIncidents,
  cleanup,
};
result.feishu = await notifyFeishu(result);

// Archive the full run (all agent rounds + transcripts + conclusions) so the
// next run cannot overwrite it. Personal data lives under eval/results/, which
// is gitignored.
const AGENT_RUNS_DIR = path.join(RESULTS, 'agent-runs');
const stamp = result.runAt.replace(/[:.]/g, '-');
const archivePath = path.join(AGENT_RUNS_DIR, `${stamp}.json`);
result.agentArchive = path.relative(KB, archivePath).split(path.sep).join('/');
try {
  fs.mkdirSync(AGENT_RUNS_DIR, { recursive: true });
  fs.writeFileSync(
    archivePath,
    JSON.stringify(
      {
        runAt: result.runAt,
        durationMs: result.durationMs,
        ok: result.ok,
        maxRounds: result.maxRounds,
        initialLint: result.initialLint,
        lint: result.lint,
        eval: result.eval,
        agent: result.agent,
        rounds: result.rounds,
        cleanup: result.cleanup,
        feishu: result.feishu,
      },
      null,
      2,
    ) + '\n',
    'utf8',
  );
} catch (e) {
  result.agentArchiveError = String(e.message || e);
}

const jsonPath = path.join(RESULTS, 'maintenance-latest.json');
fs.writeFileSync(jsonPath, JSON.stringify(result, null, 2) + '\n', 'utf8');
fs.appendFileSync(
  path.join(RESULTS, 'maintenance.log'),
  `${result.runAt} ${result.ok ? 'PASS' : 'FAIL'} init=${initialLint.errors}e rounds=${rounds.length} lint=${lint.errors}e/${lint.warnings}w dead=${health.dead_links} orphan=${health.orphaned} unfiled=${health.unfiled} eval=${evalRun.ok ? 'ok' : 'fail'} auto=+${autoIncidents.added || 0}/~${autoIncidents.pending || 0} feishu=${result.feishu.ok ? 'ok' : 'fail'} tmp=${cleanup.tmpFilesRemoved}\n`,
  'utf8',
);
console.log(
  JSON.stringify(
    {
      runAt: result.runAt,
      durationMs: result.durationMs,
      ok: result.ok,
      initialLint,
      lint: { errors: lint.errors, warnings: lint.warnings, health: result.lint.health },
      eval: { ok: evalRun.ok, summary: result.eval.summary },
      autoIncidents: {
        ok: autoIncidents.ok,
        skipped: autoIncidents.skipped,
        sessionsScanned: autoIncidents.sessionsScanned,
        added: autoIncidents.added,
        pending: autoIncidents.pending,
        addedIds: autoIncidents.addedIds,
        pendingIds: autoIncidents.pendingIds,
      },
      rounds: rounds.map((r) => ({
        round: r.round,
        agentOk: r.agent.ok,
        toolCalls: r.agent.toolCalls,
        afterErrors: r.afterLint.errors,
        sessionId: r.agent.sessionId,
        error: r.agent.error,
      })),
      feishu: result.feishu,
      agentArchive: result.agentArchive,
      ...(result.agentArchiveError ? { agentArchiveError: result.agentArchiveError } : {}),
    },
    null,
    2,
  ),
);
process.exit(result.ok ? 0 : 1);
