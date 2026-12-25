#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
kb_lint.py — 校验 kb/knowledge 的结构、frontmatter 词表、链接与重复度。
退出码：0 无 error（warning 不阻塞），1 有 error。结果写 kb/eval/results/lint.json。
用法：py -3 -X utf8 kb/tools/kb_lint.py [--json]
"""
from __future__ import annotations

import json
import os
import posixpath
import re
import sys
import urllib.parse
from collections import Counter, defaultdict
from pathlib import Path

HERE = Path(__file__).resolve().parent
KB = HERE.parent
KNOW = KB / "knowledge"
VOCAB = json.loads((KB / "vocabulary.json").read_text(encoding="utf-8"))
sys.path.insert(0, str(HERE))
from kb_migrate import parse_fm  # noqa: E402

REQUIRED_FM = ["id", "title", "summary", "tags", "level", "parent", "created", "updated", "revision", "confidence"]
DATE_SUFFIX_RE = re.compile(r"-(20\d{6})$")
WIKI_RE = re.compile(r"(!?)\[\[([^\]\n]+?)\]\]")
MDLINK_RE = re.compile(r"(!?)\[([^\]\n]*)\]\(([^)\n]+)\)")

issues: list[dict] = []


def add(level: str, code: str, path: str, message: str) -> None:
    issues.append({"level": level, "code": code, "path": path, "message": message})


def strip_code(text: str) -> str:
    out, in_fence, fence = [], False, ""
    for line in text.splitlines(keepends=True):
        m = re.match(r"^\s*(```+|~~~+)", line)
        if m:
            tok = m.group(1)[:3]
            if not in_fence:
                in_fence, fence = True, tok
            elif tok == fence:
                in_fence = False
            out.append("\n")
            continue
        if in_fence:
            out.append("\n")
            continue
        parts = re.split(r"(`+[^`]*`+)", line)
        for i in range(1, len(parts), 2):
            parts[i] = ""
        out.append("".join(parts))
    return "".join(out)


def norm_text(s: str) -> str:
    return re.sub(r"[\s\W_]+", "", s.lower())


def main() -> int:
    if not KNOW.is_dir():
        print("kb_lint: knowledge dir missing", file=sys.stderr)
        return 1

    all_files: list[str] = []
    md_files: list[str] = []
    for dirpath, dirnames, filenames in os.walk(KB):
        dirnames[:] = [d for d in dirnames if d not in (".kb", ".obsidian", "node_modules")]
        for fn in filenames:
            rel = posixpath.join(*Path(os.path.relpath(os.path.join(dirpath, fn), KB)).parts)
            rel = rel.replace("\\", "/")
            all_files.append(rel)
            if rel.startswith("knowledge/") and fn.endswith(".md"):
                md_files.append(rel)
    all_set = set(all_files)
    md_set = set(md_files)
    base_index: dict[str, list[str]] = defaultdict(list)
    for p in all_files:
        base_index[posixpath.basename(p)].append(p)
    md_base_index: dict[str, list[str]] = defaultdict(list)
    for p in md_files:
        md_base_index[posixpath.basename(p)].append(p)

    # non-md inside knowledge root
    for dirpath, dirnames, filenames in os.walk(KNOW):
        for fn in filenames:
            if not fn.endswith(".md"):
                rel = os.path.relpath(os.path.join(dirpath, fn), KB).replace("\\", "/")
                add("error", "non-md-in-knowledge", rel, "knowledge/ 只允许 .md；附件应放 kb/assets/")

    # index presence per folder
    folders = set()
    for rel in md_files:
        parts = rel.split("/")
        for i in range(2, len(parts)):
            folders.add("/".join(parts[:i]))
    for d in sorted(folders):
        if not (KB / d / "index.md").exists():
            add("error", "missing-folder-index", d, "目录缺少 index.md（召回/导航入口）")

    ids: dict[str, str] = {}
    titles: dict[str, list[str]] = defaultdict(list)
    sigs: dict[str, set[str]] = {}
    inbound: dict[str, set[str]] = defaultdict(set)

    for rel in sorted(md_files):
        know_rel = rel[len("knowledge/"):]
        is_index = posixpath.basename(rel) == "index.md"
        is_memory = know_rel.startswith("memory/")
        text = (KB / rel).read_text(encoding="utf-8", errors="replace").lstrip("\ufeff")
        fm, body = parse_fm(text)

        if not fm:
            add("error", "missing-frontmatter", rel, "缺少 frontmatter")
            continue

        for k in REQUIRED_FM:
            if k not in fm or (isinstance(fm[k], str) and not fm[k].strip()) or (isinstance(fm[k], list) and not fm[k]):
                add("error", "missing-fm-field", rel, f"缺少 frontmatter 字段 {k}")
        depth = len(know_rel.split("/")) - 1
        if str(fm.get("level", "")) != str(depth):
            add("error", "level-mismatch", rel, f"level={fm.get('level')} 但路径深度={depth}")
        if not is_index and not is_memory:
            for key, allowed in (("type", VOCAB["types"]), ("domain", VOCAB["domains"]), ("status", VOCAB["statuses"])):
                val = str(fm.get(key, "") or "").strip()
                if val not in allowed:
                    add("error", f"bad-{key}", rel, f"{key}={val!r} 不在受控词表 {allowed}")
            summary = str(fm.get("summary", "") or "")
            if len(summary) > 200:
                add("warning", "summary-too-long", rel, f"summary {len(summary)} 字，超过 200（harness 会截断）")
            tags = fm.get("tags", [])
            if isinstance(tags, list) and fm.get("domain") and str(fm["domain"]) not in [str(t) for t in tags]:
                add("warning", "domain-not-in-tags", rel, f"domain={fm['domain']} 未出现在 tags")
            if str(fm.get("status", "")) == "verified" and not str(fm.get("verified", "") or "").strip():
                add("warning", "verified-without-date", rel, "status=verified 但没有 verified 日期")
            stem = posixpath.splitext(posixpath.basename(rel))[0]
            if not stem.startswith("会话-") and DATE_SUFFIX_RE.search(stem):
                add("warning", "date-in-filename", rel, "日期应从文件名移到 frontmatter（仅 会话-YYYYMMDD- 例外）")
            if str(fm.get("status", "")) == "superseded" and "/_archive/superseded/" not in rel:
                add("error", "superseded-not-archived", rel, "status=superseded 的笔记必须位于 _archive/superseded/")
            if "/_archive/" in rel and str(fm.get("status", "")) not in ("superseded", "deprecated"):
                add("warning", "archive-without-status", rel, "_archive 下的笔记应标 status: superseded/deprecated")

        if fm.get("id"):
            prev = ids.get(str(fm["id"]))
            if prev:
                add("error", "duplicate-id", rel, f"id 与 {prev} 重复")
            ids[str(fm["id"])] = rel
        if not is_index and not is_memory:
            titles[str(fm.get("title", ""))].append(rel)

        # ---------- links ----------
        clean = strip_code(body)
        note_dir = posixpath.dirname(rel)

        def resolve(target: str) -> str | None:
            t = target.strip().replace("\\", "/")
            if not t:
                return None
            for cand in (t, t + ".md"):
                p = posixpath.normpath(posixpath.join(note_dir, cand))
                if p in all_set:
                    return p
            for cand in (t, t + ".md"):
                if cand in all_set:
                    return cand
            bn = posixpath.basename(t)
            pool = base_index.get(bn, []) + (base_index.get(bn + ".md", []) if not bn.endswith(".md") else [])
            for p in pool:
                if p == t or p.endswith("/" + t) or p.endswith("/" + t + ".md"):
                    return p
            for p in pool:
                if p.endswith(".md") and (p[:-3].endswith("/" + t) or p[:-3] == t):
                    return p
            return None

        def check_heading(target_path: str, heading: str, src: str) -> None:
            if not heading or not target_path.endswith(".md"):
                return
            ttext = (KB / target_path).read_text(encoding="utf-8", errors="replace")
            h = heading.strip()
            found = False
            for line in ttext.splitlines():
                if re.match(r"^#{1,6}\s+", line) and h in line:
                    found = True
                    break
            if not found:
                add("warning", "missing-heading-anchor", src, f"[[{target_path}#{h}]] 目标页找不到该标题")

        for m in WIKI_RE.finditer(clean):
            bang, inner = m.group(1), m.group(2)
            tm = re.match(r"^(.*?)(\\?\|)(.*)$", inner)
            target_part = tm.group(1) if tm else inner
            target_part = target_part.strip()
            if not target_part or target_part.startswith("#"):
                continue
            if "://" in target_part:
                continue
            if "#" in target_part:
                file_part, heading = target_part.split("#", 1)
            else:
                file_part, heading = target_part, ""
            res = resolve(file_part)
            if not res:
                add("error", "broken-wikilink", rel, f"[[{target_part}]] 解析不到目标")
            else:
                if res != rel:
                    inbound[res].add(rel)
                if heading:
                    check_heading(res, heading, rel)

        for m in MDLINK_RE.finditer(clean):
            bang, label, dest = m.group(1), m.group(2), m.group(3).strip()
            if re.match(r"^(https?:|mailto:|tel:|#|data:|file:)", dest, re.I):
                continue
            if dest.startswith("<") and dest.endswith(">"):
                dest = dest[1:-1]
            url_path = dest.split(" ", 1)[0]
            if "#" in url_path:
                url_path, heading = url_path.split("#", 1)
            else:
                heading = ""
            if not url_path:
                continue
            dec = urllib.parse.unquote(url_path)
            res = resolve(dec)
            if not res:
                add("error", "broken-mdlink", rel, f"[{label}]({dec}) 解析不到目标")
            else:
                if res != rel:
                    inbound[res].add(rel)
                if heading:
                    check_heading(res, heading, rel)

        # ---------- near-duplicate signature ----------
        if not is_index and not is_memory:
            headings = " ".join(re.findall(r"^#{2,3}\s+(.+)$", body, re.M))
            sig_text = norm_text(str(fm.get("summary", "")) + headings[:400])
            sig = {sig_text[i:i + 4] for i in range(max(0, len(sig_text) - 3))}
            if sig:
                sigs[rel] = sig

    for title, paths in titles.items():
        if len(paths) > 1 and title:
            add("warning", "duplicate-title", ",".join(paths), f"标题重复：{title}")

    # near-duplicate pages by summary+headings 4-gram Jaccard
    items = list(sigs.items())
    for i in range(len(items)):
        a, sa = items[i]
        for j in range(i + 1, len(items)):
            b, sb = items[j]
            if len(sa) < 12 or len(sb) < 12:
                continue
            inter = len(sa & sb)
            if inter == 0:
                continue
            jac = inter / len(sa | sb)
            if jac >= 0.55:
                add("warning", "near-duplicate", f"{a} <> {b}", f"summary+小节标题相似度 {jac:.2f}，检查是否应合并/改成指针")

    # ---------- health statistics: dead links / orphaned / unfiled fragments ----------
    notes = [
        r
        for r in md_files
        if posixpath.basename(r) != "index.md"
        and not r.startswith("knowledge/memory/")
        and "/_archive/" not in r
    ]
    index_files = {r for r in md_files if posixpath.basename(r) == "index.md"}

    def is_root_stray(r: str) -> bool:
        return r.count("/") == 1 and posixpath.basename(r) != "index.md"

    orphaned = sorted(r for r in notes if not inbound.get(r))
    index_linked = {r for r in notes if any(src in index_files for src in inbound.get(r, set()))}
    unfiled = sorted(r for r in notes if is_root_stray(r) or r not in index_linked)
    index_only = sorted(
        r
        for r in notes
        if inbound.get(r) and all(src in index_files for src in inbound.get(r, set()))
    )
    dead_links = [
        {"path": x["path"], "code": x["code"], "message": x["message"]}
        for x in issues
        if x["code"] in ("broken-wikilink", "broken-mdlink")
    ]
    health = {
        "notes_checked": len(notes),
        "dead_links": len(dead_links),
        "orphaned": len(orphaned),
        "unfiled": len(unfiled),
        "index_only": len(index_only),
        "dead_link_items": dead_links,
        "orphaned_paths": orphaned,
        "unfiled_paths": unfiled,
        "index_only_paths": index_only,
    }

    errors = sum(1 for x in issues if x["level"] == "error")
    warnings = sum(1 for x in issues if x["level"] == "warning")
    result = {
        "checked_md": len(md_files),
        "errors": errors,
        "warnings": warnings,
        "by_code": dict(Counter(x["code"] for x in issues)),
        "issues": issues,
        "health": health,
    }
    out = KB / "eval" / "results" / "lint.json"
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(json.dumps(result, ensure_ascii=False, indent=2), encoding="utf-8")

    if "--json" in sys.argv:
        print(json.dumps(result, ensure_ascii=False, indent=2))
    else:
        print(
            f"kb_lint: {len(md_files)} md checked, errors={errors}, warnings={warnings}, "
            f"dead_links={health['dead_links']}, orphaned={health['orphaned']}, "
            f"unfiled={health['unfiled']}, index_only={health['index_only']}"
        )
        for x in issues:
            if x["level"] == "error":
                print(f"  ERROR [{x['code']}] {x['path']}: {x['message']}")
        shown = 0
        for x in issues:
            if x["level"] == "warning":
                if shown < 25:
                    print(f"  warn  [{x['code']}] {x['path']}: {x['message']}")
                shown += 1
        if shown > 25:
            print(f"  ... {shown - 25} more warnings -> {out}")
    return 1 if errors else 0


if __name__ == "__main__":
    raise SystemExit(main())
