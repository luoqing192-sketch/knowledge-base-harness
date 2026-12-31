#!/usr/bin/env node
/**
 * migrate_project_dirs.mjs — 把「明确属于某个客户/站点项目」的笔记从产品域目录
 * （wes/imhs/ess）迁到项目目录（dksh/loreal/walmart/...），保留原子目录结构。
 *
 * 做什么：
 *   1. git mv 移动文件（保持 01-架构/04-排障 等子目录与 level/parent 不变）
 *   2. 修复所有 knowledge/**\/*.md 里指向被移动文件的 wikilink / md 链接
 *   3. 重建受影响目录的 index.md（子目录/本目录页面/子页面）
 *   4. 同步 eval/cases/*.jsonl 里 expect/forbid 的路径
 *
 * 用法：node scripts/migrate_project_dirs.mjs [--dry-run]
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KB = path.resolve(HERE, '..');
const KNOW = path.join(KB, 'knowledge');
const DRY = process.argv.includes('--dry-run');
const BY_TAGS = process.argv.includes('--by-tags');

// ---------------------------------------------------------------- move rules
const PROJECT_RULES = [
  ['dksh', /DKSH/i],
  ['loreal', /欧莱雅|loreal|AD码|AD采集/i],
  ['walmart', /沃尔玛|walmart/i],
  ['bosideng', /波司登|bosideng/i],
  ['shein', /SHEIN/i],
  ['pntb', /PNTB/i],
  ['coupang', /Coupang/i],
  ['hps6', /HPS6/i],
  ['skechers', /斯凯奇|Skechers/i],
  ['gpc', /GPC/i],
  ['goodcang', /美西谷仓|谷仓/],
];
const TAG_RULES = [
  ['dksh', /^dksh$/i],
  ['loreal', /^loreal$/i],
  ['walmart', /^walmart$/i],
  ['bosideng', /^bosideng$/i],
  ['shein', /^shein(b6)?$/i],
  ['pntb', /^pntb$/i],
  ['coupang', /^coupang$/i],
  ['hps6', /^hps6$/i],
  ['skechers', /^skechers$/i],
  ['gpc', /^gpc$/i],
  ['goodcang', /^(goodcang|谷仓)$/i],
];
const PROJECT_DIRS = /^(dksh|loreal|walmart|bosideng|shein|pntb|coupang|hps6|skechers|gpc|goodcang)\//;
const SKIP_DIRS = /^(claude-memory|memory|_archive)\//;
const SKIP_FILE = /(^|\/)index\.md$/;

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.md')) out.push(p);
  }
  return out;
}

function posix(p) {
  return p.split(path.sep).join('/');
}

function buildMoves() {
  const moves = new Map(); // oldRel (relative to knowledge, no .md) -> newRel
  for (const abs of walk(KNOW)) {
    const rel = posix(path.relative(KNOW, abs));
    if (SKIP_DIRS.test(rel) || SKIP_FILE.test(rel)) continue;
    const text = fs.readFileSync(abs, 'utf8').slice(0, 1500);
    const title = (text.match(/^title:\s*"?([^"\r\n]+)"?/m) || [])[1] || '';
    const base = path.basename(rel, '.md');
    let hit;
    if (BY_TAGS) {
      if (PROJECT_DIRS.test(rel)) continue;
      const tagsRaw = (text.match(/^tags:\s*\[([^\]]*)\]/m) || [])[1] || '';
      const tags = tagsRaw.split(',').map((s) => s.trim().replace(/^"|"$/g, ''));
      const hits = TAG_RULES.filter(([, re]) => tags.some((tg) => re.test(tg)));
      if (hits.length !== 1) continue; // 没有项目 tag 或多项目 tag 不自动迁
      hit = hits[0];
    } else {
      hit = PROJECT_RULES.find(([, re]) => re.test(base) || re.test(title));
    }
    if (!hit) continue;
    const [proj] = hit;
    const parts = rel.split('/');
    const domain = parts[0];
    const sub = parts.length >= 3 ? parts.slice(1, -1) : [];
    const newRel = [proj, ...sub, parts[parts.length - 1]].join('/');
    if (newRel !== rel) moves.set(rel.replace(/\.md$/, ''), newRel.replace(/\.md$/, ''));
  }
  return moves;
}

// ---------------------------------------------------------------- link helpers
function listAllFiles() {
  const out = [];
  const stack = [KB];
  while (stack.length) {
    const d = stack.pop();
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      if (e.name === '.git' || e.name === '.kb' || e.name === '.obsidian' || e.name === 'node_modules') continue;
      const p = path.join(d, e.name);
      if (e.isDirectory()) stack.push(p);
      else out.push(posix(path.relative(KB, p)));
    }
  }
  return out;
}

const ALL_FILES = new Set(listAllFiles());
const BASE_INDEX = new Map();
for (const p of ALL_FILES) {
  const b = path.posix.basename(p);
  if (!BASE_INDEX.has(b)) BASE_INDEX.set(b, []);
  BASE_INDEX.get(b).push(p);
}

function resolveIn(files, baseIndex, noteDir, target) {
  const t = target.trim().replace(/\\/g, '/');
  if (!t) return null;
  for (const cand of [t, t + '.md']) {
    const p = path.posix.normalize(path.posix.join(noteDir, cand));
    if (files.has(p)) return p;
  }
  for (const cand of [t, t + '.md']) if (files.has(cand)) return cand;
  const bn = path.posix.basename(t);
  const pool = [...(baseIndex.get(bn) || []), ...(bn.endsWith('.md') ? [] : baseIndex.get(bn + '.md') || [])];
  for (const p of pool) if (p === t || p.endsWith('/' + t) || p.endsWith('/' + t + '.md')) return p;
  for (const p of pool) if (p.endsWith('.md') && (p.slice(0, -3).endsWith('/' + t) || p.slice(0, -3) === t)) return p;
  return null;
}

function encodePath(p) {
  return p
    .split('/')
    .map((s) => (s === '..' || s === '.' ? s : encodeURIComponent(s)))
    .join('/');
}

function relPath(fromFile, toFile) {
  return path.posix.relative(path.posix.dirname(fromFile), toFile);
}

const WIKI_RE = /(!?)\[\[([^\]\n]+?)\]\]/g;
const MDLINK_RE = /(!?)\[([^\]\n]*)\]\(([^)\n]+)\)/g;

function moveOf(relNoMd) {
  return moves.get(relNoMd) || relNoMd;
}

/** Rewrite links in one file (relative to knowledge/) after moves. */
function fixLinks(rel) {
  const abs = path.join(KNOW, rel);
  let text = fs.readFileSync(abs, 'utf8');
  const noteDir = path.posix.join('knowledge', path.posix.dirname(rel));
  const noteDirOld = path.posix.join('knowledge', path.posix.dirname(moveOf(rel.replace(/\.md$/, '')) + '.md'));

  let changed = false;

  text = text.replace(WIKI_RE, (m, bang, inner) => {
    const tm = inner.match(/^(.*?)(\\?\|)(.*)$/);
    const targetPart = (tm ? tm[1] : inner).trim();
    if (!targetPart || targetPart.startsWith('#') || targetPart.includes('://')) return m;
    const [filePart, heading] = targetPart.includes('#') ? [targetPart.split('#')[0], targetPart.slice(targetPart.indexOf('#') + 1)] : [targetPart, ''];
    if (resolveIn(ALL_FILES, BASE_INDEX, noteDir, filePart)) return m; // still valid
    const oldTarget = resolveIn(OLD_FILES, OLD_BASE, noteDirOld, filePart);
    if (!oldTarget || !oldTarget.startsWith('knowledge/')) return m;
    const newTarget = 'knowledge/' + moveOf(oldTarget.slice('knowledge/'.length).replace(/\.md$/, '')) + '.md';
    if (!ALL_FILES.has(newTarget)) return m;
    let relNew = relPath('knowledge/' + rel, newTarget).replace(/\.md$/, '');
    const rebuilt = `${bang}[[${relNew}${heading ? '#' + heading : ''}${tm ? tm[2] + tm[3] : ''}]]`;
    changed = true;
    return rebuilt;
  });

  text = text.replace(MDLINK_RE, (m, bang, label, dest) => {
    const raw = dest.trim();
    if (/^(https?:|mailto:|tel:|#|data:|file:)/i.test(raw)) return m;
    const [urlPath, heading] = raw.includes('#') ? [raw.split('#')[0], raw.slice(raw.indexOf('#') + 1)] : [raw, ''];
    if (!urlPath) return m;
    const dec = decodeURIComponent(urlPath);
    if (resolveIn(ALL_FILES, BASE_INDEX, noteDir, dec)) return m;
    const oldTarget = resolveIn(OLD_FILES, OLD_BASE, noteDirOld, dec);
    if (!oldTarget || !oldTarget.startsWith('knowledge/')) return m;
    const newTarget = 'knowledge/' + moveOf(oldTarget.slice('knowledge/'.length).replace(/\.md$/, '')) + '.md';
    if (!ALL_FILES.has(newTarget)) return m;
    const relNew = relPath('knowledge/' + rel, newTarget);
    changed = true;
    return `${bang}[${label}](${encodePath(relNew)}${heading ? '#' + heading : ''})`;
  });

  if (changed) fs.writeFileSync(abs, text, 'utf8');
  return changed;
}

// ---------------------------------------------------------------- index rebuild
const TODAY = new Date().toISOString().slice(0, 10);

function fmField(fm, key) {
  const m = fm.match(new RegExp(`^${key}:\\s*(.*)$`, 'm'));
  return m ? m[1].trim().replace(/^"|"$/g, '') : '';
}

function buildListSection(title, dirRel) {
  const dirAbs = dirRel ? path.join(KNOW, dirRel) : KNOW;
  const entries = fs.readdirSync(dirAbs, { withFileTypes: true });
  const folders = entries.filter((e) => e.isDirectory() && !e.name.startsWith('.') && fs.existsSync(path.join(dirAbs, e.name, 'index.md'))).map((e) => e.name).sort();
  const files = entries.filter((e) => e.isFile() && e.name.endsWith('.md') && e.name !== 'index.md').map((e) => e.name).sort();
  const lines = [`## ${title}`, ''];
  for (const f of folders) lines.push(`- [${f}](${encodeURIComponent(f)}/index.md)`);
  for (const f of files) {
    const abs = path.join(dirAbs, f);
    const head = fs.readFileSync(abs, 'utf8').slice(0, 1200);
    const t = (head.match(/^title:\s*"?([^"\r\n]+)"?/m) || [])[1] || f.replace(/\.md$/, '');
    lines.push(`- [${t}](${encodeURIComponent(f)})`);
  }
  lines.push('');
  return lines.join('\n');
}

function replaceSection(body, title, newSection) {
  const re = new RegExp(`^## ${title}\\s*$`, 'm');
  const m = re.exec(body);
  if (!m) return null;
  const start = m.index;
  const rest = body.slice(start + m[0].length);
  const next = rest.search(/^## /m);
  const end = next === -1 ? body.length : start + m[0].length + next;
  return body.slice(0, start) + newSection + body.slice(end);
}

function rebuildIndex(dirRel) {
  const indexPath = path.join(KNOW, dirRel, 'index.md');
  const dirAbs = path.join(KNOW, dirRel);
  if (!fs.existsSync(dirAbs)) return false;
  const subs = fs.readdirSync(dirAbs, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.name.startsWith('.') && fs.existsSync(path.join(dirAbs, e.name, 'index.md'))).length;
  const notes = fs.readdirSync(dirAbs, { withFileTypes: true }).filter((e) => e.isFile() && e.name.endsWith('.md') && e.name !== 'index.md').length;
  const leaf = dirRel.split('/').pop() || 'Knowledge Base';
  const level = dirRel === '' ? 0 : dirRel.split('/').length;
  const parent = dirRel === '' ? '-' : dirRel.split('/').length === 1 ? '-' : dirRel.split('/').slice(0, -1).join('/');
  const subSection = buildListSection('子目录', dirRel);
  const pageSection = buildListSection('本目录页面', dirRel);

  if (!fs.existsSync(indexPath)) {
    const fm = [
      '---',
      `id: "${dirRel}"`,
      `title: "${leaf} 目录索引"`,
      `summary: "${leaf}：${notes} 篇笔记，${subs} 个子目录"`,
      `tags: [index, "${leaf}"]`,
      `level: ${level}`,
      `parent: "${parent}"`,
      `created: "${TODAY}"`,
      `updated: "${TODAY}"`,
      'revision: 1',
      'confidence: high',
      'status: active',
      'type: moc',
      '---',
      '',
      `# ${leaf}`,
      '',
      `> ${leaf}：${notes} 篇笔记，${subs} 个子目录`,
      '',
      subSection,
      pageSection,
      subSection.replace('## 子目录', '## 子页面'),
    ].join('\n');
    fs.writeFileSync(indexPath, fm, 'utf8');
    return true;
  }

  const text = fs.readFileSync(indexPath, 'utf8');
  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n/);
  if (!fmMatch) return false;
  let fm = fmMatch[1];
  let body = text.slice(fmMatch[0].length);
  fm = fm.replace(/^updated:.*$/m, `updated: "${TODAY}"`);
  const rev = parseInt(fmField(fm, 'revision') || '1', 10) || 1;
  fm = fm.replace(/^revision:.*$/m, `revision: ${rev + 1}`);

  let next = replaceSection(body, '子目录', subSection);
  if (next === null) next = body.replace(/^## 本目录页面/m, `${subSection}\n## 本目录页面`);
  body = next;
  next = replaceSection(body, '本目录页面', pageSection);
  if (next === null) body = body.trimEnd() + '\n\n' + pageSection;
  else body = next;
  // 子页面：已有就替换成目录列表（与引擎 syncFolderIndex 同格式）
  next = replaceSection(body, '子页面', subSection.replace('## 子目录', '## 子页面'));
  if (next !== null) body = next;

  fs.writeFileSync(indexPath, `---\n${fm}\n---\n${body}`, 'utf8');
  return true;
}

// ---------------------------------------------------------------- main
const moves = buildMoves();
console.log(`moves: ${moves.size}`);
for (const [a, b] of moves) console.log(`  ${a} -> ${b}`);

// 旧树快照（用于链接回退解析）
const OLD_FILES = new Set(ALL_FILES);
const OLD_BASE = new Map([...BASE_INDEX].map(([k, v]) => [k, [...v]]));

if (DRY) process.exit(0);

// 1) git mv
let moved = 0;
for (const [oldRel, newRel] of moves) {
  const from = path.join(KNOW, oldRel + '.md');
  const to = path.join(KNOW, newRel + '.md');
  if (!fs.existsSync(from)) {
    console.error(`missing source: ${oldRel}`);
    process.exit(1);
  }
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.renameSync(from, to);
  moved++;
}
console.log(`moved: ${moved}`);

// 2) fix links in every knowledge md file (current-tree basename repair)
const fixRun = spawnSync(process.execPath, [path.join(HERE, 'fix_links_after_move.mjs')], { encoding: 'utf8' });
console.log((fixRun.stdout || fixRun.stderr || '').split('\n')[0]);

// 3) rebuild indices for affected folders (old + new, including ancestors)
const affected = new Set(['']);
for (const [oldRel, newRel] of moves) {
  for (const rel of [oldRel, newRel]) {
    const segs = rel.split('/');
    for (let i = 1; i < segs.length; i++) affected.add(segs.slice(0, i).join('/'));
  }
}
for (const d of [...affected].sort((a, b) => b.length - a.length)) {
  rebuildIndex(d);
}
console.log(`indices rebuilt: ${affected.size}`);

// 4) eval cases path update
const CASES = path.join(KB, 'eval', 'cases');
for (const name of ['retrieval.jsonl', 'incidents.jsonl', 'incidents.pending.jsonl']) {
  const file = path.join(CASES, name);
  if (!fs.existsSync(file)) continue;
  const rows = fs.readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean);
  let n = 0;
  const out = rows.map((line) => {
    const row = JSON.parse(line);
    for (const key of ['expect', 'forbid']) {
      if (!Array.isArray(row[key])) continue;
      row[key] = row[key].map((p) => {
        const hasMd = p.endsWith('.md');
        const bare = p.replace(/\.md$/, '');
        if (moves.has(bare)) {
          n++;
          return moves.get(bare) + (hasMd ? '.md' : '');
        }
        return p;
      });
    }
    return JSON.stringify(row);
  });
  if (n > 0) fs.writeFileSync(file, out.join('\n') + '\n', 'utf8');
  console.log(`${name}: ${n} path(s) updated`);
}
