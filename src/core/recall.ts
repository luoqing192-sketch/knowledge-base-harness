import path from 'node:path';
import { type RecallHit, type RecallOptions } from './types.js';
import { KbStore, type KbIndex } from './store.js';
import { bigramContainment, collapseWhitespace, tokenize, truncate } from './text.js';
import { bulletText } from './markdown.js';
import { matchAnyGlob, matchGlob } from './glob.js';
import { ensureEmbeddings, loadEmbeddings, embedBatch, cosine, decodeVec } from './embed.js';

const SNIPPET_MAX = 220;

interface Scored {
  rel: string;
  score: number;
  snippets: string[];
}

/**
 * Recall dispatcher: picks the scorer from the call override, then config.
 */
export function recall(store: KbStore, query: string, opts: RecallOptions = {}): RecallHit[] {
  const scorer = opts.scorer ?? store.cfg.recallScorer ?? 'lexical';
  if (scorer === 'hybrid') return recallHybrid(store, query, opts);
  return scorer === 'bm25' ? recallBm25(store, query, opts) : recallLexical(store, query, opts);
}

/**
 * Hybrid recall: lexical score (dominant, preserves exact-token matching) plus a
 * weighted cosine-similarity term from the local embedding cache. Any embedding
 * failure falls back to the lexical scorer.
 */
