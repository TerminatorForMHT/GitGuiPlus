# Git GUI Plus — 核心功能深度设计文档 (JetBrains 对标版)

设计交付：[产品原型设计](docs/prototype-design.md) · [技术实施方案](docs/implementation-plan.md) · [可交互设计稿](docs/design.html)。将 `docs/design.html` 下载后在浏览器中打开即可体验；原型不连接真实 Git 仓库。

## 1. 核心设计理念：从"查看差异"到"解决冲突"

VSCode 原生 Git 体验侧重于 *Inspect（检查）*，而 JetBrains 侧重于 *Resolve（解决）*。本插件的设计重心必须转移到后者。

### 1.1 核心交互范式
- **三栏布局 (Three-Pane Layout)**：这是 JetBrains 合并工具的标志。左侧为当前操作中的本地版本（Local/Current），右侧为待合入版本（Incoming/Remote），**中间为最终合并结果（Result/Merged）**；Base 是双方共同祖先，不与左侧混为一谈。
- **显式操作块 (Explicit Action Blocks)**：每一个差异块（Change Block）都不是静态的高亮，而是带有可点击的操作按钮（Accept Left, Accept Right, Accept Both, Ignore）。
- **非破坏性预览**：在用户点击确认之前，所有的修改都在中间的 Result 面板中以"待应用"的状态展示，允许用户在提交前反复调整。

---

## 2. 功能模块一：JetBrains 风格三向合并编辑器 (The Merge Tool)

这是解决文件冲突的核心工具。当 Pull、Merge、Rebase 等操作产生冲突时，自动检测并更新冲突文件队列，通过通知和 SCM 入口提供打开操作，不抢占当前编辑焦点。

### 2.1 界面布局规范

```text
┌───────────────────────────────────────────────────────────────────────────────┐
│  🔍 Search conflicts      [Previous ▲] [Next ▼]   [Save & Stage] [Abort]     │
├───────────────────┬───────────────────────────┬───────────────────────────────┤
│ ◄ Local (Current) │       MERGED RESULT       │ Incoming (Remote) ►           │
│   emp_fix_func    │                           │    origin/master              │
├───────────────────┼───────────────────────────┼───────────────────────────────┤
│                   │                           │                               │
│  import time      │  import time              │  import time                  │
│  import shlex     │  import shlex             │  import shlex                 │
│                   │                           │                               │
│ ┌───────────────┐ │ ┌───────────────────────┐ │ ┌───────────────────────────┐ │
│ │from Lib.Tool..│ │ │>> from Lib.ToolLib... │ │ │from Lib.CommonLib.Zephyr..│ │
│ │               │ │ │                       │ │ │                           │ │
│ │               │ │ │   [Accept Left]       │ │ │                           │ │
│ │               │ │ │   [Accept Right]      │ │ │                           │ │
│ │               │ │ │   [Accept Both]       │ │ │                           │ │
│ │               │ │ └───────────────────────┘ │ │                           │ │
│ └───────────────┘ │                           │ └───────────────────────────┘ │
│                   │                           │                               │
│  DECODED_BMC_USR  │  DECODED_BMC_USR = base64 │  DECODED_BMC_USR = base64     │
│  = base64.b64...  │  .b64decode(BMC_USR...    │  .b64decode(BMC_USR...        │
│                   │                           │                               │
├───────────────────┴───────────────────────────┴───────────────────────────────┤
│  Legend: 🟦 Your changes  🟩 Their changes  🟨 Conflicts  ⬜ Unchanged        │
└───────────────────────────────────────────────────────────────────────────────┘
```

### 2.2 详细交互逻辑

#### A. 变更块与冲突块的处理
在 JetBrains 中，冲突不是简单的红绿高亮，而是一个个独立的"卡片"。
- **视觉表现**：在 Left 和 Right 面板中，发生冲突的代码段被包裹在一个带有圆角的边框内。背景色区分来源（例如：左侧淡蓝表示你的修改，右侧淡绿表示传入的修改）。
- **中间面板（Result）**：无冲突内容按当前决策进入结果；尚未解决的冲突位置默认显示 Base（如果存在）或者留空，并提供**操作菜单（Action Menu）**。
- **操作菜单选项**：
  - `>> Accept Left`：将左侧代码写入中间结果，右侧对应区块标记为已解决（变灰或消失）。
  - `<< Accept Right`：将右侧代码写入中间结果。
  - `⇄ Accept Both`：先写入左侧，换行，再写入右侧（适用于追加场景）。
  - `✕ Ignore`：跳过此冲突，保持原样（通常用于 Base 版本）。
  - `✎ Manual Edit`：允许用户直接在中间面板的光标处进行自由编辑。

