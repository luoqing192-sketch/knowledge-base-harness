# Software Knowledge Base — Claude Code 个人知识库方案

一个可复用的个人 / 团队知识库解决方案：**Markdown wiki + 常驻记忆 + 按需召回 + 对话后自动蒸馏 + 质量门控 + 评测回灌**。
它以本地知识库目录为中心运行，当前接入 **Claude Code**；其它 agent 的适配器接口在执行层保留，后续可按需接入。

> 设计原则：**知识本身是个人的，能力是通用的**。`knowledge/`、`assets/`、`archive/`、`eval/cases/` 等属于每个人自己的沉淀，不纳入版本库；版本库只保存引擎源码、工具、模板和文档。

## 1. 整体架构原理

```
用户提问
  │
  ▼
Claude Code hooks ──► 引擎（dist/cli.js）
  │                    ├─ SessionStart：注册会话
  │                    ├─ UserPromptSubmit：
  │                    │    ├─ 注入常驻记忆（MEMORY.md / USER.md，有字符预算）
  │                    │    └─ 按问题检索知识库，分层注入（片段 → 标题摘要 → 可读路径）
  │                    ├─ PostToolUse：按页面 paths: 做文件路径召回
  │                    ├─ PreCompact：压缩上下文前先落盘已明确的结论
  │                    └─ Stop / SessionEnd：读 transcript → 结论门控 → 路由 → 合并/取代
  │
  ▼
回答并继续工作（需要时可以调用 MCP kb_note / kb_query 等工具）
```

### 1.1 四层结构

1. **常驻记忆层** `knowledge/memory/`
   - `MEMORY.md`：环境、工具路径、长期约定等每轮都要用的事实；
   - `USER.md`：用户画像、沟通偏好；
   - 每轮注入、硬字符预算（默认 4000 / 2000 字），超预算拒绝写入，需要先腾挪。

2. **按需召回层** `knowledge/**/*.md`
   - 词法召回（中英 bigram + 稀有编号 token 加权），不依赖向量库、离线可用；可选 `bm25` 或 `hybrid`（词法 + 本地 ONNX embedding 向量）打分器；
   - 三层渐进式披露：目录索引只列链接 → 命中页给标题+摘要 → 高相关页给摘要片段；
   - 低于 `minRecallScore` 的结果直接丢弃，避免闲聊触发知识注入。

3. **写入与自维护层**（对话结束时自动执行）
   - 结论门控 `judgeConclusion`：只收已确认 / 实测 / 修复 / 有证据的结论；拒收问句、模糊限定、试探、纯告诫、闲聊；
   - 显式通道优先：`kb_note` 工具、回复或提问中的 `kb: ...` / `结论：...`；
   - transcript 自动蒸馏只接受「用户消息中的高置信结论」和「显式标记行」，不抓取助手长回复里的普通叙述；
   - 结论级去重、矛盾取代（旧条目划线保留）、路由复用已有页面、页面超限自动压缩/归档；
   - **记忆自动更新**：会话结束时把少量高置信、看起来像环境事实/规则/偏好的结论自动追加到 `memory/MEMORY.md` 或 `USER.md`（`autoMemory: true`，受字符预算约束）；
   - 被取代的旧稿移入 `knowledge/_archive/superseded/` 并标 `status: superseded`，召回自动跳过。

4. **评测与演化层** `eval/`
   - 检索回归（expect / forbid）、结论门控回归（accept / reject）、线性脆弱步骤检查；
   - 线上误触发、漏读参考文件、重复返工等问题沉淀为用例，驱动规则或脚本改进。

### 1.2 仓库目录（通用能力）

