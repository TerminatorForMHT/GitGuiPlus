# Git GUI Plus · 技术实施方案

[README 需求](../README.md) · [产品原型设计](prototype-design.md) · [可交互设计稿](design.html)

## 1. 实现边界与技术选型

首版做 VS Code 桌面扩展，使用 TypeScript、VS Code Extension API、本地 Git CLI 和两个 `WebviewPanel`。合并使用 3 个独立 Monaco 实例（左右只读、中央可编辑）；对比使用只读的内联 Diff 面板，完整 Diff 可以用 `vscode.diff` 打开两个只读快照 URI。`vscode.diff` 不用于三栏合并。Monaco 及 worker 本地打包，无 CDN 依赖；首版不支持 `vscode.dev`、虚拟工作区或无人值守的 Git 操作。

| 模块（拟建路径） | 职责 |
| --- | --- |
| `src/extension.ts`、`src/scm/` | 注册命令与可重绑快捷键、工作区信任限制、仓库/分支树、冲突发现、面板生命周期 |
| `src/git/` | 仓库发现、Git 子进程与取消、状态读取、合并写回/暂存/中止、提交分叉与日志、提交/工作树快照、差异与 Patch |
| `src/domain/` | Git 快照、统一变更块模型、文件队列、全局操作历史、合并数据生成、提交/文件对比状态；不依赖 VS Code |
| `src/webviews/` | 合并 UI、文件队列、对比提交/文件双视图、编辑器对齐、查看设置、键盘与焦点、主题、Worker 消息适配 |
| `tests/`、`extension-tests/`、`scripts/` | 领域/控制器单测、真实 Git 集成测试、隔离演示、VSIX 校验与真实 VS Code 宿主自动化 |

扩展宿主拥有仓库上下文与写操作授权。Webview 只拿到展示数据，用受校验的命令协议沟通。所有命令都从当前信任状态出发；仓库标识、路径和提交 ID 由宿主校验，不接受 Webview 构造的 Git 命令或仓库绝对路径。子进程用参数数组，不经 shell；文件路径使用 `--` 与 literal pathspec，状态、文件名列表优先解析 NUL 数据。拒绝越界路径、不可无损解码的路径及写入目标的符号链接或越界父目录。Webview CSP 默认拒绝外部来源，通过本地受限的资源路径加载脚本、样式、worker；代码与路径按文本渲染。

## 2. 冲突检测、变更块与草稿

