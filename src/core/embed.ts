/**
 * Local embedding cache for hybrid recall.
 *
 * Storage: `<dataDir>/cache/embeddings.json` — one vector per page, keyed by KB
 * relative path, with (mtimeMs, size, hash) for incremental refresh. Vectors are
 * Float32 base64-encoded. Inference runs in `tools/embed_worker.mjs` (a child
 * process, because transformers.js is async and recall() is synchronous).
 *
 * Everything here degrades gracefully: any failure returns `{ ok: false }` and
 * the caller falls back to the lexical scorer.
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import type { KbStore, IndexEntry } from './store.js';
import { writeAtomic } from './fsx.js';
import { collapseWhitespace } from './text.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const WORKER = path.resolve(HERE, '..', '..', 'tools', 'embed_worker.mjs');
const CACHE_VERSION = 1;
const EMBED_TEXT_CHARS = 1500;
const BATCH = 32;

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
export function ensureEmbeddings(store: KbStore, opts: { force?: boolean } = {}): EmbedStats {
  const cfg = store.cfg;
  const model = cfg.embedModel;
  const file = store.paths.embeddingsFile;
  const index = store.loadIndex();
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
    const res = embedTexts(model, cfg.embedDtype, batch.map((b) => b.text));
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
