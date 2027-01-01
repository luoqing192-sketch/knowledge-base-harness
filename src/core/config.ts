import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { readIfExists, ensureDir } from './fsx.js';

export type LayoutMode = 'auto' | 'single' | 'multi';

export interface KbConfig {
  /** Absolute path of the markdown wiki root. Only .md files live here. */
  kbRoot: string;
  /** Absolute path of the runtime data dir (sessions, index, quarantine). */
  dataDir: string;
  /** Hard cap in bytes for one page body. Exceeding it triggers compression. */
  maxPageBytes: number;
  /** Target size after compression. */
  targetPageBytes: number;
  /** Max bullets kept in a section before it is compressed. */
  maxBulletsPerSection: number;
  /** Max KB depth (folders below root). */
  maxDepth: number;
  /** Parent/child auto-linking. */
  backlinks: boolean;
  /** Which harnesses to install into. */
  harnesses: string[];
  layout: LayoutMode;
  /** Session distillation thresholds. */
  minPromptCharsForRecall: number;
  /** Recall hits below this score are dropped (keeps small talk from injecting noise). */
  minRecallScore: number;
  minConclusionConfidence: 'high' | 'medium' | 'low';
  /** Skip writing conclusions below this many characters. */
  minConclusionChars: number;

  /**
   * Two-tier memory. `memory/MEMORY.md` and `memory/USER.md` are injected into
   * every prompt, so they carry a hard character budget (count of body text).
   */
  memoryDir: string;
  memoryCharLimit: number;
  userCharLimit: number;
  /** Inject memory into every prompt hook. */
  injectMemory: boolean;
  /** Warn when a store is this full, so the agent prunes before it is blocked. */
  memoryPressureThreshold: number;
  /** Automatically append durable conclusions to MEMORY.md/USER.md at session end. */
  autoMemory: boolean;

  /**
   * Three-tier injection. The top `snippetHitCount` pages are injected with body
   * excerpts; the next `indexHitCount` are injected as title+summary lines only,
   * which costs a fraction of the tokens and still tells the agent a page exists.
   * Set `snippetHitCount` to 0 to inject nothing but the outline.
   */
  snippetHitCount: number;
  indexHitCount: number;
  /**
   * Push pages whose `paths:` front matter matches a file the agent just read or
   * edited. Distinct from prompt recall: the agent may open a file without ever
   * naming it in the prompt.
   */
  pathRecall: boolean;
  /** Recall scorer: 'lexical' (bigram containment, default), 'bm25' or 'hybrid'. */
  recallScorer: 'lexical' | 'bm25' | 'hybrid';
  /** Embedding provider for hybrid recall: 'off' (default) or 'local' (ONNX via tools/embed_worker.mjs). */
  embedProvider: 'off' | 'local' | 'daemon';
  /** Transformers.js model id for local embeddings. */
  embedModel: string;
  /** ONNX dtype for the local embedding model. */
  embedDtype: string;
  /** Weight of the cosine similarity term added to the lexical score. */
  embedWeight: number;
  /** Minimum cosine similarity for a vector hit to count (filters chitchat). */
  embedMinSimilarity: number;
}

export const DEFAULT_CONFIG: Omit<KbConfig, 'kbRoot' | 'dataDir' | 'memoryDir'> = {
  maxPageBytes: 12_000,
  targetPageBytes: 8_000,
  maxBulletsPerSection: 40,
  maxDepth: 4,
  backlinks: true,
  harnesses: ['claude-code'],
  layout: 'multi',
  minPromptCharsForRecall: 4,
  minRecallScore: 0.01,
  minConclusionConfidence: 'low',
  minConclusionChars: 8,
  memoryCharLimit: 4_000,
  userCharLimit: 2_000,
  injectMemory: true,
  memoryPressureThreshold: 0.85,
  autoMemory: true,
  snippetHitCount: 2,
  indexHitCount: 4,
  pathRecall: true,
  recallScorer: 'lexical',
  embedProvider: 'off',
  embedModel: 'Xenova/bge-small-zh-v1.5',
  embedDtype: 'q8',
  embedWeight: 0.35,
  embedMinSimilarity: 0.42,
};

export const MEMORY_DIRNAME = 'memory';

export const CONFIG_FILE = 'kb.config.json';

