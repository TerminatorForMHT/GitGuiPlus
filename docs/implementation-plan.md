# Git GUI Plus · 技术实施方案

[README 需求](../README.md) · [产品原型设计](prototype-design.md) · [可交互设计稿](design.html)

## 1. 实现边界与技术选型

首版做 VS Code 桌面扩展，使用 TypeScript、VS Code Extension API、本地 Git CLI 和两个 `WebviewPanel`。合并使用 3 个独立 Monaco 实例（左右只读、中央可编辑）；对比使用只读的内联 Diff 面板，完整 Diff 可以用 `vscode.diff` 打开两个只读快照 URI。`vscode.diff` 不用于三栏合并。Monaco 及 worker 本地打包，无 CDN 依赖；首版不支持 `vscode.dev`、虚拟工作区或无人值守的 Git 操作。

| 模块（拟建路径） | 职责 |
| --- | --- |
| `src/extension.ts`、`src/scm/` | 注册命令、工作区信任限制、仓库/分支树、冲突发现、面板生命周期 |
| `src/git/` | 仓库发现、Git 子进程与取消、状态读取、合并写回/暂存/中止、差异与 Patch |
| `src/domain/` | Git 快照、Hunk 模型、选择与撤销、合并数据生成、对比状态；不依赖 VS Code |
| `src/webviews/` | 合并 UI、对比 UI、编辑器对齐、键盘、主题、后台计算进程的消息适配 |
| `tests/` | 领域单测、带临时 Git 仓库的集成测试、VS Code 扩展端到端验证 |

扩展宿主拥有仓库上下文与写操作授权。Webview 只拿到展示数据，用受校验的命令协议沟通。所有命令都从当前信任状态出发；仓库标识、路径和提交 ID 由宿主校验，不接受 Webview 构造的 Git 命令或仓库绝对路径。子进程用参数数组，不经 shell；文件路径使用 `--` 与 literal pathspec，状态、文件名列表优先解析 NUL 数据。拒绝越界路径、不可无损解码的路径及写入目标的符号链接或越界父目录。Webview CSP 默认拒绝外部来源，通过本地受限的资源路径加载脚本、样式、worker；代码与路径按文本渲染。

## 2. 冲突检测、Hunk 与草稿

1. 扩展激活、Git 状态变动、执行命令后按仓库去抖刷新；以 `git ls-files -u -z` 的 Stage 记录为事实来源，结合仓库操作状态识别 merge/rebase/cherry-pick，覆盖 `UU` 之外的冲突组合。没有未合并记录时不打开工具。用 `git rev-parse --git-path` 获取必要的 Git 元数据路径，兼容 worktree。
2. 用 blob ID 读取 Stage 1（Base）、2（左）、3（右）的原始数据。操作上下文与提交来源可证实时才展示分支/提交名称；Rebase 的 Stage 2 是上游版本，Stage 3 是重放版本。Stage 缺失与空文件分别建模。MVP 输入限制为可无损读取的普通 UTF-8 文本文件；二进制、符号链接、子模块、删除/修改及路径冲突显示可跳转的只读说明，用真实工作区工具处理。
3. 有 Base 时，后台以行级 Myers 计算 Base→左、Base→右，合并重叠编辑区间，将单边编辑和相同编辑自动编入结果。先覆盖边界插入、相邻区间、双方删除和空内容，再开放写入。无 Base 时在可可靠配对的两侧区间生成双向冲突；无法确定时将整份文件作为一个冲突单元，不自动选择。两种模式均根据索引版本生成，不依赖工作区已有冲突标记。
4. 用稳定 Hunk ID（会话内基准位置与序号）、两侧片段、结果区间、状态和决策方式管理结果。每次按钮操作是单条可撤销编辑；Monaco tracked decorations 跟踪结果区间，不将渲染对齐内容写入正文。跨块手动编辑标记涉及区块为待复核；明确确认之前不能应用。结果模型维护编码、BOM、行尾和末尾换行；如果按项目规则不能无损写回，显示原因并阻止应用结果。
5. 初次打开记录 `snapshotId`：仓库、路径、操作身份、HEAD、索引 Stage 与工作区内容散列等。草稿仅驻留当前扩展宿主会话；关闭面板时可保留或显式放弃。仓库状态发生变化后标记 `stale`，保留并允许复制草稿，不直接覆盖新版本。

### 状态与消息

```text
Hunk: unresolved → resolved(left | right | both | base | manual)
      resolved → unresolved（撤销或相关区域再次编辑）
会话: loading → ready → applying → applied
                     ↘ stale / error / written-not-staged
```

| 方向 | 最小消息 |
| --- | --- |
| 宿主 → 界面 | `mergeSnapshot(sessionId, snapshotId, epoch, payload)`、`compareSnapshot(...)`、`progress`、`operationResult` |
| 界面 → 宿主 | `requestFile`、`applyMergeResult(sessionId, snapshotId, result, resolvedHunkIds, requestId)`、`abortGitOperation`、`exportPatch`、`applySelection` |

