#!/usr/bin/env node
/**
 * kb_maintenance.mjs — 后台定时维护（不依赖 Claude Code 会话）。
 *
 * 做三件事：
 *   1) 运行 kb_lint.py（词表 / 结构 / 断链 / 近重复）
 *   2) 运行 kb_eval.mjs（检索 + 门控 + lint + 脆弱步骤）
 *   3) 清理 kb/.kb 下的临时文件、超过 30 天的已结束会话；不修改知识正文
 *
 * 结果写 eval/results/maintenance-latest.json 并追加 maintenance.log。
 * 退出码：0 全部通过，1 有失败。
 */
import fs from 'node:fs';
import path from 'node:path';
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

function run(cmd, args, opts = {}) {
  const r = spawnSync(cmd, args, { encoding: 'utf8', env: ENV, ...opts });
  return {
    ok: r.status === 0 && !r.error,
    status: r.status,
    stdout: r.stdout || '',
    stderr: r.stderr ? String(r.stderr).slice(0, 2000) : '',
    error: r.error ? String(r.error.message || r.error) : '',
  };
}

function py() {
  return process.platform === 'win32' ? { cmd: 'py', args: ['-3'] } : { cmd: 'python3', args: [] };
}

// ---------------------------------------------------------------- cleanup
const cleanup = { tmpFilesRemoved: 0, oldSessionsRemoved: 0, errors: [] };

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

const sessionsDir = path.join(KB, '.kb', 'sessions');
const cutoff = Date.now() - 30 * 24 * 60 * 60 * 1000;
if (fs.existsSync(sessionsDir)) {
  for (const name of fs.readdirSync(sessionsDir)) {
    if (name === '.active.json' || !name.endsWith('.json')) continue;
    const file = path.join(sessionsDir, name);
    try {
      const s = JSON.parse(fs.readFileSync(file, 'utf8'));
      const ended = s.status === 'ended' && s.endedAt ? Date.parse(s.endedAt) : NaN;
      if (Number.isFinite(ended) && ended < cutoff) {
        fs.unlinkSync(file);
        cleanup.oldSessionsRemoved++;
      }
    } catch (e) {
      cleanup.errors.push(`${name}: ${String(e.message || e)}`);
    }
  }
}

// ---------------------------------------------------------------- lint
fs.mkdirSync(RESULTS, { recursive: true });
const p = py();
const lintRun = run(p.cmd, [...p.args, '-X', 'utf8', path.join(HERE, 'kb_lint.py'), '--json']);
let lint = { errors: -1, warnings: -1, by_code: {} };
try {
  lint = JSON.parse(lintRun.stdout);
} catch {
  lint = { errors: -1, warnings: -1, by_code: {}, parseError: (lintRun.stdout || lintRun.stderr || '').slice(0, 500) };
}

// ---------------------------------------------------------------- eval
const evalRun = run(process.execPath, [path.join(HERE, 'kb_eval.mjs')]);
let evalSummary = null;
try {
  evalSummary = JSON.parse(fs.readFileSync(path.join(RESULTS, 'latest.json'), 'utf8'));
} catch {
  /* leave null */
}

const finishedAt = new Date();
const result = {
  runAt: finishedAt.toISOString(),
  durationMs: finishedAt.getTime() - startedAt.getTime(),
  ok: lintRun.ok && evalRun.ok,
  lint: { ok: lintRun.ok, errors: lint.errors, warnings: lint.warnings, by_code: lint.by_code || {} },
  eval: {
    ok: evalRun.ok,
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
  cleanup,
};
const jsonPath = path.join(RESULTS, 'maintenance-latest.json');
fs.writeFileSync(jsonPath, JSON.stringify(result, null, 2) + '\n', 'utf8');
fs.appendFileSync(
  path.join(RESULTS, 'maintenance.log'),
  `${result.runAt} ${result.ok ? 'PASS' : 'FAIL'} lint=${lint.errors}e/${lint.warnings}w eval=${evalRun.ok ? 'ok' : 'fail'} tmp=${cleanup.tmpFilesRemoved} oldSessions=${cleanup.oldSessionsRemoved}\n`,
  'utf8',
);
console.log(JSON.stringify(result, null, 2));
process.exit(result.ok ? 0 : 1);
