# 技术架构文档 — 个人知识库（kb）

本文描述 `D:\luoqing_proj\kb` 的**实现架构、执行过程与运行机制**。README 负责“怎么用”，本文负责“怎么运转、为什么这样运转、排障看哪里”。

> 当前接入：Claude Code hooks + MCP；后台维护：Windows 计划任务 `PersonalKB-Maintenance`（每天 09:30）+ Claude Agent SDK 修复 loop + 飞书机器人通知。

---

## 1. 定位与设计原则

| 原则 | 实现 |
|---|---|
| 有结论才写 | 所有自动写入先过 `judgeConclusion` 门控，宁可漏记不写错 |
| 分层注入、按需展开 | 常驻记忆（每轮注入）+ 词法召回（按问题注入）；不整库加载 |
| 渐进式披露 | 索引 → 标题摘要 → 摘要片段 → 完整笔记 |
| 不删除只留痕 | 矛盾结论划线取代；旧稿归档到 `_archive/superseded/` 并标 `status: superseded` |
| 数据与能力分离 | 引擎/工具/文档进 git；`knowledge/`、`assets/`、`archive/`、`eval/cases/*`、`eval/results/*` 等个人数据被 `.gitignore` 排除 |
| 可观测、可回归 | 所有写入有门控和评测用例；线上问题用 `kb_incident.mjs` 沉淀，进入 `kb_eval.mjs`；每天定时维护 |

---

## 2. 总览

```
┌──────────────────────────────────────────────────────────────────────┐
│                         Claude Code 会话                             │
│  .claude/settings.json hooks        .mcp.json (kb MCP server)        │
│  SessionStart / UserPromptSubmit /  PostToolUse / PreCompact /       │
│  Stop / SessionEnd                   kb_query/kb_note/...            │
└───────────────┬──────────────────────────────┬───────────────────────┘
                │ stdin JSON                   │ stdio MCP
                ▼                              ▼
     tools/kb_hook.mjs                 dist/cli.js mcp
                │                              │
                └──────────────┬───────────────┘
                               ▼
                    src/core/engine.ts (KbEngine)
       ┌───────────────┬───────────────┬───────────────┐
       ▼               ▼               ▼               ▼
   recall.ts      distill.ts +     router.ts       memory.ts
   词法召回        judgeConclusion  路由/合并/取代    常驻记忆
       │               │               │               │
       └───────────────┴───────┬───────┴───────────────┘
                               ▼
                     knowledge/**/*.md  (wiki 根)
                     .kb/               (会话/索引/统计/临时)

后台维护（每天 09:30，Windows 计划任务 PersonalKB-Maintenance）
  tools/kb_maintenance.cmd
    → node tools/kb_maintenance.mjs
        1. 清理 .kb/tmp
        2. kb_lint.py --json（含 health 健康统计）
        3. 有 error → Claude Agent SDK query() 修复 loop（最多 5 轮）
        4. kb_auto_incidents.mjs 从新结束会话自动沉淀 eval 用例（通过→incidents.jsonl，未通过→pending）
        5. kb_eval.mjs（检索/门控/lint/脆弱步骤）
        6. 飞书机器人 webhook 汇总通知（只发一条）
        7. 写 eval/results/maintenance-latest.json + maintenance.log
```

---

## 3. 目录与运行时数据

### 3.1 仓库目录

```
kb/
├─ ARCHITECTURE.md           # 本文
├─ README.md                 # 使用 SOP
├─ VOCABULARY.md             # 受控词表说明（人读）
├─ vocabulary.json           # 受控词表（机器校验）
├─ kb.config.json            # 引擎配置
├─ src/
│  ├─ cli.ts                 # 命令行入口：init/recall/note/memory/hook/mcp/doctor/...
│  ├─ core/                  # 引擎核心：engine/recall/distill/router/store/memory/...
│  ├─ adapters/              # harness 适配器：claude-code/codex/qoder/workbuddy/trae/simple
│  └─ mcp/                   # MCP server + 工具定义
├─ dist/                     # tsc 编译产物（不入库；hooks/MCP/eval 直接跑这里）
├─ tools/
│  ├─ kb_lint.py             # 结构/frontmatter/断链/近重复 + health 统计
│  ├─ kb_eval.mjs            # 回归评测（检索 + 门控 + lint + fragile-step）
│  ├─ kb_incident.mjs        # 事故回灌（写入 eval/cases/incidents.jsonl）+ sync 台账
│  ├─ kb_auto_incidents.mjs  # 会话自动沉淀 eval 用例（通过→incidents，未通过→pending）
│  ├─ kb_maintenance.mjs     # 后台维护主流程（Agent SDK loop + 飞书）
│  ├─ embed_worker.mjs       # 本地 embedding 一次性子进程（transformers.js/ONNX）
│  ├─ embed_daemon.mjs       # 本地 embedding 常驻服务（127.0.0.1 HTTP，闲置自动退出）
│  ├─ embed_daemon.cmd       # 开机常驻入口（--idle=0；由 Startup 文件夹 kb-embed-daemon.vbs 拉起）
│  ├─ kb_fix_prompt.md       # 修复 agent 系统提示词
│  ├─ kb_task_status.mjs     # 查看计划任务状态与最近维护结果
│  ├─ kb_hook.mjs            # Claude Code hook 包装器
│  └─ kb.cmd / kb / kb_maintenance.cmd / kb_task_status.cmd
├─ eval/
│  ├─ README.md              # 评测与事故回灌 SOP
│  ├─ cases/                 # retrieval.jsonl / gate.jsonl / incidents.jsonl（不入库）
│  ├─ results/               # latest.json/latest.md/lint.json/maintenance-*.json/log（不入库）
│  └─ INCIDENTS.md           # 事故台账（不入库）
├─ knowledge/                # wiki 正文（不入库；只允许 .md）
│  ├─ index.md               # L0 总索引
│  ├─ memory/                # 常驻记忆：MEMORY.md / USER.md
│  ├─ <domain>/...           # 各域笔记 + 每级 index.md
│  └─ _archive/superseded/   # 被取代旧稿（不参与召回）
├─ assets/ archive/ .kb/     # 附件 / 旧资料 / 运行时（都不入库）
└─ package.json package-lock.json tsconfig.json vitest.config.ts test/ scripts/
```

