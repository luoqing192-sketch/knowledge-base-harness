#!/usr/bin/env node
/**
 * kb_task_status.mjs — 查看后台维护定时任务状态和最近一次运行结果。
 * 任务名可用 KB_TASK_NAME 覆盖，默认 PersonalKB-Maintenance。
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KB = path.resolve(HERE, '..');
const TASK = process.env.KB_TASK_NAME || 'PersonalKB-Maintenance';

function tail(file, n = 8) {
  try {
    const lines = fs.readFileSync(file, 'utf8').trim().split(/\r?\n/);
    return lines.slice(-n).join('\n');
  } catch {
    return '(none)';
  }
}

console.log(`KB root: ${KB}`);
console.log(`Scheduled task: ${TASK}`);
if (process.platform === 'win32') {
  const script = `$t=Get-ScheduledTask -TaskName '${TASK}' -ErrorAction SilentlyContinue; if(-not $t){ '{"found":false}' } else { $i=Get-ScheduledTaskInfo -TaskName '${TASK}'; $a=$t.Actions | Select-Object -First 1; $lr=if($i.LastRunTime -and $i.LastRunTime.Year -gt 2000){$i.LastRunTime.ToString('yyyy-MM-dd HH:mm:ss')}else{'-'}; $nr=if($i.NextRunTime -and $i.NextRunTime.Year -gt 2000){$i.NextRunTime.ToString('yyyy-MM-dd HH:mm:ss')}else{'-'}; [pscustomobject]@{found=$true; task=$t.TaskName; state=$t.State.ToString(); lastRun=$lr; lastResult=$i.LastTaskResult; nextRun=$nr; execute=$a.Execute; arguments=$a.Arguments} | ConvertTo-Json -Compress }`;
  const r = spawnSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8' });
  let info = null;
  try { info = JSON.parse((r.stdout || '').trim()); } catch { /* ignore */ }
  if (info && info.found) {
    console.log(`state: ${info.state}`);
    console.log(`lastRun: ${info.lastRun}  lastResult: ${info.lastResult}`);
    console.log(`nextRun: ${info.nextRun}`);
    console.log(`action: ${info.execute} ${info.arguments || ''}`);
  } else {
    console.log('(task not found or query failed)');
    if (r.stderr) console.log(r.stderr.trim().slice(0, 400));
  }
} else {
  console.log('(non-Windows: check cron/systemd separately)');
}

const latest = path.join(KB, 'eval', 'results', 'maintenance-latest.json');
console.log('\nLatest maintenance report:');
try {
  const j = JSON.parse(fs.readFileSync(latest, 'utf8'));
  console.log(`  runAt=${j.runAt} ok=${j.ok} duration=${j.durationMs}ms`);
  console.log(`  lint=${j.lint?.errors} errors/${j.lint?.warnings} warnings; eval=${j.eval?.summary ? JSON.stringify(j.eval.summary) : 'n/a'}`);
  if (j.lint?.health) {
    const h = j.lint.health;
    console.log(`  health: notes=${h.notes_checked} dead_links=${h.dead_links} orphaned=${h.orphaned} unfiled=${h.unfiled} index_only=${h.index_only}`);
  }
  if (j.agent) {
    console.log(`  agent: skipped=${Boolean(j.agent.skipped)} rounds=${j.agent.rounds ?? (j.rounds || []).length} fixed=${j.agent.fixed}`);
    if (j.agentArchive) console.log(`  agent archive: ${j.agentArchive}`);
    for (const r of j.rounds || []) {
      console.log(
        `    round ${r.round}: tools=${r.agent?.toolCalls || 0} afterErrors=${r.afterLint?.errors}${r.agent?.sessionId ? ' session=' + r.agent.sessionId : ''}${r.agent?.error ? ' (' + r.agent.error + ')' : ''}`,
      );
      if (r.agent?.conclusion) console.log('      ' + r.agent.conclusion.split(/\r?\n/).slice(0, 4).join('\n      '));
    }
  }
  if (j.feishu) console.log(`  feishu=${j.feishu.ok ? 'ok' : 'fail'}${j.feishu.skipped ? ' (skipped)' : ''}${j.feishu.error ? ' (' + j.feishu.error + ')' : ''}`);
  console.log(`  cleanup=${JSON.stringify(j.cleanup || {})}`);
} catch {
  console.log('  (no maintenance-latest.json yet)');
}
console.log('\nRecent maintenance.log:');
console.log(tail(path.join(KB, 'eval', 'results', 'maintenance.log')));
