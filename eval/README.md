# 评测与事故回灌

## 目录

- `cases/retrieval.jsonl`：检索回归种子（id / query / expect / forbid / note）。`expect` 是必须出现在 top-k 的笔记路径（相对 `knowledge`）；`forbid` 是不得出现的路径或目录前缀（以 `/` 结尾）。
- `cases/retrieval.paraphrase.jsonl`：口语改写检索种子（同样由 `kb_eval.mjs` 读取、进入每日定期评测），用来覆盖词法/向量在口语化问法上的差异。
- `cases/gate.jsonl`：结论门控种子（id / text / expect=accept|reject）。
- `cases/incidents.jsonl`：`kb_incident.mjs` / `kb_auto_incidents.mjs` 追加的线上问题，自动进入评测：
  - `missed-reference`（漏读参考文件）→ 转 retrieval（expect）
  - `false-trigger`（误触发）→ 转 retrieval（forbid，可带 expect）
  - `rework`（重复返工）→ 转 retrieval（expect，正本笔记）
  - `recall-guard`（真实提问召回并采纳的笔记，自动沉淀的召回护栏）→ 转 retrieval（expect）
  - `gate`（闲聊/猜测被写库或应写没写）→ 转 gate（text + expected）
  - `fragile-step`（脆弱手工步骤）→ 不计入检索/门控，检查 `--script` 指向的脚本是否存在
- `cases/incidents.pending.jsonl`：`kb_auto_incidents.mjs` 扫出来但**当前 recall/门控未通过**的候选，不进评测，等规则修好后再转正。
- `results/latest.json` / `latest.md`：`kb_eval.mjs` 的最新结果；`results/lint.json`：`kb_lint.py` 明细。
- `INCIDENTS.md`：事故台账（人读），由 `kb_incident.mjs sync` 从 `incidents.jsonl` 全量重建，不手工追加。
- 版本跟踪：`cases/*.jsonl`（retrieval / retrieval.paraphrase / gate / incidents）已纳入 git；`incidents.pending.jsonl`、`results/`、`INCIDENTS.md` 仍忽略。

## 运行

后台定时任务 `PersonalKB-Maintenance` 每天 09:30 调用 `tools/kb_maintenance.mjs`，执行 eval/lint（含断链 / 孤立页 / 未归档碎片健康统计）、只清理 `.kb/tmp` 临时文件（不删会话/对话记录），再用 Claude Agent SDK 按 `tools/kb_fix_prompt.md` 自动修复 lint error，直到清零或达到轮次上限，最后通过飞书机器人发送一条完整运行过程与结果；结果见 `results/maintenance-latest.json` / `maintenance.log`。

维护流程里在 `kb_eval.mjs` 之前会跑 `tools/kb_auto_incidents.mjs`：扫描上次维护以来新结束的 `.kb/sessions/*.json`，自动沉淀 eval 用例（规则见脚本头注释：recall-guard / missed-reference / false-trigger / gate）。候选先用当前 recall/门控校验，**通过的写入 `incidents.jsonl` 并重建 `INCIDENTS.md`，未通过的写入 `incidents.pending.jsonl`** 并在维护报告/飞书里列出。已处理的会话 id 记在 `.kb/state/auto-incidents.json`，重复运行幂等；`--no-auto` 可跳过，`--dry-run` 只看候选不落盘。

```bash
node tools/kb_eval.mjs     # = 检索 + 门控 + kb_lint + fragile-step；有失败退出码 1
py -3 -X utf8 tools/kb_lint.py --json
node tools/kb_auto_incidents.mjs --dry-run   # 预览自动沉淀候选
node tools/kb_incident.mjs sync              # 从 incidents.jsonl 重建 INCIDENTS.md
```

评测使用独立的 `eval/.data` 作为召回索引缓存，不会污染 `.kb` 的会话与统计。

## 从线上问题沉淀用例

```bash
# 漏读：AI 没命中应该读的笔记
node tools/kb_incident.mjs add --kind missed-reference \
  --query "6001046 什么时候返回" \
  --expect "wes/会话-20261219-容器错误码纠偏-AD码V1.0.4兼容-地磅称重与回传重量.md" \
  --note "AI 引用了旧口径，没读 12-19 纠偏笔记"

# 误触发：闲聊或无关问题被注入了知识
node tools/kb_incident.mjs add --kind false-trigger \
  --query "谢谢，今天先这样" --forbid "wes/,imhs/,dp/,ess/" \
  --note "闲聊触发了知识注入"

# 重复返工：同一问题查了两次/改了两次
node tools/kb_incident.mjs add --kind rework \
  --query "出库单优先级 ASSIGN_DURATION 权重" \
  --expect "imhs/02-源码链路/出库单优先级提升规则-ASSIGN_DURATION与混合基数权重.md" \
  --note "旧笔记未归档导致按旧算法改了一遍"

# 门控：不该入库的被写入 / 该入库的被拒
node tools/kb_incident.mjs add --kind gate \
  --text "那个报错是端口没开" --expected accept \
  --note "已定论的故障原因被 judgeConclusion 拒收"

# 脆弱步骤：手工步骤反复出错 → 必须脚本化
node tools/kb_incident.mjs add --kind fragile-step \
  --note "断链扫描把行内代码里的示例链接当断链" --script tools/kb_lint.py
```

## 反哺路径（用例 → 规则 / 脚本）

1. 新用例加入后先跑 `kb_eval`，确认是**失败**的（复现）。
2. 二选一：
   - **改规则**：门控文本问题改 `src/core/distill.ts` 的 `judgeConclusion`（改完 `npx tsc -p tsconfig.json` 重建并跑 `npx vitest run` 193 个测试 + `kb_eval`）；召回排序问题检查 `kb.config.json` / `src/core/recall.ts`；笔记元数据问题改 `kb_lint.py` 或 frontmatter。
   - **改脚本**：凡是 `fragile-step`，把重复手工步骤落成 `tools/*.py|mjs`，在 incident 里写上 `--script`。
3. 已发生的例子：`g-006「那个报错是端口没开」` 失败 → 在 `src/core/distill.ts` 的 `judgeConclusion` 增加“症状+原因”规则 → 35/35 门控通过；旧 `scan-links.py` 的代码块误报 → `kb_lint.py` 屏蔽 fenced code 与行内代码后误报消失。