#### B. 导航、无冲突修改与全局控制
- **统一变更块**：除冲突外，也显示左侧/右侧无冲突修改和双方相同修改；默认显示全部变更，可切换为仅未解决冲突。自动合并的块仍能逐块审查、恢复 Base 或撤销。
- **无冲突操作**：提供 `Apply All Non-Conflicting`、`Apply Left Non-Conflicting`、`Apply Right Non-Conflicting`，分别应用全部、仅左侧或仅右侧的无冲突修改。它们只修改中间草稿，不处理冲突，也不写磁盘。
- **简单冲突**：P1 对同行不同位置等可确定组合的简单冲突提供 `Resolve Simple Conflicts`；必须预览、可撤销，无法确定时禁用，不进行语义猜测。
- **顶部工具栏**：
  - `[Previous ▲] [Next ▼]`：在全部变更或未解决冲突中导航；到文件末尾时提示是否进入下一份文件。
  - `[Save & Stage]`：中文为“保存结果并暂存”。若仍有未解决块，必须显式选择无默认值的批量策略并预览；成功后只写回并暂存当前文件，不提交、不继续 Rebase。
  - `[Abort]`：独立危险操作，二次确认后才中止当前已识别的 Git 操作。
- **滚动同步**：三个面板默认按变更块语义对齐并同步垂直滚动；可临时解除同步。补齐高度只存在于视图层，不写入正文。

#### C. 文件队列与操作历史
- **冲突文件队列**：每份文件显示待解决数、草稿、待复核、已暂存、已写入未暂存、过期和错误状态。支持整份采用一侧和下一未解决文件；整份采用仍先形成草稿，保存成功后才建议切换文件。
- **全局撤销/重做**：块决策、无冲突批量应用、简单冲突、手动编辑和重置草稿共享同一时间线，文本、块状态、计数和文件队列同步回退。保存成功后不通过 Undo 隐式再次写盘。
- **版本两两比较**：P1 可只读比较 Base、左侧、右侧和中间结果，返回后恢复草稿、光标与滚动位置。

#### D. 技术实现关键点 (给开发的备注)
- **不能使用原生 Diff 实现三栏合并**：使用 `vscode.window.createWebviewPanel` 或注册 `CustomTextEditor`，渲染三个独立的 Monaco Editor 实例；完整两栏 Diff 仍可复用 `vscode.diff`。
- **Diff 算法库**：引入高性能 Diff 库，在本地 Worker 中计算 Left vs Base 和 Right vs Base；P1 的简单冲突组合同样放在 Worker 中，不能阻塞渲染线程。
- **状态管理**：领域模型统一记录无冲突块、相同修改和冲突块，并以事务维护全局 Undo/Redo。保存时序列化中间结果编辑器，而非拼接三个编辑器；通过 `vscode.workspace.fs.writeFile` 写回后只暂存当前路径。

---

## 3. 功能模块二：结构化分支对比视图 (Branch Comparison Tree)

JetBrains 的 "Compare with Branch" 不仅仅是列出文件，它提供了一个**可操作的变更清单**。

### 3.1 触发入口
在侧边栏分支树上，右键点击任意分支 -> 选择 `与当前分支比较 (Compare with Current)`。

### 3.2 界面设计：变更清单面板 (Changes List Panel)

弹出一个占据编辑器区域一半或全屏的 Panel，左侧是文件树，右侧是该文件的 Diff。

```text
┌─────────────────────────────────────────────────────────────────────┐
│  Comparing: emp_fix_func  ➔  origin/master          [Close]         │
├──────────────────────────────┬──────────────────────────────────────┤
│ 📂 Changed Files (12)        │  emp_interface.py                    │
│                              │                                      │
│ 📁 Lib/FeatureLib/           │  @@ -35,7 +35,9 @@                   │
│   ✏️ emp_interface.py (M)    │  from Lib.CommonLib.CmdLib...        │
│   ✏️ env_config.py (M)       │  from Lib.FeatureLib.EMPSystem...    │
│                              │ +from Lib.FeatureLib.EMPSys.cmd_err..│
│ 📁 Lib/CommonLib/            │ +from Lib.FeatureLib.EMPSys.gdb_cm.. │
│   ➕ ZephyrCmd.py (A)        │  from Lib.FeatureLib.EMPSystem.env.. │
│   ❌ OldModule.py (D)        │                                      │
│                              │  [View Full Diff in Editor]          │
│ 📁 Tests/                    │                                      │
│   ✏️ test_base.py (M)        │                                      │
│                              │                                      │
│                              │                                      │
└──────────────────────────────┴──────────────────────────────────────┘
```