1. 扩展激活、Git 状态变动、执行命令后按仓库去抖刷新；以 `git ls-files -u -z` 的 Stage 记录为事实来源，结合仓库操作状态识别 merge/rebase/cherry-pick，覆盖 `UU` 之外的冲突组合。没有未合并记录时不打开工具。用 `git rev-parse --git-path` 获取必要的 Git 元数据路径，兼容 worktree。
2. 用 blob ID 读取 Stage 1（Base）、2（左）、3（右）的原始数据。操作上下文与提交来源可证实时才展示分支/提交名称；Rebase 的 Stage 2 是上游版本，Stage 3 是重放版本。Stage 缺失与空文件分别建模。MVP 输入限制为可无损读取的普通 UTF-8 文本文件；二进制、符号链接、子模块、删除/修改及路径冲突显示可跳转的只读说明，用真实工作区工具处理。
3. 有 Base 时，后台以行级 Myers 计算 Base→左、Base→右并合并重叠编辑区间，生成统一的 `ChangeBlock`：`nonConflicting(left | right)`、`identical` 或 `conflict`。单边修改和相同修改可默认自动应用，也可按设置进入待审查态；两种模式都保留全部块、来源与恢复 Base 的能力。「应用全部／左侧／右侧无冲突更改」分别按作用域生成一笔草稿事务，绝不处理冲突或写磁盘。先覆盖边界插入、相邻区间、双方删除和空内容，再开放写入。
4. 无 Base 时在可可靠配对的两侧区间生成双向冲突；无法确定时将整份文件作为一个冲突单元，不自动选择。两种模式均根据索引版本生成，不依赖工作区已有冲突标记。「仅冲突」只是视图过滤条件，不参与结果序列化。
5. P1 的简单冲突组合在独立 Worker 中继续计算字符级编辑区间；仅当同一块内两侧编辑可无损排序且组合结果可由原始片段重建时返回候选。候选必须预览并由用户确认，记录为 `resolved(simple-auto)`；算法不可用、区间相交或编码/行尾可能失真时返回原因，不猜测语义。忽略空白只影响展示，不改变该判定。
6. 用稳定块 ID（会话内基准位置与序号）、两侧片段、结果区间、状态和决策方式管理结果。Monaco tracked decorations 跟踪结果区间，不将渲染对齐内容写入正文。跨块手动编辑标记涉及区块为待复核；明确确认之前不能保存。结果模型维护编码、BOM、行尾和末尾换行；不能无损写回时显示原因并阻止保存。
7. 所有草稿动作实现为带反向操作的事务：块决策、无冲突批量应用、简单冲突、手动编辑和文件草稿重置共享同一 Undo/Redo 栈。每次事务同步更新 Monaco 文本、块状态、计数和文件队列；异步 Diff 响应不能直接插入历史。保存成功后历史保留用于只读审查，但禁用会隐式再次写盘的撤销操作。
8. 初次打开记录每个文件的 `snapshotId`：仓库、路径、操作身份、HEAD、索引 Stage 与工作区内容散列等。会话另含文件队列及 `draft / needs-review / applied / written-not-staged / stale / error` 状态；切换文件不能共享结果文本或历史栈。草稿仅驻留当前扩展宿主会话；关闭面板时可保留或显式放弃。仓库状态变化后保留并允许复制草稿，不直接覆盖新版本。
9. 「整份采用左侧／右侧」是将当前文件所有块设置为对应来源的一笔草稿事务，仍执行与手动合并相同的完整性校验和显式保存。保存成功后只提示下一未解决文件，不自动切换；写入或暂存失败必须保留当前文件上下文。

### 状态与消息

```text
无冲突块: pending ↔ applied | ignored
冲突块: unresolved → resolved(left | right | both | base | manual | simple-auto)
        resolved → unresolved（撤销或相关区域再次编辑）
文件: draft → needs-review → applying → applied
                         ↘ stale / error / written-not-staged
会话: loading → ready → applying → applied
                     ↘ stale / error
```

| 方向 | 最小消息 |
| --- | --- |
| 宿主 → 界面 | `mergeSnapshot(sessionId, snapshotId, epoch, files, activeFile, changeBlocks, historyState)`、`compareSnapshot(...)`、`progress`、`operationResult` |
| 界面 → 宿主 | `changeDecision`、`applyNonConflicting(scope)`、`resolveSimpleConflict`、`undo`、`redo`、`resetDraft`、`selectConflictFile`、`applyMergeResult(sessionId, snapshotId, result, resolvedBlockIds, requestId)`、`abortGitOperation`、`exportPatch`、`applySelection` |

使用带版本的判别联合、运行时校验及会话/快照/请求 ID；忽略乱序的渲染响应和已关闭面板消息。所有草稿命令携带文件会话和预期历史游标，防止快速切换文件或重复点击把操作落到错误文件。写入前检查块完整性、输出大小、仓库快照和不应保留的冲突标记；编辑确认并非程序可以验证的语义正确性，保存前提示用户复核。仓库内写操作串行，比较等只读计算可取消。

## 3. 写回、暂存与中止