### 3.2 运行数据（`.kb/`，永不放入 `knowledge/`）

| 路径 | 内容 |
|---|---|
| `.kb/cache/index.json` | 页面索引缓存（frontmatter/标题/正文，按 mtime 失效） |
| `.kb/cache/embeddings.json` | 向量缓存（每页一条 512 维 Float32 base64 + mtime/size/hash，仅 hybrid 模式） |
| `.kb/state/embed-daemon.json` | embedding daemon 的端口/pid/模型信息（daemon 退出时删除） |
| `.kb/sessions/<id>.json` | 会话状态：prompts（含 hitPaths）、notes、touched、recalledPaths、adoptedPaths、announced |
| `.kb/sessions/.active.json` | 当前活跃会话指针 |
| `.kb/state/stats.json` | 页面统计：recalls / writes / adopted / contradictions |
| `.kb/state/kb.log.jsonl` | 运行日志 |
| `.kb/state/kb.lock` | 会话写入锁（跨进程串行） |
| `.kb/tmp/` | 原子写临时目录；计划任务只清理这里 |
| `.kb/quarantine/` | `doctor --fix` 隔离的非法文件 |

### 3.3 知识库文件模型

- 每个页面是带 frontmatter 的 Markdown；**每个目录必须有 `index.md`**。
- 必填 frontmatter（`kb_lint.py` 强校验）：`id`、`title`、`summary`、`tags`、`level`、`parent`、`created`、`updated`、`revision`、`confidence`。
- 受控词表字段（`vocabulary.json`）：`type`、`domain`、`status`（见 `VOCABULARY.md`）。
- `status: superseded` 的页面必须位于 `knowledge/_archive/superseded/`；`_archive/` 不参与召回。
- `memory/MEMORY.md`、`memory/USER.md` 每轮注入，硬预算 4000 / 2000 字。

---

## 4. 引擎核心（`src/core/`）

| 模块 | 职责 |
|---|---|
| `engine.ts` | `KbEngine`：hook 生命周期、召回、写入、flush、endSession、演化、doctor |
| `recall.ts` | 词法召回、分层渲染、按路径召回（`paths:` frontmatter） |
| `distill.ts` | 结论门控 `judgeConclusion`、显式标记提取 `extractExplicitNotes`、transcript 蒸馏 `distillTranscript` |
| `router.ts` | 结论路由（复用已有页面/推断目录）、按页合并写入 |
| `store.ts` | Markdown 读写、frontmatter 解析/序列化、索引缓存、目录索引重建 |
| `memory.ts` | 常驻记忆读写（原子批次、字符预算） |
| `evolve.ts` | 统计、取代检测 `findSupersession`、划线取代 `supersedeBullet`、晋升/衰减 pass |
| `compress.ts` | 页面超限压缩/归档 |
| `references.ts` | 大细节降级到 `references/` 活页 |
| `curator.ts` | 碎片页面合并（`curate`） |
| `transcript.ts` | 读取 Claude Code/Codex/通用 transcript 格式 |
| `lint.ts` | 引擎侧 lint（doctor 用） |
| `config.ts` | 配置加载、路径解析、`dataPaths()` |
| `types.ts` | 领域类型 |

适配器（`src/adapters/`）：把各 harness 的事件载荷翻译为统一事件（`start` / `prompt` / `file` / `compact` / `note` / `stop` / `end`），行为只在 `engine.ts` 实现，避免多 harness 行为漂移。当前默认只启用 Claude Code。

---

## 5. Claude Code hooks 与执行过程

工作区根 `.claude/settings.json` 里的 hook 统一调用：

```
"C:\Program Files\nodejs\node.exe" "D:\luoqing_proj\kb\tools\kb_hook.mjs" claude-code <event>
```