### 3.3 核心交互细节

1. **文件状态图标化**：
   - `(M)` Modified：黄色/橙色图标。
   - `(A)` Added：绿色加号图标。
   - `(D)` Deleted：红色减号图标。
   - `(C)` Conflict：只标记已经确认的冲突，不从普通两提交 Diff 推断潜在冲突。
2. **右侧 Inline Preview**：
   - 点击左侧文件树，右侧**不打开新标签页**，而是在当前 Panel 右侧直接渲染一个精简版的 Diff View。
   - 这个 Diff View 应该是**只读的、紧凑的**，只显示变更的行及其上下文（Context Lines = 3）。
3. **批量操作能力 (JetBrains 精髓)**：
   - 在文件树上方提供复选框或批量操作栏；文件预览选择与批处理勾选互不影响。
   - `Create Patch from selection`：将固定 A→B 快照中选中文件的差异导出为 `.patch`，不修改 Git 状态。
   - `Apply selected changes`（P1）：通过 `git apply --check` 和 `git apply` 只修改工作区，不暂存、不提交。它不是提交级 cherry-pick，也不得用会改动索引的 `git checkout <branch> -- <files>` 代替。

### 3.4 提交维度、方向与工作树

- **提交 / 变更文件双视图**：提交视图默认列出目标 B 独有提交，可切换为当前 A 独有提交，并显示领先/落后计数；文件视图始终展示完整 A→B 差异，选中提交不会改变文件比较范围。
- **交换分支**：显式交换 A/B 后创建新快照，清空旧勾选与预览，避免把旧 Patch 误用于反方向。
- **与工作树比较**（P1）：独立只读模式，用于检查目标分支与本地未提交状态的差异；首版不提供从该模式导出或应用。
- **Diff 审查能力**：完整 Diff 使用 VS Code 差异编辑器提供并排/内联、搜索等能力；面板预览 P1 增加路径过滤、差异文本搜索、行/词/字符高亮、空白策略、折叠未变更片段及上一/下一差异、上一/下一文件。显示设置不得影响导出或应用内容。

---

## 4. 用户体验 (UX) 增强规范

为了真正达到 JetBrains 的流畅度，必须在细节上下功夫：

### 4.1 键盘优先 (Keyboard Centric)
JetBrains 用户极度依赖键盘。所有核心操作都必须有命令入口并允许重绑：
- `Alt + ↑ / ↓`：按当前过滤条件在全部变更或未解决冲突之间跳转。
- `Ctrl + Alt + Y` (Win) / `Cmd + Option + Y` (Mac)：Accept Left。
- `Ctrl + Alt + Z` (Win) / `Cmd + Option + Z` (Mac)：Accept Right。
- Undo/Redo 遵循 VS Code 默认键位，覆盖块决策、批量操作和手动编辑。
- 上一/下一文件、Accept Both、保留 Base、重置草稿和完整 Diff 也注册为命令，不能只支持鼠标。
- `Esc`：先退出菜单/对话框或手动编辑态，再触发安全关闭；快捷键不全局覆盖输入框和其他编辑器。

### 4.2 智能感知与防呆
- **自动检测冲突**：在扩展激活、Git 状态变动和执行命令后扫描 `git ls-files -u -z`，覆盖 `UU` 之外的未合并 Stage 组合，并识别 Merge、Rebase、Cherry-pick 操作上下文。
- **Base 版本获取**：在做三向合并时读取 Stage 1/2/3 的 Base、左、右版本。Stage 1 缺失时明确提示 "Two-way merge mode"，禁用保留 Base 和简单三向组合，不把空文件误当成缺失 Base。
- **外部变更保护**：HEAD、索引 Stage、磁盘文件或 Git 操作身份变化后将当前文件标为过期；保留草稿供复制，但禁止直接覆盖新版本。
- **焦点与反馈**：切换文件、撤销、保存和关闭对话框后恢复合理焦点；文件队列、未解决计数、已写入未暂存和过期状态不能只通过 Toast 短暂表达。

### 4.3 性能要求
- **大文件处理**：行级 Diff 和字符级简单冲突计算必须在本地 Worker 中进行；超过 1000 行的文件不得在 UI 线程计算。变更块模型生成后再传给 Webview 渲染。
- **虚拟化与按需加载**：Monaco 只渲染可见行，提交日志分页加载，分支树按需展开，Diff 预览按选择去抖并支持取消，避免日志或大文件阻塞首个可交互界面。

---

## 5. 总结：与 VSCode 原生功能的区别矩阵

