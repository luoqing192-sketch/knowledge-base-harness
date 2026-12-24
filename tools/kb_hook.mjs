#!/usr/bin/env node
// Hook wrapper: runs the kb/ engine with kb/ as its wiki,
// whatever the session cwd is (workspace root, wes/, a worktree, ...).
// A hook must never break the user's session: any spawn error exits 0 silently.
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KB = path.resolve(HERE, '..');
const WS = path.resolve(KB, '..');
const cli = process.env.KB_HARNESS_CLI || path.join(KB, 'dist', 'cli.js');
const harness = process.argv[2] || 'claude-code';
const event = process.argv[3] || 'stop';

const res = spawnSync(process.execPath, [cli, 'hook', harness, event], {
  stdio: 'inherit',
  env: {
    ...process.env,
    KB_CONFIG: path.join(KB, 'kb.config.json'),
    KB_ROOT: path.join(KB, 'knowledge'),
    KB_DATA_DIR: path.join(KB, '.kb'),
  },
});
if (res.error) process.exit(0);
process.exit(res.status ?? 0);