`kb_hook.mjs` 设置 `KB_CONFIG / KB_ROOT / KB_DATA_DIR` 后转交 `dist/cli.js hook claude-code <event>`，从 stdin 读 JSON 载荷。任何异常都静默退出（`KB_HOOK_VERBOSE=1` 才打印错误），绝不打断会话。

| Claude Code 事件 | 内部 kind | KbEngine 行为 |
|---|---|---|
| `SessionStart`（startup/resume/clear/compact） | `start` | `startSession()`：创建或复用会话，写 `.kb/sessions/<id>.json` 与 `.active.json`；若有不同 harness 的未结束会话先标 ended |
| `UserPromptSubmit` | `prompt` | `onPrompt()`：① 组装常驻记忆块（压力 ≥85% 时附提醒）；② 提取用户消息里的显式结论（`kb:` / `结论：`）记入 `session.notes`；③ 执行词法召回；④ `renderTieredHits` 生成「片段 + 标题摘要」注入块；⑤ 记录 `stats.recalls`、`session.prompts[].hitPaths`、`session.recalledPaths`；⑥ 输出到 stdout 注入上下文 |
| `PostToolUse`（matcher `Read\|Write\|Edit\|MultiEdit`） | `file` | `onFileAccess()`：按页面的 `paths:` glob 匹配当前文件，仅首次命中注入标题摘要；记录 `session.announced` 去重、`stats.recalls`、`recalledPaths` |
| `PreCompact` | `compact` | `flushSession()`：把目前 `session.notes` 和 prompts 中的显式结论过门控并写入；**清空 `notes/prompts`** 防止后续 Stop 重复写；不读 transcript（半写状态） |
| `Stop` / `SessionEnd` | `stop` / `end` | `endSession()`：汇总 notes + 显式标记 + transcript 蒸馏（只取会话开始时间之后的用户消息与显式行）→ `filterAccepted`（置信度阈值 + 去重）→ `autoUpdateMemory` → `routeConclusions` + `applyRoutedConclusions` → 更新 `adoptedPaths`/`stats` → `demoteOverflowingPages` → `evolveAfterSession` → `lintKb` → 标记 ended → 写报告 |

`sessionHitSummaries()`（`kb stats --sessions`）基于会话文件的 `prompts[].hitPaths`、`recalledPaths`、`adoptedPaths` 计算：prompt 命中率、平均命中条数、页面采纳率。

---

## 6. 召回机制（`src/core/recall.ts`）

- **默认词法检索**，不依赖向量库；中英 token 化（bigram + 稀有编号 token）。
- 打分器由 `recallScorer` 选择：`lexical`（默认，见下）/ `bm25`（Okapi BM25 k1=1.2 b=0.75，同字段权重）/ `hybrid`（词法分 + 向量分）。
- 跳过 `_archive/`（除非 `includeArchive`）、`memory/`（已每轮注入）、index 页（除非 `includeIndex`）。
- 打分（单页，`lexical`）：

```
score = title_bigram*3.0 + summary_bigram*1.8 + tag_overlap*1.5
      + heading_bigram*1.2 + body_bigram*1.0
      + exact_title_match(2.0)
      + rare_token_boost（含数字的 token，df <= max(3, 2%·页面数)，每命中 +3.0）
      - level*0.05 - is_index*0.25
```

- 父目录 `index.md` 若在候选集，额外加 `子页得分 * 0.12`。
- 低于 `minRecallScore`（1.5）丢弃；`limit` 默认 max(5, snippet+index)。

### 6.1 向量召回（可选，`hybrid`）

- **模型**：本地 ONNX `Xenova/bge-small-zh-v1.5`（q8，512 维），经 `@huggingface/transformers@4.x` → `onnxruntime-node` 在 CPU 推理；首次运行从 HuggingFace 下载到 `node_modules/@huggingface/transformers/.cache/`。
- **缓存** `.kb/cache/embeddings.json`：每页一条向量（`title+summary+tags+headings+正文前1500字`，CLS pooling + 归一化，Float32 base64），带 `mtimeMs/size/hash`；按 mtime/size 增量刷新，hash 相同复用；跳过 `index.md`、`memory/`、`_archive/`。
- **后端** `embedProvider`：
  - `local`：`tools/embed_worker.mjs` 一次性子进程（每次 ~1s，加载模型开销）。
  - `daemon`：`tools/embed_daemon.mjs` 常驻进程，监听 `127.0.0.1:<随机端口>`（`GET /health`、`POST /embed`），端口/pid 写 `.kb/state/embed-daemon.json`，闲置 30 分钟自动退出；首次调用自动拉起（约 0.6s）。同步 HTTP 通过 `worker_threads` + `SharedArrayBuffer` + `Atomics.wait` 桥接（`recall()` 是同步函数）。
  - **开机常驻**：`tools/embed_daemon.cmd`（`--idle=0` 不自动退出）放在用户 Startup 文件夹的 `kb-embed-daemon.vbs` 里隐藏启动；`kb embed-daemon --status` 查看、`--stop` 停止。daemon 已运行时 `ensureDaemon()` 直接复用，不再另起。