export function recallHybrid(store: KbStore, query: string, opts: RecallOptions = {}): RecallHit[] {
  if (store.cfg.embedProvider !== 'local' && store.cfg.embedProvider !== 'daemon') return recallLexical(store, query, opts);
  const q = collapseWhitespace(query);
  if (q.trim().length === 0) return [];
  const limit = opts.limit ?? 6;
  const minScore = opts.minScore ?? 0.01;
  const index = store.loadIndex();
  const qtokens = uniqueTokens(q);
  if (qtokens.length === 0) return [];

  // Lexical hits keep the caller's normal threshold/ranking (a low floor would let
  // folder index pages accumulate parent-boost from hundreds of weak children).
  // Vector-only candidates are added below from the embedding cache.
  const lexHits = recallLexical(store, query, { ...opts, limit: 50 });
  const lexScore = new Map(lexHits.map((h) => [h.path, h.score]));

  const stats = ensureEmbeddings(store, { index });
  const cache = stats.ok ? loadEmbeddings(store) : null;
  if (!cache) return recallLexical(store, query, opts);
  const qr = embedBatch(store, [q]);
  if (!qr.ok || qr.vectors.length === 0) return recallLexical(store, query, opts);
  const qvec = qr.vectors[0]!;

  const weight = store.cfg.embedWeight;
  const minSim = store.cfg.embedMinSimilarity;
  const vecScore = new Map<string, number>();
  for (const [rel, e] of Object.entries(cache.entries)) {
    if (!index.entries[rel]) continue;
    const cos = cosine(qvec, decodeVec(e.vec));
    if (cos < minSim) continue;
    vecScore.set(rel, weight * cos * 10);
  }

  const scored: Scored[] = [];
  for (const rel of new Set<string>([...lexScore.keys(), ...vecScore.keys()])) {
    const entry = index.entries[rel];
    if (!entry) continue;
    const isIndex = path.posix.basename(rel) === 'index.md';
    if (isIndex && opts.includeIndex === false) continue;
    const ls = lexScore.get(rel) ?? 0;
    const vs = vecScore.get(rel) ?? 0;
    const score = ls + vs;
    if (score < minScore) continue;
    scored.push({ rel, score, snippets: extractSnippets(entry.meta.text, qtokens) });
  }

  const boosted = new Map<string, number>();
  for (const s of scored) boosted.set(s.rel, s.score);
  for (const s of scored) {
    const parentDir = path.posix.dirname(s.rel);
    const parentIndex = parentDir === '.' ? 'index.md' : `${parentDir}/index.md`;
    if (boosted.has(parentIndex)) boosted.set(parentIndex, boosted.get(parentIndex)! + s.score * 0.12);
  }

  return scored
    .map((s) => {
      const entry = index.entries[s.rel]!;
      return {
        path: s.rel,
        title: entry.meta.frontmatter.title,
        summary: entry.meta.frontmatter.summary,
        tags: entry.meta.frontmatter.tags,
        score: round(boosted.get(s.rel) ?? s.score),
        snippets: s.snippets,
        isIndex: path.posix.basename(s.rel) === 'index.md',
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);
}

/**
 * Lexical recall over the wiki tree.
 *
 * Scoring is intentionally boring and explainable: title/summary/tag hits
 * dominate, body hits add, a shallow-page bias keeps hub pages reachable, and
 * folder structure gives the parent a small boost so the tree stays coherent.
 */
export function recallLexical(store: KbStore, query: string, opts: RecallOptions = {}): RecallHit[] {
  const q = collapseWhitespace(query);
  if (q.trim().length === 0) return [];
  const limit = opts.limit ?? 6;
  const minScore = opts.minScore ?? 0.01;
  const index = store.loadIndex();
  const qtokens = uniqueTokens(q);
  if (qtokens.length === 0) return [];
  const memoryPrefix = store.memoryRelDir();

  // Document frequency over the whole wiki so rare tokens (error codes, commit-like
  // numbers, product codes) outrank common wording like "容器" / "返回".
  const entries = Object.values(index.entries);
  const hayCache = new Map<string, string>();
  const hayOf = (rel: string, meta: (typeof entries)[number]['meta']): string => {
    let h = hayCache.get(rel);
    if (h === undefined) {
      h = `${meta.frontmatter.title} ${meta.frontmatter.summary} ${meta.frontmatter.tags.join(' ')} ${meta.text}`.toLowerCase();
      hayCache.set(rel, h);
    }
    return h;
  };
  const df = new Map<string, number>();
  for (const t of qtokens) {
    let c = 0;
    for (const entry of entries) {
      if (hayOf(entry.path, entry.meta).includes(t)) c++;
    }
    df.set(t, c);
  }
  const rareLimit = Math.max(3, Math.ceil(entries.length * 0.02));

  const scored: Scored[] = [];
  for (const entry of Object.values(index.entries)) {
    const rel = entry.path;
    const isIndex = path.posix.basename(rel) === 'index.md';
    const inArchive = rel.split('/').includes('_archive');
    if (inArchive && !opts.includeArchive) continue;
    if (isIndex && opts.includeIndex === false) continue;
    // Memory pages are injected into every prompt already; recalling them would
    // spend context twice on the same text.
    if (memoryPrefix !== '' && (rel === memoryPrefix || rel.startsWith(memoryPrefix + '/'))) continue;

    const meta = entry.meta;
    const titleScore = bigramContainment(q, meta.frontmatter.title) * 3.0;
    const summaryScore = bigramContainment(q, meta.frontmatter.summary) * 1.8;
    const tagScore = tagOverlap(qtokens, meta.frontmatter.tags) * 1.5;
    const headingScore = bigramContainment(q, meta.headings.join(' ')) * 1.2;
    const bodyScore = bigramContainment(q, meta.text) * 1.0;
    const exactBoost = meta.frontmatter.title.toLowerCase().includes(q.toLowerCase()) ? 2.0 : 0;
    const depthPenalty = Math.min(meta.frontmatter.level, 5) * 0.05;
    const indexPenalty = isIndex ? 0.25 : 0;

    let rareBoost = 0;
    const hay = hayOf(rel, meta);
    for (const t of qtokens) {
      // Only code-like tokens (must contain a digit) get the rarity boost; plain
      // English words stay on the normal lexical scale so existing routing is stable.
      if (!/^(?=.*\d)[a-z0-9_.\-]{3,}$/.test(t)) continue;
      const count = df.get(t) ?? 0;
      if (count === 0 || count > rareLimit) continue;
      if (hay.includes(t)) rareBoost += 3.0;
    }

    const score =
      titleScore + summaryScore + tagScore + headingScore + bodyScore + exactBoost + rareBoost -
      depthPenalty - indexPenalty;

    if (score < minScore) continue;
    scored.push({ rel, score, snippets: extractSnippets(meta.text, qtokens) });
  }

  // A folder that scored well lifts its own index page a little.
  const boosted = new Map<string, number>();
  for (const s of scored) boosted.set(s.rel, s.score);
  for (const s of scored) {
    const parentDir = path.posix.dirname(s.rel);
    const parentIndex = parentDir === '.' ? 'index.md' : `${parentDir}/index.md`;
    if (boosted.has(parentIndex)) {
      boosted.set(parentIndex, boosted.get(parentIndex)! + s.score * 0.12);
    }
  }

  const hits: RecallHit[] = scored
    .map((s) => {
      const entry = index.entries[s.rel]!;
      return {
        path: s.rel,
        title: entry.meta.frontmatter.title,
        summary: entry.meta.frontmatter.summary,
        tags: entry.meta.frontmatter.tags,
        score: round(boosted.get(s.rel) ?? s.score),
        snippets: s.snippets,
        isIndex: path.posix.basename(s.rel) === 'index.md',
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  return hits;
}

/**
 * BM25 recall over the wiki tree (Okapi BM25, k1=1.2, b=0.75).
 *
 * Same field weights as the lexical scorer (title/summary/tags/headings/body),
 * but term weighting uses corpus-wide IDF and tf saturation + length
 * normalisation instead of raw bigram containment. Chinese is tokenised with
 * the shared bigram+unigram tokenizer, so no external segmenter is needed.
 */
export function recallBm25(store: KbStore, query: string, opts: RecallOptions = {}): RecallHit[] {
  const q = collapseWhitespace(query);
  if (q.trim().length === 0) return [];
  const limit = opts.limit ?? 6;
  const minScore = opts.minScore ?? 0.01;
  const index = store.loadIndex();
  const qtokens = [...new Set(bm25Tokens(q))];
  if (qtokens.length === 0) return [];
  const memoryPrefix = store.memoryRelDir();
  const k1 = 1.2;
  const b = 0.75;

  const FIELD_WEIGHTS: Array<[string, number]> = [
    ['title', 3.0],
    ['summary', 1.8],
    ['tags', 1.5],
    ['headings', 1.2],
    ['body', 1.0],
  ];

  interface Doc {
    rel: string;
    isIndex: boolean;
    title: string;
    text: string;
    tfs: Array<Map<string, number>>;
    lens: number[];
  }

  const docs: Doc[] = [];
  for (const entry of Object.values(index.entries)) {
    const rel = entry.path;
    const isIndex = path.posix.basename(rel) === 'index.md';
    const inArchive = rel.split('/').includes('_archive');
    if (inArchive && !opts.includeArchive) continue;
    if (isIndex && opts.includeIndex === false) continue;
    if (memoryPrefix !== '' && (rel === memoryPrefix || rel.startsWith(memoryPrefix + '/'))) continue;
    const meta = entry.meta;
    const fieldTexts: Record<string, string> = {
      title: meta.frontmatter.title,
      summary: meta.frontmatter.summary,
      tags: meta.frontmatter.tags.join(' '),
      headings: meta.headings.join(' '),
      body: meta.text,
    };
    const tfs: Array<Map<string, number>> = [];
    const lens: number[] = [];
    for (const [name] of FIELD_WEIGHTS) {
      const toks = bm25Tokens(fieldTexts[name] ?? '');
      const tf = new Map<string, number>();
      for (const t of toks) tf.set(t, (tf.get(t) ?? 0) + 1);
      tfs.push(tf);
      lens.push(toks.length);
    }
    docs.push({ rel, isIndex, title: meta.frontmatter.title, text: meta.text, tfs, lens });
  }
  if (docs.length === 0) return [];

  const N = docs.length;
  const avgLens: number[] = FIELD_WEIGHTS.map((_, fi) => {
    let sum = 0;
    for (const d of docs) sum += d.lens[fi]!;
    return Math.max(1, sum / N);
  });

  // Document frequency per query token across all fields (a token present in any
  // field counts as a document hit).
  const df = new Map<string, number>();
  for (const t of qtokens) {
    let c = 0;
    for (const d of docs) {
      if (d.tfs.some((tf) => tf.has(t))) c++;
    }
    df.set(t, c);
  }

  const scored: Scored[] = [];
  for (const d of docs) {
    let score = 0;
    FIELD_WEIGHTS.forEach(([, weight], fi) => {
      const tf = d.tfs[fi]!;
      const dl = d.lens[fi]!;
      const norm = 1 - b + (b * dl) / avgLens[fi]!;
      let fieldScore = 0;
      for (const t of qtokens) {
        const f = tf.get(t);
        if (!f) continue;
        const n = df.get(t) ?? 0;
        const idf = Math.log(1 + (N - n + 0.5) / (n + 0.5));
        fieldScore += idf * ((f * (k1 + 1)) / (f + k1 * norm));
      }
      score += weight * fieldScore;
    });

    // Same small adjustments as the lexical scorer. Normalise by query length so
    // the configured minRecallScore (calibrated for the lexical scorer) keeps
    // chitchat from injecting noise.
    const exactBoost = d.title.toLowerCase().includes(q.toLowerCase()) ? 2.0 : 0;
    const indexPenalty = d.isIndex ? 2.0 : 0;
    score = score / Math.max(1, qtokens.length) + exactBoost - indexPenalty;
    if (score < minScore) continue;
    scored.push({ rel: d.rel, score, snippets: extractSnippets(d.text, qtokens) });
  }

  // A folder that scored well lifts its own index page a little.
  const boosted = new Map<string, number>();
  for (const s of scored) boosted.set(s.rel, s.score);
  for (const s of scored) {
    const parentDir = path.posix.dirname(s.rel);
    const parentIndex = parentDir === '.' ? 'index.md' : `${parentDir}/index.md`;
    if (boosted.has(parentIndex)) {
      boosted.set(parentIndex, boosted.get(parentIndex)! + s.score * 0.12);
    }
  }

  const hits: RecallHit[] = scored
    .map((s) => {
      const entry = index.entries[s.rel]!;
      return {
        path: s.rel,
        title: entry.meta.frontmatter.title,
        summary: entry.meta.frontmatter.summary,
        tags: entry.meta.frontmatter.tags,
        score: round(boosted.get(s.rel) ?? s.score),
        snippets: s.snippets,
        isIndex: path.posix.basename(s.rel) === 'index.md',
      };
    })
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  return hits;
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}

function uniqueTokens(s: string): string[] {
  return [...new Set(tokenize(s))];
}

/** BM25 tokens: drop single-char CJK unigrams (noise) — keep latin words + CJK bigrams. */
function bm25Tokens(s: string): string[] {
  return tokenize(s).filter((t) => !(t.length === 1 && /[\u3400-\u9fff]/.test(t)));
}

function tagOverlap(qtokens: string[], tags: string[]): number {
  if (tags.length === 0) return 0;
  const flat = tags.join(' ').toLowerCase();
  let hit = 0;
  for (const t of qtokens) if (flat.includes(t)) hit++;
  return hit / Math.max(1, qtokens.length);
}

/** Pick the best lines from a page for the injected context. */
export function extractSnippets(text: string, qtokens: string[], max = 3): string[] {
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const scored = lines
    .map((line, idx) => {
      const hitCount = qtokens.reduce((n, t) => (line.toLowerCase().includes(t) ? n + 1 : n), 0);
      const isBullet = line.startsWith('-');
      return { line, idx, score: hitCount + (isBullet ? 0.5 : 0) };
    })
    .filter((x) => x.score > 0)
    .sort((a, b) => b.score - a.score || a.idx - b.idx)
    .slice(0, max)
    .sort((a, b) => a.idx - b.idx);

  const picked = scored.map((x) => truncate(collapseWhitespace(bulletText(x.line)), SNIPPET_MAX));
  if (picked.length > 0) return dedupeSnippets(picked);
  // Nothing matched line-wise (match was in front matter): fall back to the
  // first few bullet lines so the agent still gets content.
  const bullets = lines.filter((l) => l.startsWith('- ')).slice(0, 2);
  return bullets.map((b) => truncate(collapseWhitespace(bulletText(b)), SNIPPET_MAX));
}

function dedupeSnippets(items: string[]): string[] {
  const out: string[] = [];
  for (const item of items) {
    const dup = out.findIndex((o) => o.includes(item) || item.includes(o));
    // A heading often restates the first bullet. Keep the longer wording — it
    // is the one that carries the fact, not just its title.
    if (dup === -1) {
      out.push(item);
    } else if (item.length > out[dup]!.length) {
      out[dup] = item;
    }
  }
  return out;
}

/** Render hits as the context block injected into the agent session. */
export function renderRecall(hits: RecallHit[], opts: { maxChars?: number } = {}): string {
  const maxChars = opts.maxChars ?? 4000;
  if (hits.length === 0) return '';
  const parts: string[] = ['## Knowledge base hits (from knowledge-base-harness)', ''];
  let used = parts.join('\n').length;
  hits.forEach((hit, i) => {
    const block: string[] = [];
    block.push(`${i + 1}. ${hit.title} — \`${hit.path}\``);
    if (hit.tags.length > 0) block.push(`   tags: ${hit.tags.join(', ')}`);
    if (hit.snippets.length > 0) {
      for (const s of hit.snippets) block.push(`   - ${s}`);
    }
    const text = block.join('\n');
    if (used + text.length > maxChars) return;
    used += text.length + 1;
    parts.push(text);
  });
  parts.push('');
  parts.push('Read the full page with the kb tool before acting if a hit looks relevant.');
  return parts.join('\n');
}

/**
 * One line per page: title, path, summary. No body excerpts.
 *
 * This is the third injection tier. A hit that is plausible but not certain is
 * worth *announcing* — the agent can then decide to read it — while paying a
 * fraction of the tokens a snippet costs. Qoder's `model_decision` rules make
 * the same trade: inject the route, not the payload.
 */
export function renderIndex(
  hits: RecallHit[],
  opts: { maxChars?: number; heading?: string } = {},
): string {
  const maxChars = opts.maxChars ?? 1600;
  if (hits.length === 0) return '';
  const parts: string[] = [opts.heading ?? '## Possibly relevant pages (titles only)', ''];
  let used = parts.join('\n').length;
  let shown = 0;
  for (const hit of hits) {
    const summary = truncate(hit.summary, 80);
    const line = `- \`${hit.path}\` — ${hit.title}${summary ? `: ${summary}` : ''}`;
    if (used + line.length > maxChars) break;
    used += line.length + 1;
    parts.push(line);
    shown++;
  }
  if (shown === 0) return '';
  parts.push('');
  parts.push('Read one with the kb tool if it looks relevant; do not assume the summary is complete.');
  return parts.join('\n');
}

/**
 * Split hits into the two on-demand tiers.
 *
 * The most relevant few get excerpts; the long tail gets announced only. Both
 * counts come from config so a token-tight setup can set the first tier to 1.
 */
export function tierHits(hits: RecallHit[], snippetCount: number): {
  detailed: RecallHit[];
  outline: RecallHit[];
} {
  const n = Math.max(0, snippetCount);
  return { detailed: hits.slice(0, n), outline: hits.slice(n) };
}

export function indexStats(index: KbIndex): { pages: number; bytes: number } {
  let bytes = 0;
  const pages = Object.keys(index.entries).length;
  for (const e of Object.values(index.entries)) bytes += e.size;
  return { pages, bytes };
}

/**
 * Pages that declare they apply to a file now being read or edited.
 *
 * Prompt-based recall cannot see this: the agent may open `src/api/handler.ts`
 * without ever saying "api" in the prompt. A page can route itself to a path via
 * `paths: ["src/api/**"]` in front matter, and this is what the file-access hook
 * consults. Ordering is by score so the most specific page leads.
 */
export function recallByPath(
  store: KbStore,
  filePath: string,
  opts: { limit?: number; cwd?: string } = {},
): RecallHit[] {
  const index = store.loadIndex();
  const memoryPrefix = store.memoryRelDir();
  const relFile = repoRelative(filePath, opts.cwd ?? process.cwd(), store.cfg.kbRoot);
  const out: RecallHit[] = [];

  for (const entry of Object.values(index.entries)) {
    const rel = entry.path;
    if (rel.split('/').includes('_archive')) continue;
    if (memoryPrefix !== '' && (rel === memoryPrefix || rel.startsWith(memoryPrefix + '/'))) continue;
    const patterns = entry.meta.frontmatter.paths;
    if (!patterns || patterns.length === 0) continue;
    if (!matchAnyGlob(patterns, relFile)) continue;
    // A longer matching pattern is a more specific claim on the file.
    const specificity = Math.max(...patterns.filter((p) => matchGlob(p, relFile)).map((p) => p.length));
    out.push({
      path: rel,
      title: entry.meta.frontmatter.title,
      summary: entry.meta.frontmatter.summary,
      tags: entry.meta.frontmatter.tags,
      score: round(1 + specificity / 100),
      snippets: extractSnippets(entry.meta.text, uniqueTokens(path.basename(relFile))),
      isIndex: path.posix.basename(rel) === 'index.md',
    });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, opts.limit ?? 3);
}

/**
 * A project-relative posix path for glob matching.
 *
 * This is a *best effort*: the KB lives inside the project, so the project root
 * is the KB root's parent unless configured otherwise. Absolute paths outside the
 * project are returned unchanged, which makes every pattern miss rather than
 * match something surprising.
 */
function repoRelative(filePath: string, cwd: string, kbRoot: string): string {
  const projectRoot = path.dirname(kbRoot);
  const abs = path.isAbsolute(filePath) ? filePath : path.resolve(cwd, filePath);
  const rel = path.relative(projectRoot, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) return filePath.replace(/\\/g, '/');
  return rel.split(path.sep).join('/');
}