```
.
├─ ARCHITECTURE.md       # 技术架构文档（实现机制、执行过程、排障速查）
├─ src/                  # 引擎源码（TypeScript：core / adapters / mcp / cli）
├─ dist/                 # 编译产物（运行时由 npm run build 生成，不入库）
├─ test/                 # 引擎单元测试
├─ scripts/              # 开发辅助脚本
├─ tools/
│  ├─ kb_lint.py         # frontmatter 词表、目录索引、断链、近重复 + health 健康统计
│  ├─ kb_eval.mjs        # 回归评测（检索 + 门控 + lint + fragile-step）
│  ├─ kb_incident.mjs    # 线上问题沉淀为用例（事故回灌）+ sync 重建台账
│  ├─ kb_auto_incidents.mjs # 从新结束的会话自动沉淀 eval 用例
│  ├─ kb_maintenance.mjs # 后台维护（清理 + lint + Agent SDK 修复 loop + eval + 飞书）
│  ├─ kb_fix_prompt.md   # Agent SDK 修复 loop 的系统提示词
│  ├─ kb_task_status.mjs # 查看定时任务状态与最近维护结果
│  ├─ kb_hook.mjs        # Claude Code hook 包装器
│  ├─ kb.cmd / kb        # 命令行启动器
│  └─ kb_maintenance.cmd # Windows 计划任务入口
├─ eval/
│  ├─ README.md          # 评测与事故回灌 SOP
│  └─ cases/             # 个人用例目录（内容不入库）
├─ vocabulary.json       # 受控词表（可按团队定制）
├─ VOCABULARY.md         # 词表说明
├─ kb.config.json        # 引擎配置
├─ kb.feishu.local.json  # 飞书机器人配置（webhook + secret，本地文件，不入库）
├─ package.json / package-lock.json / tsconfig.json / vitest.config.ts
└─ .gitignore            # 忽略个人知识、附件、运行时数据和构建产物
```

运行时数据写在 `知识库根目录/.kb/`（sessions / cache / stats / tmp / quarantine），不进入 `knowledge/`；`knowledge/` 只允许 `.md` 文件。

## 2. 配置文件

`kb.config.json`（示例见同目录 `kb.config.example.json`）：

| 字段 | 默认 | 说明 |
|---|---|---|
| `kbRoot` | `knowledge` | wiki 根目录 |
| `dataDir` | `.kb` | 运行时目录 |
| `memoryDir` | `knowledge/memory` | 常驻记忆目录 |
| `maxPageBytes` / `targetPageBytes` | `80000` / `60000` | 单页硬上限与目标大小 |
| `maxDepth` | `5` | 目录最大深度 |
| `minConclusionConfidence` | `medium` | 低于该置信度的结论不入库 |
| `memoryCharLimit` / `userCharLimit` | `4000` / `2000` | 常驻记忆字符预算 |
| `snippetHitCount` / `indexHitCount` | `2` / `4` | 召回片段数 / 标题摘要数 |
| `minRecallScore` | `1.5` | 召回最低分，低于该值不注入 |
| `pathRecall` | `true` | 是否开启文件路径召回（依赖页面 `paths:`） |
| `recallScorer` | `lexical` | 召回打分器：`lexical`（默认）/ `bm25` / `hybrid`（词法+向量）；环境变量 `KB_RECALL_SCORER` 可覆盖 |
| `embedProvider` | `off` | 向量来源：`off`（默认）/ `local`（一次性子进程 `tools/embed_worker.mjs`，每次约 1s）/ `daemon`（常驻 `tools/embed_daemon.mjs`，约 30–80ms，首次自动拉起；开机自启用 `tools/embed_daemon.cmd`，闲置 30 分钟退出可被下次召回自动拉起）；环境变量 `KB_EMBED_PROVIDER` |
| `embedModel` / `embedDtype` | `Xenova/bge-small-zh-v1.5` / `q8` | 本地 embedding 模型与 ONNX 量化（512 维） |
| `embedWeight` / `embedMinSimilarity` | `0.35` / `0.42` | 向量分权重 / 余弦阈值（低于阈值不计分，用于过滤闲聊） |
| `autoMemory` | `true` | 会话结束时自动把高置信的持久结论写入常驻记忆 |