- **融合**：`final = lexical + embedWeight * cos * 10`，仅当 `cos >= embedMinSimilarity` 且非 index 页才加向量分；词法结果保持原阈值/排序，向量候选单独并入；embedding 失败自动降级 `worker → lexical`。
- **实测**（`scripts/recall_bench.mjs`，seed 22 + 口语改写 16 条）：hybrid 22/22 + 15/16（MRR 0.794 / 0.792），词法 22/22 + 14/16（0.750 / 0.734），BM25 22/22 + 14/16（0.798 / 0.690）；daemon 单次 embed 往返 ~30–80ms。
- **命令**：`kb embed [--rebuild]` 重建缓存；`kb embed-daemon [--status|--stop]` 管理常驻进程；bench `node scripts/recall_bench.mjs --scorer=hybrid`（`KB_BENCH_PROVIDER=daemon` 走 daemon）。
- 默认 `embedProvider: off`，不开启时行为与纯词法完全一致。
- 三层注入：
  1. 常驻记忆（`memoryBlock`）
  2. 前 `snippetHitCount`（2）条：标题 + tags + 最多 3 条摘要片段（≤220 字）
  3. 后 `indexHitCount`（4）条：仅标题 + 80 字摘要
- 输出块标题 `## Knowledge base hits (from knowledge-base-harness)`；末尾提示用 kb 工具读全文。

---

## 7. 写入机制

### 7.1 结论门控 `judgeConclusion`

只接受“已确认 / 实测 / 修复 / 有证据”的陈述：

- 拒绝：长度 <8、问句（以 `?`/`？` 结尾）、开放式开头（我觉得/要不要/怎么/why…）、试探词（试试/看看/待定/确认一下/待确认…）、纯告诫（别乱改/注意一下/小心点…）、含糊词（可能/也许/大概/maybe/probably…）。
- 置信度：`high` 需要明确结果词（确认/修复/实测/根因是…）且有证据特征（commit sha、PR/MR、日期、反引号代码、文件名、测试数），或显式通道（`kb_note`/`kb:`/`结论：`）；仅规则词（必须/不能/禁止…）最高 `medium`；其余 `low`。
- 不满足 `minConclusionConfidence`（`medium`）的丢弃。

### 7.2 显式通道与自动蒸馏

- 显式优先：MCP `kb_note`、CLI `kb note`、用户消息中的 `kb: ...` / `结论：...`（`extractExplicitNotes`）。
- transcript 蒸馏（`distillTranscript`）：显式行来自双方；隐式句子**只取 user 消息**且必须 `confidence === 'high'`；assistant 普通叙述不入库。
- `engine.endSession` 会把 transcript 消息按会话 `startedAt` 截断（只取本会话开始后 ±2s），避免 Stop 重复蒸馏历史消息生成 `d.md` 这类碎片。

### 7.3 路由与写入

- `routeConclusions`：先按结论文本召回找已有叶页；score ≥ 1.2 复用该页；否则按文本/tags 推断目录（目录名匹配，score ≥2 且深度 ≤ maxDepth），否则根目录。
- `applyRoutedConclusions`：按页聚合；新页用 `createPage`（自动更新父目录 index.md）；向 `## 结论` 追加 bullet（`mergeBullets` 去重，revision+1）。
- 取代：`findSupersession` 判定「同主题 + 有修订标记（改为/不再/instead…）+ 各自有独有词」→ 旧 bullet 划线 `~~...~~ (日期 已被取代：新文本)`，保留审计痕迹；`supersedes` 参数可显式指定；匹配歧义时拒绝而不是误划。
- 自动记忆 `autoUpdateMemory`：`autoMemory=true` 时，从已接受结论中挑选 high（或显式来源）且含环境/规则/偏好关键词的，每会话最多 2 条，写入 `MEMORY.md` 或 `USER.md` 的 `## 自动记忆`；超预算则跳过。
- 采纳统计：页面在本会话被召回（`recalledPaths`）且被写入（`touched`/`adoptedPaths`）→ `recordAdoption`。

### 7.4 页面治理

- 页面超过 `maxPageBytes`（80KB）→ `compressPage` 压缩/归档；目标 60KB，单节 bullet 上限 40。
- `demoteOverflowingPages`：本会话触碰的页若 `## 细节` ≥800 字，原文移到 `references/` 活页并留指针。
- `evolveAfterSession`：晋升候选（重复主题）→ playbook 页；报告冷页；不自动删除。
- 被取代/废弃文档必须移到 `knowledge/_archive/superseded/`，frontmatter `status: superseded`、`superseded_by: ...`。

---

## 8. MCP 工具（`dist/cli.js mcp`）

注册于工作区根 `.mcp.json`：`kb`（stdio）。

| 工具 | 作用 |
|---|---|
| `kb_query` | 召回 top-N 页面并渲染（maxChars 6000）；记录 recall/adoption 上下文 |
| `kb_index` | 不传 query → 整棵 wiki 树；传 query → 标题+摘要列表 |
| `kb_read` | 按 wiki 相对路径读原文；标记 recalled |
| `kb_note` | 记录一条已定结论；支持 `evidence/target/supersedes`；被门控拒绝时返回提示 |
| `kb_memory` | 读/原子批量写 `MEMORY.md` 或 `USER.md`（add/patch/remove） |
| `kb_tree` | 输出目录树 |

