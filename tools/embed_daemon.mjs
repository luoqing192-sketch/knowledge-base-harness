#!/usr/bin/env node
/**
 * embed_daemon.mjs — 常驻本地 embedding 服务。
 *
 * 启动时用 transformers.js 加载一次 ONNX 模型（默认 Xenova/bge-small-zh-v1.5 q8），
 * 之后在 127.0.0.1 的随机端口上提供：
 *   GET  /health   → { ok: true, model, dtype, pid }
 *   POST /embed    → 请求 { texts: [...] }，响应 { ok, dim, vectors: [base64 float32] }
 *
 * 端口/pid 写到 --state 指定的文件（默认 .kb/state/embed-daemon.json），
 * 调用方（src/core/embed.ts）据此发现并复用；闲置 --idle 秒（默认 1800）后自动退出。
 *
 * 用法：
 *   node tools/embed_daemon.mjs --state <file> [--model=...] [--dtype=q8] [--idle=1800]
 *   node tools/embed_daemon.mjs --state <file> --stop     # 停掉已运行的 daemon
 */
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';

const args = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (!a.startsWith('--')) continue;
  const eq = a.indexOf('=');
  if (eq !== -1) {
    args[a.slice(2, eq)] = a.slice(eq + 1);
  } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
    args[a.slice(2)] = argv[++i];
  } else {
    args[a.slice(2)] = true;
  }
}
const stateFile = args.state ? String(args.state) : '';
const model = String(args.model || 'Xenova/bge-small-zh-v1.5');
const dtype = String(args.dtype || 'q8');
const idleMs = Math.max(0, Number(args.idle ?? 1800)) * 1000;

function removeState() {
  try {
    if (stateFile) fs.unlinkSync(stateFile);
  } catch {
    /* ignore */
  }
}

if (args.stop) {
  let pid = 0;
  try {
    pid = Number(JSON.parse(fs.readFileSync(stateFile, 'utf8')).pid) || 0;
  } catch {
    /* no state */
  }
  if (pid > 0) {
    try {
      process.kill(pid);
    } catch {
      /* already gone */
    }
  }
  removeState();
  console.log(pid > 0 ? `stopped embed daemon pid=${pid}` : 'embed daemon not running');
  process.exit(0);
}

const { pipeline } = await import('@huggingface/transformers');
const extractor = await pipeline('feature-extraction', model, { dtype });

let idleTimer = null;
function touchIdle() {
  if (idleMs <= 0) return;
  if (idleTimer) clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    removeState();
    server.close();
    process.exit(0);
  }, idleMs);
  idleTimer.unref?.();
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (c) => {
      data += c;
      if (data.length > 32 * 1024 * 1024) reject(new Error('body too large'));
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

const server = http.createServer(async (req, res) => {
  touchIdle();
  const json = (status, obj) => {
    const body = JSON.stringify(obj);
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  };
  try {
    if (req.method === 'GET' && req.url === '/health') {
      return json(200, { ok: true, model, dtype, pid: process.pid });
    }
    if (req.method === 'POST' && req.url === '/embed') {
      const raw = await readBody(req);
      const reqBody = JSON.parse(raw || '{}');
      const texts = Array.isArray(reqBody.texts) ? reqBody.texts.map(String) : [];
      if (texts.length === 0) return json(200, { ok: true, dim: 0, vectors: [] });
      const out = await extractor(texts, { pooling: 'cls', normalize: true });
      const dim = out.dims[out.dims.length - 1];
      const data = out.data;
      const vectors = [];
      for (let i = 0; i < texts.length; i++) {
        const slice = data.slice(i * dim, (i + 1) * dim);
        vectors.push(Buffer.from(slice.buffer, slice.byteOffset, slice.byteLength).toString('base64'));
      }
      return json(200, { ok: true, dim, vectors });
    }
    json(404, { ok: false, error: 'not found' });
  } catch (e) {
    json(500, { ok: false, error: String(e && e.message ? e.message : e).slice(0, 500) });
  }
});

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  if (stateFile) {
    fs.mkdirSync(path.dirname(stateFile), { recursive: true });
    fs.writeFileSync(
      stateFile,
      JSON.stringify({ port, pid: process.pid, model, dtype, startedAt: new Date().toISOString() }, null, 2) + '\n',
      'utf8',
    );
  }
  touchIdle();
});

for (const sig of ['SIGINT', 'SIGTERM']) {
  process.on(sig, () => {
    removeState();
    server.close();
    process.exit(0);
  });
}
process.on('exit', removeState);