- 「保存结果并暂存」若仍有待解决块，先提供选择和预览并要求确认；无默认策略。提交保存请求后，宿主重新验证可信工作区、Git operation、HEAD、索引、文件及 VS Code dirty 文档状态。风险或陈旧快照直接拒绝；不自动合并外部编辑。
- 用 `workspace.fs.writeFile` 写回单文件，然后检查写回结果并对精确路径 `git add -- <path>`；验证该路径不再处于未合并状态。只暂存当前文件，不提交、不继续 rebase。写入与暂存不是原子操作；若写入完成、暂存失败，状态单独提示并在重新核验后提供重试。不得宣称能消除外部进程在校验和写入之间的竞态，不以复写旧内容假装回滚。
- 中止操作只映射当前已确证的 `git merge --abort`、`git rebase --abort` 或 `git cherry-pick --abort`。二次确认展示作用域和风险，重新校验操作身份；若有无法确认可保留的本地修改（包括 dirty 编辑器）或没有可识别的操作记录，不从插件中止，交由用户回到 SCM 处理。禁止用 `reset --hard` 作为回退。

## 4. 对比、提交历史、导出与选取

- 打开时解析当前 `HEAD` 为 A、目标 ref 为 B；面板绑定仓库和不可变端点。使用 `git rev-list --left-right --count A...B` 计算 A 独有/B 独有数量，分别用 `git log B..A` 与 `git log A..B` 分页读取独有提交。计数和日志只解释分叉历史，文件差异仍使用双端 `git diff A B` 而非三点比较。
- 提交视图和提交详情均为只读，选中提交不改变分支比较会话的 A/B。提交文件列表使用独立请求和缓存键，不与 A→B 文件勾选共享状态；首版不在该视图提供 cherry-pick、导出或应用按钮。
- 「交换分支」由宿主创建新会话，端点变为 B→A，重新获取计数、日志和文件列表；旧会话保持只读，可返回查看。新会话不继承勾选、预览或待写操作请求，所有异步响应按新会话 ID 隔离。
- 变更列表用 `git diff A B --name-status -z -M`，上下文为 `--unified=3`，Diff 按需加载、取消，缓存键包括仓库、A/B 和路径。重命名成对建模；二进制与不支持类型明确提示。选项不依赖工作区是否干净，但快照过期会禁用写操作。
- 完整 Diff 快照 URI 通过 `TextDocumentContentProvider` 提供，并交给 `vscode.diff`，复用并排/内联、搜索、空白、换行及键盘行为。面板内的路径过滤、差异文本搜索、行/词/字符高亮、并排视图和折叠未变更片段为 P1；所有查看设置只进入展示层，不参与 Patch 生成或路径选择。上一/下一差异和文件导航只操作只读快照，跳转源码使用相同 URI 与行号。
- P1「与工作树比较」使用独立会话类型，以目标 ref 和磁盘工作树为端点。结合 `git diff <ref>` 与 `git ls-files --others --exclude-standard -z` 纳入未跟踪文件；打开时存在 dirty 编辑器则提示先保存并阻止创建快照，避免磁盘与编辑器内容不一致。内容读取后进入只读快照，后续变化只标记 `stale`；首版禁用该模式的导出和应用。
- Patch 导出使用固定端点和选中精确路径（含重命名旧、新名），`--binary --full-index --no-color --no-ext-diff --no-textconv`；先弹出保存对话框，不写 Git 状态。忽略空白、折叠或高亮设置不能从导出内容中删去差异。
- 应用选中变更是工作区级 Patch，不使用 `git checkout <branch> -- <files>`（它会替换文件并改动索引），也不运行 `git cherry-pick`。限制为支持的文本路径、无正在进行的冲突操作、HEAD=A、受影响路径在索引和工作区都干净、目标路径没有未跟踪覆盖或 dirty 编辑器。使用同一份 Patch 依次执行 `git apply --check` 与 `git apply`，不使用 `--index`、`--3way`、`--reject` 或 `--unsafe-paths`，复核工作区和暂存区状态。预检不是锁；实际应用失败时重读受影响路径，报告真实结果，不自动重试或覆盖本地修改。

## 5. 性能、验证与实施顺序