MCP 侧召回/写入通过 `engine.markRecalled` 与 `recordManualWrites` 挂到活跃会话，使纯 MCP 会话也有 `hitPaths` 与采纳率。

---

## 9. 质量检查 `tools/kb_lint.py`

入口：`py -3 -X utf8 tools/kb_lint.py [--json]`；输出写 `eval/results/lint.json`；退出码 0=无 error，1=有 error。

### 9.1 校验码

| 级别 | code | 含义 |
|---|---|---|
| error | `non-md-in-knowledge` | knowledge/ 只允许 .md |
| error | `missing-folder-index` | 目录缺 index.md |
| error | `missing-frontmatter` | 缺 frontmatter |
| error | `missing-fm-field` | 缺必填字段 |
| error | `bad-type` / `bad-domain` / `bad-status` | 不在受控词表 |
| error | `level-mismatch` | level ≠ 路径深度 |
| error | `duplicate-id` | id 重复 |
| error | `broken-wikilink` / `broken-mdlink` | `[[...]]` / `[..](...)` 解析不到 |
| error | `superseded-not-archived` | superseded 不在 `_archive/superseded/` |
| warning | `summary-too-long`（>200）、`domain-not-in-tags`、`verified-without-date`、`date-in-filename`、`archive-without-status`、`missing-heading-anchor`、`duplicate-title`、`near-duplicate`（summary+二级/三级标题 4-gram Jaccard ≥0.55） |

### 9.2 `health` 健康统计（写入 lint.json）

统计对象 `notes` = `knowledge/**/*.md` 去掉 `index.md`、`memory/`、`_archive/`。

| 字段 | 定义 |
|---|---|
| `notes_checked` | 参与统计的笔记数 |
| `dead_links` | `issues` 中 `broken-wikilink` + `broken-mdlink` 数量；明细 `dead_link_items` |
| `orphaned` | 没有任何入链（wikilink/mdlink）的笔记；`orphaned_paths` |
| `unfiled` | 未归档碎片：根目录零散 `.md`（`knowledge/x.md` 且非 index.md），或 **没有任何 `index.md` 链接到它** 的笔记；`unfiled_paths` |
| `index_only` | 有入链但来源**全是** `index.md`（无同层笔记互链）的笔记；`index_only_paths` |

`kb_lint.py` 另外把这几项以一行摘要打印到非 `--json` 输出。

---

## 10. 评测与事故回灌

### 10.1 用例来源（`eval/cases/`，个人数据不入库）

| 文件 | 内容 |
|---|---|
| `retrieval.jsonl` | `{id, query, expect[], forbid[], limit?, note}`；expect 必须出现在 top-k，forbid 不得出现（`/` 结尾为目录前缀） |
| `gate.jsonl` | `{id, text, expect: accept\|reject, note}` |
| `incidents.jsonl` | `kb_incident.mjs add` 追加，自动并入评测 |

`incidents.jsonl` 的 `kind` 映射：

- `missed-reference` / `rework` → retrieval（expect）
- `false-trigger` → retrieval（forbid，可带 expect）
- `gate` → gate（text + expected）
- `fragile-step` → 仅校验 `--script` 指向文件存在（相对 kb 或工作区根）

### 10.2 `tools/kb_eval.mjs` 执行流程

1. 读取 `retrieval.jsonl`、`gate.jsonl`、`incidents.jsonl`，组装 retrievalCases / gateCases / fragile 列表。
2. 每个 retrieval 用例：`spawnSync(node dist/cli.js recall <query> --json --limit N)`（使用独立 `KB_DATA_DIR=eval/.data`，不污染 `.kb`）；校验 expect/forbid。
3. 每个 gate 用例：动态 import `dist/core/distill.js` 的 `judgeConclusion(text)`，比对 `accepted` 与 expect。
4. 调 `kb_lint.py --json`，`errors === 0` 才 PASS。
5. fragile-step：检查脚本存在。
6. 汇总写 `eval/results/latest.json` 与 `latest.md`；全部通过退出 0，否则 1。

**触发时机**：仅在后台维护 `kb_maintenance.mjs` 中调用（每天 09:30 计划任务，以及手动运行 `node tools/kb_maintenance.mjs` / `node tools/kb_eval.mjs`）。会话 hooks 不跑评测。

### 10.3 `tools/kb_incident.mjs`

- `add --kind <kind> ...`：校验必填参数；追加一行到 `incidents.jsonl`；首次创建 `eval/INCIDENTS.md` 台账并追加记录。
- `list`：列出已有事故。
- 回灌闭环：事故 → `incident.mjs` → 下次 `kb_eval` 自动纳入 → 失败复现 → 改规则（`src/core/distill.ts` / `recall.ts` / 配置）或改脚本（`tools/*`）→ 重建 `dist/` → 重跑单测与 eval。

---

