# 评测与事故回灌

## 目录

- `cases/retrieval.jsonl`：检索回归种子（`id` / `query` / `expect` / `forbid` / `note`）。`expect` 必须出现在 top-k 的笔记路径（相对 `knowledge/`）；`forbid` 是不得出现的路径或目录前缀（以 `/` 结尾）。
- `cases/gate.jsonl`：结论门控种子（`id` / `text` / `expect=accept|reject`）。
- `cases/incidents.jsonl`：`tools/kb_incident.mjs` 追加的线上问题，自动进入评测：
  - `missed-reference`（漏读参考文件）→ 转 retrieval（expect）
  - `false-trigger`（误触发）→ 转 retrieval（forbid，可带 expect）
  - `rework`（重复返工）→ 转 retrieval（expect，正本笔记）
  - `gate`（闲聊/猜测被写库或应写没写）→ 转 gate（text + expected）
  - `fragile-step`（脆弱手工步骤）→ 检查 `--script` 指向的脚本是否存在
- `results/latest.json` / `latest.md`：`tools/kb_eval.mjs` 的最新结果；`results/lint.json`：`tools/kb_lint.py` 明细。
- `INCIDENTS.md`：事故台账（人读，运行 incident 时生成）。

> `cases/`、`results/` 是个人沉淀，通常不提交到版本库（仓库里有 `.gitkeep` 保持目录）。

## 运行

```bash
node tools/kb_eval.mjs     # = 检索 + 门控 + lint + fragile-step；有失败退出码 1
py -3 -X utf8 tools/kb_lint.py --json     # Linux/macOS: python3 tools/kb_lint.py --json
node tools/kb_maintenance.mjs             # 后台维护：lint + eval + 清理临时会话
```

评测使用独立的 `eval/.data` 作为召回索引缓存，不会污染知识库运行时的 `.kb/` 会话与统计。

## 从线上问题沉淀用例

```bash
# 漏读：AI 没命中应该读的笔记
node tools/kb_incident.mjs add --kind missed-reference \
  --query "<当时的问题>" --expect "<应命中的笔记路径>" --note "<漏读经过>"

# 误触发：闲聊或无关问题被注入了知识
node tools/kb_incident.mjs add --kind false-trigger \
  --query "<问题>" --forbid "<域名>/" --note "<误触发经过>"

# 重复返工：同一问题查了两次/改了两次
node tools/kb_incident.mjs add --kind rework \
  --query "<问题>" --expect "<正本笔记路径>" --note "<返工经过>"

# 门控：不该入库的被写入 / 该入库的被拒
node tools/kb_incident.mjs add --kind gate \
  --text "<结论文本>" --expected accept --note "<经过>"

# 脆弱步骤：手工步骤反复出错 → 必须脚本化
node tools/kb_incident.mjs add --kind fragile-step \
  --note "<说明>" --script tools/kb_lint.py
```

## 反哺路径（用例 → 规则 / 脚本）

1. 新用例加入后先跑 `kb_eval`，确认是**失败**的（复现）。
2. 二选一：
   - **改规则**：门控文本问题改 `src/core/distill.ts` 的 `judgeConclusion`（改完 `npx tsc -p tsconfig.json` 重建并跑 `npx vitest run` + `kb_eval`）；召回排序问题检查 `kb.config.json` / `src/core/recall.ts`；笔记元数据问题改 `tools/kb_lint.py` 或 frontmatter。
   - **改脚本**：凡是 `fragile-step`，把重复手工步骤落成 `tools/*.py|mjs`，在 incident 里写上 `--script`。
3. 常见例子：‘那个报错是端口没开’类症状+原因句 → 在 `judgeConclusion` 增加“症状+原因”规则；旧脚本把行内代码里的示例链接当断链 → `kb_lint.py` 屏蔽 fenced code 与行内代码。