## 3. 使用 SOP

### 3.1 首次初始化

```bash
# 前置：Node.js >= 18.18，Python 3（用于 kb_lint.py）
npm install
npm run build

# 生成知识库骨架和常驻记忆
node dist/cli.js init
# 如果还没有配置文件，可从示例复制：
cp kb.config.example.json kb.config.json
```

初始化后检查：

```bash
node dist/cli.js tree
node dist/cli.js doctor
py -3 -X utf8 tools/kb_lint.py      # Linux/macOS 用 python3
```

### 3.2 接入 Claude Code

1. 在**项目根目录**的 `.claude/settings.json` 中配置 hooks。命令里的路径按实际知识库根目录填写（下面用 `<KB_ROOT>` 表示），统一走 `tools/kb_hook.mjs`，由它设置 `KB_CONFIG / KB_ROOT / KB_DATA_DIR`：

```json
{
  "hooks": {
    "SessionStart": [{"matcher": "startup|resume|clear|compact", "hooks": [{"type": "command", "command": "node <KB_ROOT>/tools/kb_hook.mjs claude-code start", "timeout": 30}]}],
    "UserPromptSubmit": [{"hooks": [{"type": "command", "command": "node <KB_ROOT>/tools/kb_hook.mjs claude-code prompt", "timeout": 30}]}],
    "PostToolUse": [{"matcher": "Read|Write|Edit|MultiEdit", "hooks": [{"type": "command", "command": "node <KB_ROOT>/tools/kb_hook.mjs claude-code file", "timeout": 30}]}],
    "PreCompact": [{"hooks": [{"type": "command", "command": "node <KB_ROOT>/tools/kb_hook.mjs claude-code compact", "timeout": 30}]}],
    "Stop": [{"hooks": [{"type": "command", "command": "node <KB_ROOT>/tools/kb_hook.mjs claude-code stop", "timeout": 30}]}],
    "SessionEnd": [{"matcher": "clear|logout|prompt_input_exit|other", "hooks": [{"type": "command", "command": "node <KB_ROOT>/tools/kb_hook.mjs claude-code end", "timeout": 30}]}]
  }
}
```

2. 在项目根目录创建 `.mcp.json`，注册项目级 `kb` MCP：

```json
{
  "mcpServers": {
    "kb": {
      "command": "node",
      "args": ["<KB_ROOT>/dist/cli.js", "mcp"],
      "env": {
        "KB_CONFIG": "<KB_ROOT>/kb.config.json",
        "KB_ROOT": "<KB_ROOT>/knowledge",
        "KB_DATA_DIR": "<KB_ROOT>/.kb"
      }
    }
  }
}
```

3. 重新打开 Claude Code，首次按提示批准项目级 `kb` MCP（或在 `/mcp` 中启用）。hooks 生效后，每轮提问会自动注入常驻记忆和召回结果；对话结束时自动更新知识库。

4. 在项目的 `CLAUDE.md` 中加规则，告诉 AI 先查知识库、结论用 `kb_note` 或 `kb: ...` 落库。仓库的 `README` 只描述通用接入方式，具体规则由使用者按项目维护。

### 3.3 日常维护

```bash
# 查看
node dist/cli.js stats                 # 按页面：召回/采纳/写入次数
node dist/cli.js stats --sessions      # 按会话：命中率、平均命中条数、采纳率
node dist/cli.js tree
node dist/cli.js memory memory
node dist/cli.js summary --dry-run
node tools/kb_task_status.mjs       # 查看后台定时任务状态和最近结果

# 整理（默认 dry-run，确认后再 --apply）
node dist/cli.js curate
node dist/cli.js promote-memory
node dist/cli.js demote

# 质量检查
py -3 -X utf8 tools/kb_lint.py        # Linux/macOS: python3 tools/kb_lint.py
node tools/kb_eval.mjs
node tools/kb_maintenance.mjs
```