## 11. 后台维护流水线 `tools/kb_maintenance.mjs`

### 11.1 触发

- Windows 计划任务 `PersonalKB-Maintenance`：每天 09:30（`MSFT_TaskDailyTrigger`，`DaysInterval=1`，`StartBoundary=2026-12-24T09:30:00`）。
- 动作：`D:\luoqing_proj\kb\tools\kb_maintenance.cmd` → `"C:\Program Files\nodejs\node.exe" "%~dp0kb_maintenance.mjs" %*`。
- 手动：`node tools/kb_maintenance.mjs`，或 `Start-ScheduledTask -TaskName 'PersonalKB-Maintenance'`。
- 参数：`--no-agent` 跳过 Agent 修复；`--no-feishu` 不发通知；`--max-rounds=N` 覆盖轮次上限（默认 5）。

### 11.2 详细执行步骤

```
startedAt = now
① 清理 .kb/tmp（只删临时文件，不碰 sessions / knowledge / assets）
② runLint() → py -3 -X utf8 tools/kb_lint.py --json
   解析 JSON；无 health 时补默认；记录 initialLint{errors,warnings,by_code}
③ 若未传 --no-agent 且 lint.errors > 0：
   for round = 1..MAX_ROUNDS:
       r = runAgentFixRound(round, lint)
       (lintRun, lint) = runLint()
       rounds.push({ round, agent: {
           ok, durationMs, toolCalls, tools[], transcript[], conclusion, result{},
           error? }, afterLint{ok,errors,warnings,by_code} })
       if (r.ok && lint.errors === 0) break
   若未进入循环且仍有 error（仅 --no-agent 场景之外不会发生），补一条 skipped 轮次
④ evalRun = node tools/kb_eval.mjs；读 eval/results/latest.json 为 evalSummary
⑤ 组装 result（ok = lintRun.ok && evalRun.ok）
⑥ notifyFeishu(result) → 写 result.feishu
⑦ 归档本次完整运行 → eval/results/agent-runs/<runAt 去冒号点>.json（含 rounds/transcript/sessionId）
⑧ 写 eval/results/maintenance-latest.json
⑨ 追加 eval/results/maintenance.log 一行
⑩ stdout 打印精简摘要 JSON（不含完整 transcript）
⑪ exit(result.ok ? 0 : 1)
```

> 注意：`lintRun.ok` 是**最终** lint 结果；`fixedByAgent = rounds.length === 0 ? !NO_AGENT : lint.errors === 0`；`result.agent = {skipped, rounds: rounds.length, fixed}`。`maintenance-latest.json` 只保留最近一次运行；历史完整记录在 `eval/results/agent-runs/`。

### 11.3 Agent SDK 修复 loop（`runAgentFixRound`）

- 依赖：`@anthropic-ai/claude-agent-sdk`（devDependencies，`^0.3.358`）。
- 系统提示：读 `tools/kb_fix_prompt.md`（要求按受控词表补 frontmatter；污染/截断/残留笔记 move 到 `knowledge/_archive/superseded/` 并改 frontmatter；清理旧索引链接、补归档索引链接；修复断链/补链；禁止 rm 正文、禁止改源码/配置、禁止 git commit；每轮修完重跑 lint 与 eval）。
- 用户提示：第 N 轮 + `formatLintForAgent(lint)`（errors ≤40 条明细 + by_code）+ 要求直接修复并验证。
- `query({ prompt, options })` 关键参数：

| 参数 | 值 |
|---|---|
| `cwd` | `D:\luoqing_proj\kb` |
| `env` | `CLAUDE_CONFIG_DIR`（或 `~/.claude`）下 `settings.json` 的 `env` 合并进 `process.env`（`ANTHROPIC_BASE_URL/API_KEY/MODEL` 等） |
| `settingSources` | `[]`（隔离，不加载工作区/用户 hooks/CLAUDE.md） |
| `tools` / `allowedTools` | `['Read','Write','Edit','Glob','Grep','Bash']` |
| `maxTurns` | 40 |
| `maxBudgetUsd` | 3.0 |
| `persistSession` | true（完整会话写入 `CLAUDE_CONFIG_DIR/projects/D--luoqing-proj-kb/<session_id>.jsonl`；`rounds[].agent.sessionId` 可对应） |
| `systemPrompt` | `{type:'custom', prompt: kb_fix_prompt.md}` |
| `abortController` | 8 分钟超时 abort |

- 事件处理：`system/init` 记录模型、工具与 `session_id`；`assistant` 记录 `tool_use`（工具名 + file_path/path/pattern/command 截 200 字）与文本块；`result` 记录 `{subtype,numTurns,totalCostUsd,isError,sessionId}`。异常/超时返回失败但不断流程。
- 一轮结束立即重新 lint，错误清零则停止；否则进入下一轮。

### 11.3.1 会话记录在哪里看

1. **完整会话 JSONL**（`persistSession: true`）：
   `D:\Program Files\claude-code\config\projects\D--luoqing-proj-kb\<session_id>.jsonl`
   （由 `CLAUDE_CONFIG_DIR` 决定；`session_id` 见 `rounds[].agent.sessionId` / `result.sessionId`）。包含 prompt、工具调用输入输出、助手文本与 token/cost 元数据；可直接打开或 `claude --resume <session_id>`。
