/**
 * Local embedding cache for hybrid recall.
 *
 * Storage: `<dataDir>/cache/embeddings.json` — one vector per page, keyed by KB
 * relative path, with (mtimeMs, size, hash) for incremental refresh. Vectors are
 * Float32 base64-encoded.
 *
 * Inference has two backends:
 *   - 'local'  : one-shot child process (`tools/embed_worker.mjs`), ~1s per call
 *                because the ONNX model is loaded every time.
 *   - 'daemon' : long-lived `tools/embed_daemon.mjs` on 127.0.0.1 (auto-started
 *                on first use), ~30-60ms per call. Sync HTTP is done with a
 *                worker_threads + Atomics.wait bridge because recall() is sync.
 *
 * Everything here degrades gracefully: any failure returns `{ ok: false }` and
 * the caller falls back to the lexical scorer.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { KbStore, IndexEntry } from './store.js';
import { writeAtomic } from './fsx.js';
import { collapseWhitespace } from './text.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.resolve(HERE, '..', '..', 'tools', 'embed_worker.mjs');
const DAEMON = path.resolve(HERE, '..', '..', 'tools', 'embed_daemon.mjs');
const CACHE_VERSION = 1;
const EMBED_TEXT_CHARS = 1500;
const BATCH = 32;
const DAEMON_IDLE_SECONDS = 1800;

export interface EmbeddingEntry {
  mtimeMs: number;
  size: number;
  hash: string;
  vec: string;
}

export interface EmbeddingCache {
  version: number;
  model: string;
  dim: number;
  builtAt: string;
  entries: Record<string, EmbeddingEntry>;
}

export interface EmbedStats {
  ok: boolean;
  embedded: number;
  reused: number;
  removed: number;
  dim: number;
  error?: string;
}

/** Text that represents a page for embedding — same fields the lexical scorer weights. */
export function pageEmbedText(entry: IndexEntry): string {
  const fm = entry.meta.frontmatter;
  return collapseWhitespace(
    [fm.title, fm.summary, fm.tags.join(' '), entry.meta.headings.join(' '), entry.meta.text.slice(0, EMBED_TEXT_CHARS)].join('\n'),
  );
}

export function hashText(text: string): string {
  return crypto.createHash('sha1').update(text).digest('hex').slice(0, 16);
}

export function decodeVec(b64: string): Float32Array {
  const buf = Buffer.from(b64, 'base64');
  return new Float32Array(buf.buffer, buf.byteOffset, Math.floor(buf.byteLength / 4));
}

export function encodeVec(vec: Float32Array): string {
  return Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength).toString('base64');
}

export function cosine(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i++) {
    const x = a[i]!;
    const y = b[i]!;
    dot += x * y;
    na += x * x;
    nb += y * y;
  }
  const denom = Math.sqrt(na) * Math.sqrt(nb);
  return denom > 0 ? dot / denom : 0;
}

/** Run the embedding worker once; returns decoded vectors or an error string. */
export function embedTexts(model: string, dtype: string, texts: string[]): { ok: true; dim: number; vectors: Float32Array[] } | { ok: false; error: string } {
  if (texts.length === 0) return { ok: true, dim: 0, vectors: [] };
  const r = spawnSync(process.execPath, [WORKER], {
    input: JSON.stringify({ model, dtype, texts }),
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
  });
  if (r.error) return { ok: false, error: String(r.error.message || r.error) };
  const out = (r.stdout || '').trim();
  let parsed: { ok?: boolean; dim?: number; vectors?: string[]; error?: string };
  try {
    parsed = JSON.parse(out);
  } catch {
    return { ok: false, error: `embed worker output not JSON: ${out.slice(0, 200)} ${(r.stderr || '').slice(0, 200)}` };
  }
  if (!parsed.ok || !Array.isArray(parsed.vectors)) return { ok: false, error: parsed.error || 'embed worker failed' };
  return { ok: true, dim: Number(parsed.dim) || 0, vectors: parsed.vectors.map(decodeVec) };
}

// ---------------------------------------------------------------- daemon backend

export interface DaemonState {
  port: number;
  pid: number;
  model: string;
  dtype: string;
  startedAt?: string;
}

export function daemonStateFile(store: KbStore): string {
  return path.join(store.cfg.dataDir, 'state', 'embed-daemon.json');
}

