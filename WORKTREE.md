# WORKTREE.md（工作树自述）

> 本文件不入库，只属于这一棵树。**先读完本文件再动手**——它是本树全部启动上下文。
> 干活形态：建树、改代码、收口都在**当前这个会话窗口**内完成，改动只落本树。

## 身份

| 项 | 值 |
|---|---|
| 本树路径 | `/root/knowledge-indexer-wt/event-create-find-wait` |
| 分支 | feat/event-create-find-wait |
| 基线 commit | `f1f83032`（feat(rules): AGENTS 约定内置为全局规则——可启停/改内容/恢复默认且不占配额（REQ-20261222-001）） |
| 主工作区 | `/root/knowledge-indexer`（可能正被另一条线占用，**脏是常态，不要动它**） |
| 关联需求 | REQ-20261222-003 |
| 建树日期 | 2026-12-23 |

## 物料接续状态

| 物料 | 处置 | 本树状态 |
|---|---|---|
| `AGENTS.md` | 只读 symlink → 主区单一真源 | ✅ 已接 |
| `CLAUDE.md` | 只读 symlink → 主区单一真源 | ✅ 已接 |
| `CodeWikiHub` | 只读 symlink → 主区单一真源 | ✅ 已接 |

| `.debug` | 任务态 → 树内新建（禁止 symlink 主区） | ✅ 空目录 |
| `.plans` | 任务态 → 树内新建（禁止 symlink 主区） | ✅ 空目录 |
| `kb` | 任务态 → 树内新建（禁止 symlink 主区） | ✅ 空目录 |
| `.plans/event-create-find-wait/` | 本次任务台账 + agents-append.md 落点 | ✅ 已建 |

| `.claude` | 清单标 skip | ⏸ 已确认不接入 |
| `.env.e2e.example` | tracked | ✅ 在树里（**与主区未提交改动不同步**） |
| `.gitignore` | tracked | ✅ 在树里（**与主区未提交改动不同步**） |
| `.gitnexus` | 清单标 skip | ⏸ 已确认不接入 |
| `.gitnexusignore` | tracked | ✅ 在树里（**与主区未提交改动不同步**） |
| `.ki-atlas` | 清单标 skip | ⏸ 已确认不接入 |
| `.qoder` | 清单标 skip | ⏸ 已确认不接入 |
| `.requirements` | tracked（checkout 自带 HEAD 基线） | ⚠️ 树内只读，写回主区（lock 不跨树互斥） |
| `.worktree-materials.md` | 任务态文件，未接入 | ⏸ 留在主区，需要时手动点名 copy |
| `LICENSE` | tracked | ✅ 在树里（**与主区未提交改动不同步**） |
| `README.md` | tracked | ✅ 在树里（**与主区未提交改动不同步**） |
| `_template` | tracked | ✅ 在树里（**与主区未提交改动不同步**） |
| `assets` | tracked | ✅ 在树里（**与主区未提交改动不同步**） |
| `bin` | tracked | ✅ 在树里（**与主区未提交改动不同步**） |
| `dist` | 环境产物 | ⏸ 不接入；按 delivery-slicing 环境前提清单 symlink 只读或重建 |
| `docs` | tracked | ✅ 在树里（**与主区未提交改动不同步**） |
| `ki-client` | tracked | ✅ 在树里（**与主区未提交改动不同步**） |
| `node_modules` | 环境产物 | ⏸ 不接入；按 delivery-slicing 环境前提清单 symlink 只读或重建 |
| `nohup.out` | 清单标 skip | ⏸ 已确认不接入 |
| `package-lock.json` | tracked | ✅ 在树里（**与主区未提交改动不同步**） |
| `package.json` | tracked | ✅ 在树里（**与主区未提交改动不同步**） |
| `scripts` | tracked | ✅ 在树里（**与主区未提交改动不同步**） |
| `skills` | tracked | ✅ 在树里（**与主区未提交改动不同步**） |
| `src` | tracked | ✅ 在树里（**与主区未提交改动不同步**） |
| `sub-requirements` | tracked | ✅ 在树里（**与主区未提交改动不同步**） |
| `test` | tracked | ✅ 在树里（**与主区未提交改动不同步**） |
| `tests` | tracked | ✅ 在树里（**与主区未提交改动不同步**） |
| `tsconfig.json` | tracked | ✅ 在树里（**与主区未提交改动不同步**） |
| `tsconfig.src.json` | tracked | ✅ 在树里（**与主区未提交改动不同步**） |
| `web` | tracked | ✅ 在树里（**与主区未提交改动不同步**） |


## 硬约束（在本树里必须遵守）

1. **工作区锚定**：本会话的默认 cwd 与 git 上下文仍在主区。此后每条命令必须显式指向本树——
   `git -C "/root/knowledge-indexer-wt/event-create-find-wait" …`、读写一律用树内绝对路径；**禁止裸 `git status` / 裸相对路径**，
   否则会出现最坏失败：以为在改树，实际改了主区（主区正被另一条线写着）。
2. **每次交付回显**：报告改了什么时，附本树路径 + `git -C "/root/knowledge-indexer-wt/event-create-find-wait" log --oneline -1` 基线行 +
   `git -C "/root/knowledge-indexer-wt/event-create-find-wait" status --short` 摘要，证明改动确实在树里。
3. **`req` 写只在主区**：跨树 `meta.json.lock` 不互斥（锁的是路径），树内跑
   `req create/update` 会静默丢主区未提交的注册。树内只读（`req list --json`）。
4. **不代为提交**：本机 `commit.gpgsign=true`，非交互提交必失败；需要提交/合并时输出命令
   交用户执行，禁止 `--no-gpg-sign` 硬闯。
5. **只读物料禁止重建**：symlink 进来的索引类物料（.web-index/ 等）在本树只消费，
   重建/建造命令回主区跑，否则两树互踩同一份共享资产。
6. **项目记忆分层写**：主区 `AGENTS.md` 经 symlink 只读接续（另一条线也在写它）；本任务新增
   结论写 `.plans/event-create-find-wait/agents-append.md`，收口时并回主区。
7. **清理前先体检**：删本树前跑 `worktree.sh check`，不得 `rm -rf` 了事。

## 回流与清理

```bash
# 1) 体检（不过即拒绝清理）
bash "/root/.codebuddy/skills/worktree-workspace/scripts/worktree.sh" check "/root/knowledge-indexer-wt/event-create-find-wait"
# 2) 回流：agents-append.md 并回主区 AGENTS.md；需求文档/台账归位主区
# 3) 合流由用户执行（gpgsign）：
git -C "/root/knowledge-indexer" merge feat/event-create-find-wait
# 4) 合流确认后清理：
bash "/root/.codebuddy/skills/worktree-workspace/scripts/worktree.sh" clean "/root/knowledge-indexer-wt/event-create-find-wait"
```

## 悬空链接告警

symlink 目标被主区改名/删除时，`head` 报 `No such file or directory`——**这不是"项目没这物料"**，
向用户确认主区状态，不得据此判定基线不存在。