2. **每次运行的归档**：`eval/results/agent-runs/<runAt>.json`（`runAt` 的 `:`/`.` 替换为 `-`，如 `2026-12-25T05-39-33-399Z.json`）。包含该次 `initialLint`、最终 `lint`/`health`、`eval`、`agent`、`rounds`（每轮 `tools[]`、`transcript` 末 60 行、`conclusion`、`sessionId`、`result`）、`cleanup`、`feishu`。`eval/results/*` 已 gitignore，不入库。
3. **最近一次摘要**：`eval/results/maintenance-latest.json`（`agentArchive` 指向本次归档）与 `maintenance.log`；`node tools/kb_task_status.mjs` 打印摘要、轮次、sessionId、归档路径。

### 11.4 飞书通知

- 配置：`kb.feishu.local.json`（已 `gitignore`，字段 `webhook`、`secret`）或环境变量 `KB_FEISHU_WEBHOOK` / `KB_FEISHU_SECRET`。
- 签名：`stringToSign = timestamp + "\n" + secret`，`sign = base64(HMAC-SHA256(stringToSign, ""))`；`timestamp` 为秒级字符串。
- 请求体：

```json
{
  "timestamp": "1766...",
  "sign": "...",
  "msg_type": "text",
  "content": { "text": "【kb 维护】PASS/FAIL · UTC 时间\n..." }
}
```

- 发送顺序：DNS 解析 IPv4 地址 → 逐个用 `https.request`（显式 `hostname=ip`、`servername=域名`、`Host=域名`）尝试 → 全部失败则用系统 `curl.exe` 兜底（计划任务非交互会话里 Node 可能 `ECONNREFUSED`，curl 走另一网络栈可成功）→ 失败时 `result.feishu = {ok:false,status,error}`。
- 消息内容（`buildFeishuText`，截断 8000 字）：
  1. 标题 + 状态 + 耗时
  2. 运行过程：清理 tmp 数量 → 初始 lint errors/warnings → Agent 修复轮次（每轮工具调用数/耗时/修复后 errors/错误）→ 最终 lint 状态 → 健康检查五指标 → eval 状态与 retrieval/gate/fragile
  3. 剩余 lint errors（≤12 条，其余指向 lint.json）
  4. 未归档碎片（仅在跳过 Agent 或无轮次时显示，≤10 条）
  5. Agent 各轮结论（每轮 ≤1500 字，汇总 ≤8000）
- **每个维护周期只调用一次 `notifyFeishu`，且在所有修复轮次和 eval 完成后**。

### 11.5 结果文件

`eval/results/maintenance-latest.json` 主要字段：

```jsonc
{
  "runAt": "ISO 时间",
  "durationMs": 0,
  "ok": true,                    // lintRun.ok && evalRun.ok
  "maxRounds": 5,
  "initialLint": {"errors":0,"warnings":0,"by_code":{}},
  "lint": {"ok":true,"durationMs":0,"errors":0,"warnings":0,"by_code":{},
           "health":{"notes_checked":0,"dead_links":0,"orphaned":0,"unfiled":0,"index_only":0,
                      "orphaned_paths":[],"unfiled_paths":[],"index_only_paths":[]}},
  "eval": {"ok":true,"durationMs":0,
           "summary":{"ok":true,"retrieval":"23/23","gate":"35/35","fragile":"1/1"},
           "output":[]},
  "agent": {"skipped":false,"rounds":0,"fixed":true},
  "rounds": [{"round":1,"agent":{"ok":true,"durationMs":0,"sessionId":"<uuid>","toolCalls":0,"tools":[],"transcript":[],"conclusion":"","result":{},"error":""},"afterLint":{"ok":true,"errors":0,"warnings":0,"by_code":{}}}],
  "cleanup": {"tmpFilesRemoved":0,"errors":[]},
  "feishu": {"ok":true,"status":200,"body":"{\"code\":0,...}"},
  "agentArchive": "eval/results/agent-runs/<runAt>.json"
}
```

`maintenance.log` 行格式：

```
<ISO时间> <PASS|FAIL> init=<n>e rounds=<n> lint=<n>e/<n>w dead=<n> orphan=<n> unfiled=<n> eval=<ok|fail> feishu=<ok|fail> tmp=<n>
```

### 11.6 退出码与任务结果

- 脚本退出码 0 仅当最终 lint 0 error 且 eval 通过；否则 1。
- Windows 计划任务 `LastTaskResult=1` 表示上次维护仍有遗留问题（lint/eval 失败），**不是任务本身故障**；查看 `eval/results/maintenance-latest.json` 的 `lint.errors`/`eval.ok` 定位。

---

## 12. 运行环境与依赖