| 特性 | VSCode 原生 Git | Git GUI Plus (本设计) | JetBrains IDE |
| :--- | :--- | :--- | :--- |
| **合并视图** | 双栏 (Left vs Right)，无中间结果栏 | **三栏 (Left vs Result vs Right)**，显示全部变更并支持仅冲突过滤 | 三栏合并与变更导航 |
| **无冲突修改** | 主要由 Git 自动合并，缺少块级审查 | 全部/单侧应用、逐块恢复和撤销，只影响草稿 | 全部/单侧应用无冲突修改 |
| **冲突解决** | 手动编辑文本，或使用 CodeLens (Accept Current/Incoming) | **可视化 Block 操作**、全局 Undo/Redo、文件队列；P1 简单冲突组合 | Block 操作、简单冲突组合、Undo/Redo |
| **分支对比** | 打开 Source Control 面板看文件列表，点文件开新 Diff Tab | **提交/文件双视图**、领先/落后、交换分支、Inline/完整 Diff、Patch 与选择性应用 | 独有提交、交换基准、文件 Diff、工作树比较 |
| **多仓库管理** | 需切换 Workspace 或在 SCM 面板下拉选择 | **统一侧边栏树形结构**，每个面板绑定明确仓库 | Project 视图 + Git Log |
| **操作反馈** | 底部 Status Bar 小字提示 | **Toast + 面板状态 + 文件级草稿/错误/过期反馈** | 底部事件日志 + 弹窗 |

---

## 6. 本地构建与验证

需要 Node.js 20+、npm、本地 Git 和 VS Code 1.105+：

```sh
npm ci
npm run check
```

在 VS Code 中按 `F5` 运行“运行 Git GUI Plus 扩展”，会先执行构建任务。开发宿主窗口的 SCM 中展开 Git GUI Plus 仓库树，通过冲突文件入口打开合并工具，通过分支右键菜单打开比较。首次使用建议在临时测试仓库中验证。

实现入口为 `src/extension.ts`；Git 读写与守卫位于 `src/git/`，SCM 树位于 `src/scm/`，纯合并模型及历史位于 `src/domain/`，宿主位于 `src/panels/`，界面位于 `src/webviews/`。构建输出到 `dist/` 与 `media/`，Monaco、浏览器 Worker 和宿主计算 Worker 均本地打包。

### 6.1 当前已实现
- 阶段 1：多仓库/分支树、冲突 Stage 1/2/3 快照、固定提交方向的分支比较、独有提交与计数、内联与完整 Diff。
- 阶段 2 主闭环：三向行级变更块、左/右/双方/Base 决策、全部/单侧无冲突应用、整份/剩余策略、预览确认、可编辑结果、统一撤销/重做、搜索过滤与同步滚动。
- 直接编辑中央结果会进入整份手动复核模式；必须确认整份结果才能保存。仍有待处理块时保存不可用，应先显式选择策略；选择和确认草稿都不会写磁盘。
- 保存由宿主二次确认，检查信任、HEAD、完整索引、Git 操作身份、磁盘散列及 dirty 文档，只写回并暂存当前路径，不提交、不继续 Git 操作。
- 写回保留磁盘 UTF-8/BOM/CRLF；末尾换行由结果文本决定。混合行尾、不可解码内容、链接目标、自定义 Git filter/working-tree-encoding 等风险输入拒绝写回。
- 切换和关闭可恢复本次扩展会话的草稿及历史；最多缓存 20 份，超出容量可能不保留，扩展重启后清空。快照变化时保留旧结果供复制；写入/暂存失败或状态不确定时也保留只读结果，不自动重写或回滚。

### 6.2 验证与剩余边界
`npm run check` 执行 TypeScript 检查、esbuild 构建和 Node 测试。测试包含合并模型/Worker、历史、Webview/宿主控制器和真实临时 Git 仓库中的写回、单文件暂存及故障注入。控制器测试使用 DOM/Monaco/VS Code API 替身，不等同于真实扩展窗口验收。

本版本仍在开发：原生中止目前只引导回 SCM；完整文件队列状态、可重绑合并命令、字符级简单冲突、版本两两比较、交换分支、Patch 导出与选择性应用等尚待后续阶段。快照保护无法消除外部进程竞态；真实 VS Code 窗口、键盘/视觉、性能指标及 Windows/macOS 验证尚未完成。前文为产品目标，不代表所有功能已交付。

无 npm 环境可使用 `scripts/install-locked.py` 做受限依赖安装：需要 Python 3.12+，仅下载并校验当前锁文件中的官方 npm 归档，不执行安装钩子；不替代正常开发的 `npm ci`。