- 行级 Diff 和 P1 字符级简单冲突计算一律在本地 Worker 中执行；超过 1,000 行绝不在渲染线程计算。可取消任务，超预算给出重试或只读提示。Monaco 只渲染可见行；按变更块锚点与 `view zones` 在三栏补齐高度，同步垂直滚动并抑制事件回环，横向滚动独立。提交日志分页加载，不阻塞文件树和首个 Diff；分支树按需展开，预览请求按选择去抖。
- 验收目标（尚未实测）：开发基线为 VS Code 桌面、4 核与 8 GiB 内存、本地 SSD；测试 10,000 行且约 100 个块的样本，记录至少 10 次打开时间（目标 P95 ≤ 2 s）和 30 次定位/决策/撤销延迟（目标 P95 ≤ 100 ms）。临时 Git 仓库覆盖 Merge、Rebase、add/add、空 Base/无 Base、删除、二进制、CRLF、Unicode/空格路径、两侧相邻修改和末尾无换行；验证写回前 Git 不被修改，暂存单文件，拒绝陈旧快照或 dirty 编辑器。
- 交互回归必须覆盖：全部/单侧无冲突应用及逐块恢复；跨决策、手动编辑和批量操作的连续 Undo/Redo；文件队列隔离与暂存失败后的上下文保留；简单冲突不可确定时禁用；交换分支后旧异步响应和勾选失效；提交选择不改变 A→B 文件范围；忽略空白不改变 Patch；工作树模式遇 dirty 编辑器时拒绝创建快照。

| 阶段 | 可验收交付 |
| --- | --- |
| 1 · 骨架与读路径 | TypeScript 扩展、仓库树、冲突/分支命令、Git 快照、提交分叉读取及冲突夹具；不改真实仓库。 |
| 2 · 合并 P0 | 文件队列、全部变更/仅冲突、三栏、无冲突作用域操作、全局 Undo/Redo、手动编辑、键盘同步与守卫，保存/暂存和中止风险确认；故障注入验证暂存失败、外部变更、关闭恢复。 |
| 3 · 对比 P0 | 固定方向、独有提交与计数、交换分支、提交/文件双视图、文件树与选择、三行上下文、完整 Diff、Patch 导出；重命名和二进制样本验证。 |
| 4 · 高级交互与操作 P1 | 简单冲突组合、版本两两比较、Diff 查看设置、只读工作树比较、选中文件应用预检及索引不变验证，处理竞争、未跟踪覆盖和重命名两端，执行性能、焦点和高对比主题回归。 |

每个阶段通过单测和仓库集成测试；P0 和 P1 发布前另外验证 VS Code 真实窗口、键盘/焦点管理及 Windows、macOS、Linux 的 CLI 行为。以上内容为目标设计；实际落地进度和保守实现边界如下。

## 6. 当前实现进度