| 项 | 值 |
|---|---|
| Node | >=18.18（本机 v24.18.0）；`C:\Program Files\nodejs\node.exe` |
| Python | `py -3`（Windows），用于 `kb_lint.py` |
| Agent SDK | `@anthropic-ai/claude-agent-sdk`（devDependency，供 maintenance 使用） |
| 凭据 | `CLAUDE_CONFIG_DIR`（本机 `D:\Program Files\claude-code\config`）下 `settings.json` 的 `env`：`ANTHROPIC_BASE_URL`、`ANTHROPIC_API_KEY`、`ANTHROPIC_MODEL` 等；`kb_maintenance.mjs` 会把该 env 合并进 SDK 子进程 |
| 时区 | 任务计划本地时间（Windows），`maintenance-latest.json` 的时间戳为 UTC ISO |
| 计划任务 | `PersonalKB-Maintenance`（Daily 09:30，动作 `kb_maintenance.cmd`） |
| 远程 | `https://git.hairoutech.com/luoqing/software_knowledge_base.git`（master）；GitHub 镜像 `knowledge-base-harness`（main） |

---

## 13. 配置 `kb.config.json`（当前值）

| 字段 | 当前值 | 说明 |
|---|---:|---|
| `kbRoot` / `dataDir` / `memoryDir` | `knowledge` / `.kb` / `knowledge/memory` | 相对 kb 目录 |
| `maxPageBytes` / `targetPageBytes` | 80000 / 60000 | 单页硬上限/目标 |
| `maxBulletsPerSection` | 40 | 单节 bullet 压缩阈值 |
| `maxDepth` | 5 | 目录最大深度 |
| `backlinks` | true | 父子自动链接 |
| `layout` | `multi` | 多级目录 |
| `minPromptCharsForRecall` | 4 | 短 prompt 不召回 |
| `minConclusionConfidence` | `medium` | 入库存门槛 |
| `minConclusionChars` | 8 | 最短结论长度 |
| `memoryCharLimit` / `userCharLimit` | 4000 / 2000 | 常驻记忆预算 |
| `injectMemory` | true | 每轮注入记忆 |
| `memoryPressureThreshold` | 0.85 | 记忆压力提醒 |
| `snippetHitCount` / `indexHitCount` | 2 / 4 | 三层注入配额 |
| `pathRecall` | true | 文件路径召回 |
| `minRecallScore` | 1.5 | 召回最低分 |
| `recallScorer` | lexical | 召回打分器：lexical / bm25 / hybrid |
| `embedProvider` | off | 向量来源：off / local（一次性 worker）/ daemon（常驻） |
| `embedModel` / `embedDtype` | Xenova/bge-small-zh-v1.5 / q8 | 本地 embedding 模型与 ONNX 量化 |
| `embedWeight` / `embedMinSimilarity` | 0.35 / 0.42 | 向量分权重 / 余弦阈值 |
| `autoMemory` | true | 会话结束自动写常驻记忆 |

---

## 14. 排障速查

| 现象 | 排查 |
|---|---|
| 计划任务 `LastTaskResult=1` | 看 `maintenance-latest.json` 的 `lint.errors` / `eval.ok`；`node tools/kb_task_status.mjs` 看摘要 |
| 飞书没收到 | 看 `maintenance-latest.json` 的 `feishu`；常见为计划任务下 Node 连接被拒，已用 `curl.exe` 兜底；确认 `kb.feishu.local.json` 存在且未被 git 跟踪 |
| Agent 修复没跑/报错 | 看 `rounds[].agent.error`；确认 `CLAUDE_CONFIG_DIR` settings.json 里有 `ANTHROPIC_*`；SDK 需在 `node_modules` 中已安装 |
| Agent 修复烧完预算 | 每轮 `maxBudgetUsd=3.0`（当前配置）；减少单轮范围或调高预算/轮次；`--max-rounds=N` 可临时调整 |
| lint 报 `unfiled` | 根目录零散 md 或没被任何 index.md 收录；参考 `unfiled_paths` 在对应目录 index.md 补链接 |
| 评测失败 | 看 `eval/results/latest.md` 失败段；检索失败检查 expect/forbid 与召回；门控失败改 `src/core/distill.ts` 的 `judgeConclusion` 后 `npm run build`；lint 失败看 `lint.json` |
| hooks 不生效 | `KB_HOOK_VERBOSE=1` 重跑 `kb_hook.mjs claude-code prompt`；确认 `.claude/settings.json` 指向本 kb 路径 |
| 召回不命中 | 检查页面 frontmatter `title/summary/tags` 是否包含问题关键词；稀有编号 token 是否被写入；`minRecallScore` 是否过高 |

---

## 15. 边界与后续

- 召回是词法 + 手工用例，不是语义向量检索；规模到数千页可再叠加向量召回。
- Agent 修复 loop 只处理 lint error（frontmatter/结构/断链/归档/补链），不改知识正文事实、不动源码/配置、不 git commit；结论写入仍依赖会话或人工。
- 自动蒸馏保守：assistant 普通叙述不入库，需要显式 `kb: ...`、`kb_note` 或用户高置信陈述。
- `tools/kb_migrate.py` 为一次性迁移工具，个人数据不入库。
- hooks 出错静默退出，不打断 Claude Code 会话。