export function readDaemonState(store: KbStore): DaemonState | null {
  try {
    const parsed = JSON.parse(fs.readFileSync(daemonStateFile(store), 'utf8')) as DaemonState;
    if (!parsed || !Number.isFinite(parsed.port) || parsed.port <= 0) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Worker source for the synchronous HTTP bridge. Node has no sync HTTP client,
 * so a short-lived Worker does the async request and hands the result back over
 * a SharedArrayBuffer; the main thread blocks in Atomics.wait (~30-60ms total).
 */
const SYNC_HTTP_WORKER = `
const { workerData } = require('node:worker_threads');
const http = require('node:http');
const { port, path, method, body, shared } = workerData;
const ctrl = new Int32Array(shared, 0, 4);
const buf = new Uint8Array(shared, 16);
const done = (status, text) => {
  const b = Buffer.from(text, 'utf8');
  const n = Math.min(b.length, buf.length);
  buf.set(b.subarray(0, n));
  Atomics.store(ctrl, 0, status);
  Atomics.store(ctrl, 1, n);
  Atomics.store(ctrl, 2, 1);
  Atomics.notify(ctrl, 2);
};
const req = http.request({
  host: '127.0.0.1', port, path, method,
  headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body || '') },
}, (res) => {
  const chunks = [];
  res.on('data', (c) => chunks.push(c));
  res.on('end', () => done(res.statusCode || 0, Buffer.concat(chunks).toString('utf8')));
});
req.on('error', (e) => done(-1, String((e && e.message) || e)));
if (body) req.write(body);
req.end();
`;

export function syncHttp(
  port: number,
  pathName: string,
  method: 'GET' | 'POST',
  body?: string,
  timeoutMs = 8000,
): { status: number; body: string } | { error: string } {
  const shared = new SharedArrayBuffer(16 + 4 * 1024 * 1024);
  const ctrl = new Int32Array(shared, 0, 4);
  const data = new Uint8Array(shared, 16);
  const w = new Worker(SYNC_HTTP_WORKER, {
    eval: true,
    workerData: { port, path: pathName, method, body: body ?? '', shared },
  });
  w.unref();
  const waited = Atomics.wait(ctrl, 2, 0, timeoutMs);
  if (waited === 'timed-out') {
    void w.terminate();
    return { error: `timeout after ${timeoutMs}ms` };
  }
  const status = Atomics.load(ctrl, 0);
  const len = Atomics.load(ctrl, 1);
  const text = Buffer.from(data.subarray(0, len)).toString('utf8');
  void w.terminate();
  if (status < 0) return { error: text || 'request failed' };
  return { status, body: text };
}

function daemonHealthy(state: DaemonState): boolean {
  const r = syncHttp(state.port, '/health', 'GET', undefined, 2000);
  return 'status' in r && r.status === 200 && r.body.includes('"ok":true');
}

/**
 * Find or start the embedding daemon. Returns its port, or null when it cannot
 * be started (caller then falls back to the one-shot worker / lexical scorer).
 * Set KB_EMBED_NO_AUTOSTART=1 to only look for an already running daemon.
 */
export function ensureDaemon(store: KbStore): number | null {
  const model = store.cfg.embedModel;
  const dtype = store.cfg.embedDtype;
  const state = readDaemonState(store);
  if (state && state.model === model && state.dtype === dtype && daemonHealthy(state)) return state.port;
  if (process.env['KB_EMBED_NO_AUTOSTART'] === '1') return null;

  const file = daemonStateFile(store);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const child = spawn(
    process.execPath,
    [DAEMON, '--state', file, `--model=${model}`, `--dtype=${dtype}`, `--idle=${DAEMON_IDLE_SECONDS}`],
    { detached: true, stdio: 'ignore', cwd: path.dirname(path.dirname(file)) },
  );
  child.unref();
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    const st = readDaemonState(store);
    if (st && st.model === model && st.dtype === dtype && daemonHealthy(st)) return st.port;
    spawnSync(process.execPath, ['-e', 'setTimeout(()=>{},150)']);
  }
  return null;
}

export function stopDaemon(store: KbStore): boolean {
  const state = readDaemonState(store);
  if (!state) return false;
  try {
    process.kill(state.pid);
  } catch {
    /* already gone */
  }
  try {
    fs.unlinkSync(daemonStateFile(store));
  } catch {
    /* ignore */
  }
  return true;
}

/** Embed through the daemon; auto-starts it if needed. */
export function embedTextsDaemon(
  store: KbStore,
  texts: string[],
): { ok: true; dim: number; vectors: Float32Array[] } | { ok: false; error: string } {
  if (texts.length === 0) return { ok: true, dim: 0, vectors: [] };
  const port = ensureDaemon(store);
  if (port === null) return { ok: false, error: 'embed daemon unavailable' };
  const r = syncHttp(port, '/embed', 'POST', JSON.stringify({ texts }), 30_000);
  if ('error' in r) return { ok: false, error: r.error };
  if (r.status !== 200) return { ok: false, error: `daemon status ${r.status}: ${r.body.slice(0, 200)}` };
  let parsed: { ok?: boolean; dim?: number; vectors?: string[]; error?: string };
  try {
    parsed = JSON.parse(r.body);
  } catch {
    return { ok: false, error: `daemon output not JSON: ${r.body.slice(0, 200)}` };
  }
  if (!parsed.ok || !Array.isArray(parsed.vectors)) return { ok: false, error: parsed.error || 'daemon embed failed' };
  return { ok: true, dim: Number(parsed.dim) || 0, vectors: parsed.vectors.map(decodeVec) };
}

/** Embed with the configured backend: daemon when provider==='daemon', else one-shot worker. */
export function embedBatch(
  store: KbStore,
  texts: string[],
): { ok: true; dim: number; vectors: Float32Array[] } | { ok: false; error: string } {
  if (store.cfg.embedProvider === 'daemon') {
    const viaDaemon = embedTextsDaemon(store, texts);
    if (viaDaemon.ok) return viaDaemon;
    return embedTexts(store.cfg.embedModel, store.cfg.embedDtype, texts);
  }
  return embedTexts(store.cfg.embedModel, store.cfg.embedDtype, texts);
}

function readCache(file: string, model: string): EmbeddingCache | null {
  try {
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as EmbeddingCache;
    if (parsed.version !== CACHE_VERSION || parsed.model !== model || !parsed.entries) return null;
    return parsed;
  } catch {
    return null;
  }
}

/**
 * Bring the embedding cache up to date (incremental by mtime/size, hash-checked).
 * Pages in `memory/` and `_archive/` are skipped, matching recall().
 */
export function ensureEmbeddings(store: KbStore, opts: { force?: boolean; index?: ReturnType<KbStore['loadIndex']> } = {}): EmbedStats {
  const cfg = store.cfg;
  const model = cfg.embedModel;
  const file = store.paths.embeddingsFile;
  const index = opts.index ?? store.loadIndex();
  const memoryPrefix = store.memoryRelDir();
  const old = opts.force ? null : readCache(file, model);
  const entries: Record<string, EmbeddingEntry> = old ? { ...old.entries } : {};
  let dim = old?.dim ?? 0;
  let embedded = 0;
  let reused = 0;
  const toEmbed: Array<{ rel: string; mtimeMs: number; size: number; hash: string; text: string }> = [];
  const seen = new Set<string>();

  for (const entry of Object.values(index.entries)) {
    const rel = entry.path;
    if (rel.split('/').includes('_archive')) continue;
    if (rel === 'index.md' || rel.endsWith('/index.md')) continue; // folder indexes are navigational; lexical handles them
    if (memoryPrefix !== '' && (rel === memoryPrefix || rel.startsWith(memoryPrefix + '/'))) continue;
    seen.add(rel);
    const cached = entries[rel];
    if (cached && cached.mtimeMs === entry.meta.mtimeMs && cached.size === entry.meta.sizeBytes && cached.vec) {
      reused++;
      continue;
    }
    const text = pageEmbedText(entry);
    const hash = hashText(text);
    if (cached && cached.hash === hash && cached.vec) {
      // Content identical (e.g. only formatting changed): refresh metadata only.
      entries[rel] = { ...cached, mtimeMs: entry.meta.mtimeMs, size: entry.meta.sizeBytes };
      reused++;
      continue;
    }
    toEmbed.push({ rel, mtimeMs: entry.meta.mtimeMs, size: entry.meta.sizeBytes, hash, text });
  }

  let removed = 0;
  for (const rel of Object.keys(entries)) {
    if (!seen.has(rel)) {
      delete entries[rel];
      removed++;
    }
  }

  for (let i = 0; i < toEmbed.length; i += BATCH) {
    const batch = toEmbed.slice(i, i + BATCH);
    const res = embedBatch(store, batch.map((b) => b.text));
    if (!res.ok) return { ok: false, embedded, reused, removed, dim, error: res.error };
    dim = res.dim;
    batch.forEach((b, j) => {
      entries[b.rel] = { mtimeMs: b.mtimeMs, size: b.size, hash: b.hash, vec: encodeVec(res.vectors[j]!) };
    });
    embedded += batch.length;
  }

  if (embedded > 0 || removed > 0 || !old) {
    const cache: EmbeddingCache = { version: CACHE_VERSION, model, dim, builtAt: new Date().toISOString(), entries };
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      writeAtomic(file, JSON.stringify(cache), path.join(store.cfg.dataDir, 'tmp'));
    } catch (e) {
      return { ok: false, embedded, reused, removed, dim, error: String((e as Error).message || e) };
    }
  }
  return { ok: true, embedded, reused, removed, dim };
}

/** Load the current embedding cache (read-only; returns null if absent/stale model). */
export function loadEmbeddings(store: KbStore): EmbeddingCache | null {
  return readCache(store.paths.embeddingsFile, store.cfg.embedModel);
}