- 阶段 1 已落地：扩展骨架、仓库/分支树、冲突 Stage 快照、固定 A→B 分支比较与独有提交计数、完整 Diff URI、临时仓库集成测试。
- 0.1.1 补齐独立 GUI 入口：活动栏容器与本地 SVG、常驻中文操作树、仓库视图标题工具栏、状态栏；分支／冲突单击直接打开面板。空仓库和未信任工作区保留操作说明，但未信任时不执行 Git；授予信任后刷新仓库。
- 阶段 2 主闭环已接入：`src/domain/merge.ts` 提供行级 Myers、全部变更块和草稿事务；`mergeWorker.ts` 由宿主 Node Worker 计算，预算超限回退整文件显式决策，无 Base 时也不猜测区间。
- 合并界面支持左/右/双方/Base、全部/单侧无冲突应用、整份/剩余策略与预览确认、统一撤销/重做、块搜索/过滤、同步滚动和只存在于视图的高度填充。手动编辑采用保守的整份复核模式：全部块重新待确认，确认整份结果后才能保存，撤销或重置可回到块模式；暂未实现局部 tracked-range 手动复核。
- 宿主验证会话、快照、完整块 ID 和工作区信任后进行原生二次确认。写回服务重新比较 HEAD、完整索引条目、操作元数据与磁盘散列，拒绝 dirty 文档、链接路径、混合行尾和 Git 自定义编码/过滤器。UTF-8/BOM/行尾取自磁盘文件，末尾换行取自结果；写后校验字节与当前文件的 Stage 0 对象。
- 一次只写回并暂存当前路径，不提交、不继续操作。写入/暂存异常返回 `written-not-staged`，表示未完成或状态不确定，不保证索引完全未变；结果只读保留，关闭重开也保留警告。没有自动回滚、自动重试或消除外部进程竞态的保证。
- 会话内最多缓存 20 份草稿，单份 checkpoint 上限 8 Mi 字符；超限可能不保留，扩展重启后清空。历史最多 100 笔，手动文本历史另受容量预算约束。快照变化时保留旧结果供复制，即使新来源无法预览也不丢弃；显式重新加载才放弃旧缓存。原生中止目前仅提供 SCM 引导。
- 实际消息为 `mergeSnapshot`、`mergeDraftRestored`、`mergeDraftStale`、`retainMergeDraft`、`discardMergeDraft`、`applyMergeResult`、`mergeSaved` 和 `mergeSaveCancelled` 等。草稿决策在 Webview 本地执行，宿主只接受受限保存/保留/复制协议，不接受通用 Git 命令。
- 已补充领域/Worker、历史容量、协议、Webview 与宿主控制器测试，及真实 Git 中的 Merge/Rebase/add-add、单文件暂存、CRLF/BOM、外部状态变化、链接、filter 和写入/暂存故障注入测试。DOM/Monaco/VS Code API 替身只验证控制器，不替代真实窗口验收；可用 `.vscode/launch.json` 与 `tasks.json` 在正常 Node/npm 环境启动开发宿主。

- 工具链与交付流程已接入：工作区私有 Node 22/npm、生产压缩构建、实际打入运行包的第三方许可证收集、VSIX 白名单与 ZIP/版本/活动栏图标和 GUI 贡献/Worker/CSS 资源及构建字节校验，输出安装包和 SHA256。项目自身许可证尚未选择，此包用于本地开发测试，不自动提交、推送或发布 Marketplace。
- `scripts/demo-repo.mjs` 每次新建四仓库隔离工作区，覆盖 Merge、Rebase、add/add 和干净分支比较；拒绝覆盖已有目录，隔离外部 Git 环境/配置和钩子，不在项目仓库制造冲突。
- `extension-tests/suite.ts` 在官方 VS Code 1.105.0 宿主验证真实 API。开发模式已通过激活、树/快照、运行包 Worker、完整 Diff、Webview 标签打开/切换和 dirty 文档/单文件 BOM/CRLF 写回暂存测试；VSIX 模式从独立安装目录加载被测插件，报告明确标注模式与路径，不使用开发源码冒充安装包。Linux 无桌面通过 Xvfb 启动；测试报告不声称验证了完整 Webview 视觉或原生保存确认的用户交互。
- `extension-tests/gui.ts` 仅连接测试启动器隔离宿主的本机 Electron 调试端口，通过真实鼠标事件验证活动栏、中文操作行、分支／冲突选择和状态栏，生成 GUI 截图。`test:gui` 覆盖开发模式，`test:vsix` 覆盖安装模式；报告以 `guiEntryVerified` 单独标记入口验证，不将其等同于完整 Webview 交互验收。

阶段 2 仍未整体验收：完整文件队列状态、全部可重绑命令及原生中止尚待补齐。阶段 3/4 的交换分支、Patch、选择性应用、简单冲突和版本两两比较等未开放。键盘/焦点、主题、性能目标及 Windows/macOS 跨平台验证尚未完成。
