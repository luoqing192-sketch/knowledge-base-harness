#!/usr/bin/env node
/**
 * fix_links_after_move.mjs — 目录迁移后修复 knowledge/**\/*.md 里失效的 wikilink / md 链接：
 * 解析不到目标的链接按 basename 在当前树里找回唯一目标，改写成相对路径。
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const KB = path.resolve(HERE, '..');
const KNOW = path.join(KB, 'knowledge');
const DRY = process.argv.includes('--dry-run');

const posix = (p) => p.split(path.sep).join('/');

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.md')) out.push(p);
  }
  return out;
}

const ALL = walk(KNOW).map((abs) => 'knowledge/' + posix(path.relative(KNOW, abs)));
const ALL_SET = new Set(ALL);
const BASE = new Map();
for (const p of ALL) {
  const b = path.posix.basename(p);
  if (!BASE.has(b)) BASE.set(b, []);
  BASE.get(b).push(p);
}

function resolve(noteDir, target) {
  const t = target.trim().replace(/\\/g, '/');
  if (!t) return null;
  for (const cand of [t, t + '.md']) {
    const p = path.posix.normalize(path.posix.join(noteDir, cand));
    if (ALL_SET.has(p)) return p;
  }
  for (const cand of [t, t + '.md']) if (ALL_SET.has(cand)) return cand;
  const bn = path.posix.basename(t);
  const pool = [...(BASE.get(bn) || []), ...(bn.endsWith('.md') ? [] : BASE.get(bn + '.md') || [])];
  for (const p of pool) if (p === t || p.endsWith('/' + t) || p.endsWith('/' + t + '.md')) return p;
  for (const p of pool) if (p.endsWith('.md') && (p.slice(0, -3).endsWith('/' + t) || p.slice(0, -3) === t)) return p;
  return null;
}

function findByBasename(target) {
  const t = target.trim().replace(/\\/g, '/');
  const bn = path.posix.basename(t);
  const pool = [...(BASE.get(bn) || []), ...(bn.endsWith('.md') ? [] : BASE.get(bn + '.md') || [])];
  if (pool.length === 1) return pool[0];
  // 多个同名时按路径后缀匹配
  const segs = t.replace(/^(\.\.\/)+/, '').split('/');
  for (const p of pool) if (segs.every((s) => p.includes(s))) return p;
  return null;
}

const encodePath = (p) =>
  p
    .split('/')
    .map((s) => (s === '..' || s === '.' ? s : encodeURIComponent(s)))
    .join('/');

const WIKI_RE = /(!?)\[\[([^\]\n]+?)\]\]/g;
const MDLINK_RE = /(!?)\[([^\]\n]*)\]\(([^)\n]+)\)/g;

let fixedFiles = 0;
let fixedLinks = 0;
const unresolved = [];

for (const abs of walk(KNOW)) {
  const rel = 'knowledge/' + posix(path.relative(KNOW, abs));
  const noteDir = path.posix.dirname(rel);
  let text = fs.readFileSync(abs, 'utf8');
  let changed = false;

  text = text.replace(WIKI_RE, (m, bang, inner) => {
    const tm = inner.match(/^(.*?)(\\?\|)(.*)$/);
    const targetPart = (tm ? tm[1] : inner).trim();
    if (!targetPart || targetPart.startsWith('#') || targetPart.includes('://')) return m;
    const [filePart, heading] = targetPart.includes('#') ? [targetPart.split('#')[0], targetPart.slice(targetPart.indexOf('#') + 1)] : [targetPart, ''];
    if (resolve(noteDir, filePart)) return m;
    const hit = findByBasename(filePart);
    if (!hit) {
      unresolved.push(`${rel}: [[${targetPart}]]`);
      return m;
    }
    const relNew = path.posix.relative(noteDir, hit).replace(/\.md$/, '');
    changed = true;
    fixedLinks++;
    return `${bang}[[${relNew}${heading ? '#' + heading : ''}${tm ? tm[2] + tm[3] : ''}]]`;
  });

  text = text.replace(MDLINK_RE, (m, bang, label, dest) => {
    const raw = dest.trim();
    if (/^(https?:|mailto:|tel:|#|data:|file:)/i.test(raw)) return m;
    const [urlPath, heading] = raw.includes('#') ? [raw.split('#')[0], raw.slice(raw.indexOf('#') + 1)] : [raw, ''];
    if (!urlPath) return m;
    const dec = decodeURIComponent(urlPath);
    if (resolve(noteDir, dec)) return m;
    const hit = findByBasename(dec);
    if (!hit) {
      unresolved.push(`${rel}: [${label}](${dec})`);
      return m;
    }
    const relNew = path.posix.relative(noteDir, hit);
    changed = true;
    fixedLinks++;
    return `${bang}[${label}](${encodePath(relNew)}${heading ? '#' + heading : ''})`;
  });

  if (changed) {
    if (!DRY) fs.writeFileSync(abs, text, 'utf8');
    fixedFiles++;
  }
}

console.log(`fixed links: ${fixedLinks} in ${fixedFiles} file(s)${DRY ? ' (dry-run)' : ''}`);
if (unresolved.length) {
  console.log(`unresolved (${unresolved.length}):`);
  for (const u of unresolved.slice(0, 40)) console.log('  ' + u);
}