### 3.4 后台定时维护（可选）

`tools/kb_maintenance.mjs` 每个维护周期的完整顺序：

1. 清理 `.kb/tmp` 临时文件（**不删除**会话记录、Claude Code 对话记录或知识正文）；
2. 运行 `kb_lint.py --json`（词表/结构/断链/近重复 + `health` 健康统计：`dead_links`、`orphaned`、`unfiled`、`index_only`）；
3. 若有 lint error，用 Claude Agent SDK 起修复会话（工具 `Read/Write/Edit/Glob/Grep/Bash`，系统提示 `tools/kb_fix_prompt.md`，`maxTurns=40`、`maxBudgetUsd=3.0`、单轮 8 分钟超时），每轮修完重新 lint，循环直到 `errors=0` 或达到轮次上限（默认 5 轮，`--max-rounds=N` 覆盖）；归档只能 `mv` 到 `knowledge/_archive/superseded/`，禁止删正文、禁止改源码/配置、禁止 git commit；
4. 自动沉淀 eval 用例：`tools/kb_auto_incidents.mjs` 扫描新结束的会话，候选先校验，通过的写入 `eval/cases/incidents.jsonl`（并 `sync` 重建 `INCIDENTS.md`），未通过的写入 `eval/cases/incidents.pending.jsonl`；
5. 运行回归评测 `kb_eval.mjs`（检索 + 门控 + lint + 脆弱步骤）；
6. **所有轮次和评测结束后只发一条**飞书机器人消息（运行过程 + 每轮修复情况 + 最终 lint/健康统计/eval + 自动沉淀结果 + Agent 结论）；配置在 `kb.feishu.local.json`（`webhook`/`secret`，已 gitignore）或环境变量 `KB_FEISHU_WEBHOOK` / `KB_FEISHU_SECRET`；签名用 `base64(HMAC-SHA256(timestamp + "\n" + secret, ""))`；
7. 写 `eval/results/agent-runs/<runAt>.json`（本次完整运行归档，含每轮 transcript/sessionId）、`eval/results/maintenance-latest.json` 并追加 `maintenance.log`。

Agent SDK 会话记录查看位置：完整会话 JSONL 在 `CLAUDE_CONFIG_DIR\projects\D--luoqing-proj-kb\<session_id>.jsonl`（`persistSession: true`，`session_id` 见 `rounds[].agent.sessionId`）；每次运行归档在 `eval/results/agent-runs/`；最近摘要看 `eval/results/maintenance-latest.json` 或 `node tools/kb_task_status.mjs`。

退出码 0 仅当最终 lint 0 error 且 eval 通过；`rounds` 记录每轮工具调用数/耗时/修复后 errors/结论。调试可用 `--no-agent` 跳过修复、`--no-feishu` 不发通知。

更完整的实现细节（hooks 生命周期、召回打分、门控规则、health 统计定义、Agent SDK 参数、飞书发送兜底、排障表）见 `ARCHITECTURE.md`。

Windows 计划任务示例（每天 09:30，路径按实际位置替换）：

```powershell
schtasks /Create /SC DAILY /ST 09:30 /TN "PersonalKB-Maintenance" ^
  /TR "<KB_ROOT>\tools\kb_maintenance.cmd" /F
schtasks /Query /TN "PersonalKB-Maintenance" /V /FO LIST
node tools/kb_task_status.mjs
# 或者打开 Windows「任务计划程序」查看任务 PersonalKB-Maintenance
```

Linux/macOS 可用 cron：

```cron
30 9 * * * cd <KB_ROOT> && /usr/bin/node tools/kb_maintenance.mjs >> <KB_ROOT>/eval/results/maintenance.log 2>&1
```

### 3.5 评测与事故回灌