使用带版本的判别联合、运行时校验及会话/快照/请求 ID；忽略乱序的渲染响应和已关闭面板消息。写入前检查 Hunk 完整性、输出大小、仓库快照和不应保留的冲突标记；编辑确认并非程序可以验证的语义正确性，应用提示用户复核。仓库内写操作串行，比较等只读计算可取消。

## 3. 写回、暂存与中止

- 「全部应用」若仍有待解决块，先提供选择和预览并要求确认；无默认策略。提交应用请求后，宿主重新验证可信工作区、Git operation、HEAD、索引、文件及 VS Code dirty 文档状态。风险或陈旧快照直接拒绝；不自动合并外部编辑。
- 用 `workspace.fs.writeFile` 写回单文件，然后检查写回结果并对精确路径 `git add -- <path>`；验证该路径不再处于未合并状态。只暂存当前文件，不提交、不继续 rebase。写入与暂存不是原子操作；若写入完成、暂存失败，状态单独提示并在重新核验后提供重试。不得宣称能消除外部进程在校验和写入之间的竞态，不以复写旧内容假装回滚。
- 中止操作只映射当前已确证的 `git merge --abort`、`git rebase --abort` 或 `git cherry-pick --abort`。二次确认展示作用域和风险，重新校验操作身份；若有无法确认可保留的本地修改（包括 dirty 编辑器）或没有可识别的操作记录，不从插件中止，交由用户回到 SCM 处理。禁止用 `reset --hard` 作为回退。

## 4. 对比、导出与选取

- 打开时解析当前 `HEAD` 为 A、目标 ref 为 B；面板绑定仓库和不可变端点。使用双端 `git diff A B` 而非三点比较；变更列表用 `--name-status -z -M`。上下文为 `--unified=3`，Diff 按需加载、取消，缓存键包括仓库、A/B 和路径。重命名成对建模；二进制与不支持类型明确提示。选项不依赖工作区是否干净，但快照过期会禁用写操作。
- Patch 导出使用固定端点和选中精确路径（含重命名旧、新名），`--binary --full-index --no-color --no-ext-diff --no-textconv`；先弹出保存对话框，不写 Git 状态。完整 Diff 快照 URI 可通过 `TextDocumentContentProvider` 提供。
- 应用选中变更是工作区级 Patch，不使用 `git checkout <branch> -- <files>`（它会替换文件并改动索引），也不运行 `git cherry-pick`。限制为支持的文本路径、无正在进行的冲突操作、HEAD=A、受影响路径在索引和工作区都干净、目标路径没有未跟踪覆盖或 dirty 编辑器。使用同一份 Patch 依次执行 `git apply --check` 与 `git apply`，不使用 `--index`、`--3way`、`--reject` 或 `--unsafe-paths`，复核工作区和暂存区状态。预检不是锁；实际应用失败时重读受影响路径，报告真实结果，不自动重试或覆盖本地修改。

## 5. 性能、验证与实施顺序

- diff 一律在本地 worker 中计算；超过 1,000 行绝不在渲染线程计算。可取消任务，超预算给出重试或只读提示。Monaco 只渲染可见行；按 Hunk 锚点与 `view zones` 在三栏补齐高度，同步垂直滚动并抑制事件回环，横向滚动独立。分支树按需展开，预览请求按选择去抖。
- 验收目标（尚未实测）：开发基线为 VS Code 桌面、4 核与 8 GiB 内存、本地 SSD；测试 10,000 行且约 100 个块的样本，记录至少 10 次打开时间（目标 P95 ≤ 2 s）和 30 次定位/决策延迟（目标 P95 ≤ 100 ms）。临时 Git 仓库覆盖 Merge、Rebase、add/add、空 Base/无 Base、删除、二进制、CRLF、Unicode/空格路径、两侧相邻修改和末尾无换行；验证写回前 Git 不被修改，暂存单文件，拒绝陈旧快照或 dirty 编辑器。

| 阶段 | 可验收交付 |
| --- | --- |
| 1 · 骨架与读路径 | TypeScript 扩展、仓库树、冲突/分支命令、Git 快照及冲突夹具；不改真实仓库。 |
| 2 · 合并 P0 | 三栏、状态、手动编辑、键盘同步与守卫，写回/暂存和中止风险确认；故障注入验证暂存失败、外部变更、关闭恢复。 |
| 3 · 对比 P0 | 固定方向、文件树与选择、三行上下文、完整 Diff、Patch 导出；重命名和二进制样本验证。 |
| 4 · 高级操作 P1 | 选中文件应用预检及索引不变验证，处理竞争、未跟踪覆盖和重命名两端，执行性能和高对比主题回归。 |

每个阶段通过单测和仓库集成测试；P0 和 P1 发布前另外验证 VS Code 真实窗口、键盘/焦点管理及 Windows、macOS、Linux 的 CLI 行为。当前交付是文档与设计稿，不包含上述扩展实现。
