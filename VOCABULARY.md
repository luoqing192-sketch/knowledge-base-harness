# 受控词表（frontmatter）

机器可读版本：`kb/vocabulary.json`；强校验：`kb/tools/kb_lint.py`（不在词表内 = error）。
本目录的 `kb/knowledge/**/*.md` 必须遵守。原 `docs/` 的历史取值在迁移时已归一，旧值保留在 `tags` 里方便回溯。

## type（9 类）

| 值 | 含义 | 原 docs 里的别名（已归一到本值） |
|---|---|---|
| `architecture` | 架构 / 设计 / 机制说明 | architecture-note、architecture-doc、design、technical-design、concept、reliability |
| `flow` | 端到端流程说明 | flow |
| `source-trace` | 源码调用链 / 源码索引 / 源码分析 | source-trace、source-note、source-analysis、source-index |
| `runbook` | 排障步骤 / SOP / 部署 / 自测 / 提测单 | runbook、sop、project-sop、troubleshooting、incident-runbook、incident、self-test、test-record |
| `adr` | 决策记录 | adr、decision-record、architecture-decision |
| `moc` | 知识库首页 / 目录索引 | moc |
| `session-note` | 会话笔记（`会话-YYYYMMDD-...`） | session-note、session |
| `template` | 模板 | template |
| `reference` | 参考资料 / 工具 / 快照 / 综述 | reference、note、tool、snapshot、review、business-plan |

## domain（13 个一级域）

`wes` · `imhs` · `dp` · `ess` · `project-next` · `sim` · `loreal` · `op-visual` · `json-page` · `dev-env` · `cloud-ops` · `business` · `career`

- 原 `wes-*`（wes-outbound / wes-inbound / wes-count / wes-callback / wes-gateway / wes-plugin / wes-persist / wes-core / wes-realtime / wes-ess）、`dksh-ops` → 归一到 `wes`，原子域保留在 `tags`。
- 原 `云运维平台` → `cloud-ops`；`商业化` → `business`；`project_next` → `project-next`。

## status（6 个）

| 值 | 含义 | 原值映射 |
|---|---|---|
| `active` | 当前有效 | active、proposed |
| `verified` | 已验证（应带 `verified: YYYY-MM-DD`） | verified、fixed、已修复、accepted |
| `draft` | 草稿 | draft |
| `partial` | 部分验证 / 部分失效 / 待修复 | partial、partially-verified、待修复、部分失效 |
| `superseded` | 已被取代（必须放 `_archive/superseded/`） | superseded |
| `deprecated` | 已废弃 | deprecated |

## 其它约定

- 保留字段：`verified`（日期或说明）、`source_branch`、`source_commit`、`date`、`superseded_by` 等可在 frontmatter 中继续使用。
- 新笔记文件名不带日期（日期写进 frontmatter 的 `date` / `verified`）；只有 `会话-YYYYMMDD-...` 例外。
- 新笔记必须链回所属域首页或目录 `index.md`；被纠偏的旧稿移入 `knowledge/_archive/superseded/` 并写 `status: superseded` + `superseded_by`。
- 目录约定：`knowledge/<产品域>/` 放通用/标品笔记；明确属于某个客户/站点项目的笔记放项目目录（dksh / loreal / walmart / shein / bosideng / pntb / coupang / hps6 / skechers / gpc / goodcang），项目目录下沿用 01-架构 / 02-接口链路 / 04-排障 / 07-提测文档 子目录；`domain` 仍填产品域受控值（如 wes/imhs/ess），项目名写在 `tags` 与目录名里。
