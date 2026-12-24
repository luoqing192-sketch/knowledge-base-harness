# 受控词表（frontmatter）

机器可读版本：`vocabulary.json`；强校验：`tools/kb_lint.py`（不在词表内 = error）。
本目录的 `knowledge/**/*.md` 必须遵守；不同使用者按自己的项目域修改 `vocabulary.json` 即可，词表属于个人配置，不要求统一。

## type（默认 9 类）

| 值 | 含义 |
|---|---|
| `architecture` | 架构 / 设计 / 机制说明 |
| `flow` | 端到端流程说明 |
| `source-trace` | 源码调用链 / 源码索引 / 源码分析 |
| `runbook` | 排障步骤 / SOP / 部署 / 自测 |
| `adr` | 决策记录 |
| `moc` | 知识库首页 / 目录索引 |
| `session-note` | 会话笔记（可带 `会话-YYYYMMDD-` 文件名） |
| `template` | 模板 |
| `reference` | 参考资料 / 工具 / 快照 / 综述 |

## domain / status

- `domain`：一级主题域，默认示例 `general`、`backend`、`frontend`、`infra`、`data`、`dev-env`、`operations`、`architecture`、`business`、`career`，按自己项目改成实际域列表。
- `status`：`active`（有效）、`verified`（已验证，建议带 `verified: YYYY-MM-DD`）、`draft`（草稿）、`partial`（部分验证/部分失效）、`superseded`（已被取代，必须放 `knowledge/_archive/superseded/`）、`deprecated`（废弃）。

## 其它约定

- 通用 frontmatter 字段：`id`、`title`、`summary`、`tags`、`level`、`parent`、`created`、`updated`、`revision`、`confidence`，以及 `type`、`domain`、`status`。
- 可选字段：`verified`、`source_branch`、`source_commit`、`date`、`superseded_by`、`paths`（用于文件路径召回）。
- 新笔记文件名尽量不带日期（日期放 frontmatter），`会话-YYYYMMDD-...` 例外；新笔记链回所属域首页或目录 `index.md`。
- 被纠偏的旧稿移入 `knowledge/_archive/superseded/` 并写 `status: superseded` + `superseded_by`。