```bash
# 漏读参考文件
node tools/kb_incident.mjs add --kind missed-reference \
  --query "<当时的问题>" --expect <应命中的笔记路径> --note "<漏读经过>"

# 误触发（闲聊或无关问题注入知识）
node tools/kb_incident.mjs add --kind false-trigger \
  --query "<当时的问题>" --forbid "<域目录>/" --note "<误触发经过>"

# 重复返工
node tools/kb_incident.mjs add --kind rework \
  --query "<当时的问题>" --expect <正本笔记路径> --note "<返工经过>"

# 门控误判
node tools/kb_incident.mjs add --kind gate \
  --text "<被误写的结论>" --expected reject --note "<经过>"

# 脆弱手工步骤 → 脚本化
node tools/kb_incident.mjs add --kind fragile-step \
  --note "<手工步骤说明>" --script tools/kb_lint.py

node tools/kb_eval.mjs
node tools/kb_incident.mjs list
```

用例格式和详细流程见 `eval/README.md`。原则：**能规则化的改规则**（`src/core/distill.ts` 的 `judgeConclusion`、`src/core/recall.ts`、`kb.config.json`），**能脚本化的改脚本**（落到 `tools/`），改完重建 `dist/` 并跑单测与 `kb_eval`。

评测触发时机：只在后台维护 `kb_maintenance.mjs` 中运行（每天 09:30 的 Windows 计划任务 `PersonalKB-Maintenance`，以及手动执行 `node tools/kb_maintenance.mjs` / `node tools/kb_eval.mjs`）；会话 hooks 不跑评测。

### 3.6 扩展其它 agent

引擎执行层不绑定具体 harness：`src/adapters/` 通过适配器把不同 agent 的事件翻译成统一的 `start / prompt / file / compact / stop / end / note`，核心逻辑在 `src/core/engine.ts`。
当前默认只启用 Claude Code（`install` 默认目标为 `claude-code`）；后续接入其他 agent 时，实现对应 adapter 并在 `src/adapters/index.ts` 注册即可，核心行为不在适配器分支中重复实现。

## 4. 设计原则摘要

- **有结论才写**：所有写入先过门控，宁可漏记也不写入错误结论。
- **分层注入、按需展开**：常驻记忆小而稳；知识库按问题召回，不整库加载。
- **渐进式披露**：索引 → 摘要 → 片段 → 完整笔记；`_archive/` 不进入召回。
- **不删除只留痕**：矛盾结论划线取代；被取代旧稿归档并标 `superseded`。
- **数据与能力分离**：引擎、工具、模板、SOP 进版本库；个人 `knowledge/`、附件、归档、个人评测用例不入库。
- **可观测、可回归**：所有自动写库动作都有门控和评测用例；线上问题沉淀为 `kb_incident` 用例，驱动规则/脚本演进。

## 5. 开发与测试

```bash
npm run typecheck
npm run build
npm test            # vitest 全部用例
npm run demo        # 端到端演示（临时目录中跑 init → 写入 → 评测）
```

## 6. 已知边界

- 召回默认是词法召回（离线、零依赖）；可开启 `recallScorer: hybrid` + `embedProvider: daemon` 叠加本地 ONNX 向量召回（`Xenova/bge-small-zh-v1.5`，首次运行会从 HuggingFace 下载约 23MB 模型到 `node_modules/@huggingface/transformers/.cache/`，之后离线可用）；向量缓存 `.kb/cache/embeddings.json`，模型不可用时自动降级为纯词法。
- 自动蒸馏默认保守：助手回复中的普通叙述不会自动入库，需要显式 `kb: ...` / `kb_note`，或用户高置信陈述。
- `tools/kb_migrate.py` 不属于通用能力，不随本仓库分发；从已有笔记迁移时请按自身结构另写一次性导入脚本。
- 运行时 hooks 出错会静默退出，不打断 Claude Code 会话；排查可设 `KB_HOOK_VERBOSE=1`。