/** Locate the project root: nearest ancestor with .git, else cwd. */
export function findProjectRoot(start: string): string {
  let dir = path.resolve(start);
  for (let i = 0; i < 40; i++) {
    if (fs.existsSync(path.join(dir, '.git'))) return dir;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return path.resolve(start);
}

export function defaultPaths(projectRoot: string): { kbRoot: string; dataDir: string } {
  return {
    kbRoot: path.join(projectRoot, 'knowledge'),
    dataDir: path.join(projectRoot, '.kb'),
  };
}

export function loadConfig(cwd: string, overrides: Partial<KbConfig> = {}): KbConfig {
  const projectRoot = findProjectRoot(cwd);
  const base = defaultPaths(projectRoot);
  const candidates = [
    ...(process.env['KB_CONFIG'] ? [process.env['KB_CONFIG']!] : []),
    path.join(cwd, CONFIG_FILE),
    path.join(projectRoot, CONFIG_FILE),
    path.join(os.homedir(), '.knowledge-base-harness', CONFIG_FILE),
  ];
  let fileCfg: Partial<KbConfig> = {};
  let anchor = projectRoot;
  for (const file of candidates) {
    const raw = readIfExists(file);
    if (raw) {
      try {
        fileCfg = JSON.parse(raw) as Partial<KbConfig>;
      } catch (err) {
        throw new Error(`kb: invalid JSON in ${file}: ${(err as Error).message}`);
      }
      anchor = path.dirname(path.resolve(file));
      break;
    }
  }

  // Environment overrides let hooks and the MCP server point at a knowledge base
  // outside the current project (the hook runs with the session's cwd, which may
  // be any sub-directory or worktree).
  const envCfg: Partial<KbConfig> = {};
  if (process.env['KB_ROOT']) envCfg.kbRoot = process.env['KB_ROOT'];
  if (process.env['KB_DATA_DIR']) envCfg.dataDir = process.env['KB_DATA_DIR'];
  if (process.env['KB_MEMORY_DIR']) envCfg.memoryDir = process.env['KB_MEMORY_DIR'];
  if (process.env['KB_RECALL_SCORER'] === 'bm25' || process.env['KB_RECALL_SCORER'] === 'lexical' || process.env['KB_RECALL_SCORER'] === 'hybrid') {
    envCfg.recallScorer = process.env['KB_RECALL_SCORER'];
  }
  if (process.env['KB_EMBED_PROVIDER'] === 'local' || process.env['KB_EMBED_PROVIDER'] === 'off' || process.env['KB_EMBED_PROVIDER'] === 'daemon') {
    envCfg.embedProvider = process.env['KB_EMBED_PROVIDER'];
  }
  if (process.env['KB_EMBED_MODEL']) envCfg.embedModel = process.env['KB_EMBED_MODEL'];
  if (process.env['KB_EMBED_WEIGHT'] && Number.isFinite(Number(process.env['KB_EMBED_WEIGHT']))) {
    envCfg.embedWeight = Number(process.env['KB_EMBED_WEIGHT']);
  }
  if (process.env['KB_EMBED_MIN_SIM'] && Number.isFinite(Number(process.env['KB_EMBED_MIN_SIM']))) {
    envCfg.embedMinSimilarity = Number(process.env['KB_EMBED_MIN_SIM']);
  }

  const cfg: KbConfig = {
    ...DEFAULT_CONFIG,
    kbRoot: base.kbRoot,
    dataDir: base.dataDir,
    memoryDir: path.join(base.kbRoot, MEMORY_DIRNAME),
    ...fileCfg,
    ...envCfg,
    ...overrides,
  };

  // Relative paths in a config file resolve against that file's directory.
  if (!path.isAbsolute(cfg.kbRoot)) cfg.kbRoot = path.resolve(anchor, cfg.kbRoot);
  if (!path.isAbsolute(cfg.dataDir)) cfg.dataDir = path.resolve(anchor, cfg.dataDir);
  const memoryGiven = Boolean(fileCfg.memoryDir || envCfg.memoryDir || overrides.memoryDir);
  if (memoryGiven) {
    if (!path.isAbsolute(cfg.memoryDir)) cfg.memoryDir = path.resolve(anchor, cfg.memoryDir);
  } else {
    cfg.memoryDir = path.join(cfg.kbRoot, MEMORY_DIRNAME);
  }
  return cfg;
}

/** Absolute location of the always-injected memory folder. */
export function resolveMemoryDir(cfg: KbConfig): string {
  return cfg.memoryDir || path.join(cfg.kbRoot, MEMORY_DIRNAME);
}

/** Relative path of a memory page from a folder, e.g. to link it from index.md. */
export function memoryRelativePath(kbRelPath: string): string {
  const segments = kbRelPath.split('/').filter(Boolean).length;
  return '../'.repeat(Math.max(0, segments - 1)) + MEMORY_DIRNAME;
}

export function writeConfig(projectRoot: string, cfg: Partial<KbConfig>): string {
  const file = path.join(projectRoot, CONFIG_FILE);
  const rel: Record<string, unknown> = { ...cfg };
  if (typeof rel.kbRoot === 'string' && path.isAbsolute(rel.kbRoot)) {
    rel.kbRoot = path.relative(projectRoot, rel.kbRoot).split(path.sep).join('/');
  }
  if (typeof rel.dataDir === 'string' && path.isAbsolute(rel.dataDir)) {
    rel.dataDir = path.relative(projectRoot, rel.dataDir).split(path.sep).join('/');
  }
  if (typeof rel.memoryDir === 'string' && path.isAbsolute(rel.memoryDir)) {
    rel.memoryDir = path.relative(projectRoot, rel.memoryDir).split(path.sep).join('/');
  }
  ensureDir(projectRoot);
  fs.writeFileSync(file, JSON.stringify(rel, null, 2) + '\n', 'utf8');
  return file;
}

export const KB_ENTRY_FILES = ['index.md'] as const;

/** Runtime sub-paths inside dataDir. Nothing here may ever sit inside kbRoot. */
export function dataPaths(cfg: KbConfig) {
  const d = cfg.dataDir;
  return {
    indexFile: path.join(d, 'cache', 'index.json'),
    embeddingsFile: path.join(d, 'cache', 'embeddings.json'),
    sessionsDir: path.join(d, 'sessions'),
    activeSession: path.join(d, 'sessions', '.active.json'),
    stateDir: path.join(d, 'state'),
    quarantineDir: path.join(d, 'quarantine'),
    logFile: path.join(d, 'state', 'kb.log.jsonl'),
    lockFile: path.join(d, 'state', 'kb.lock'),
  };
}
