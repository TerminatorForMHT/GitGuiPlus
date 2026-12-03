# Git GUI Plus — 核心功能深度设计文档 (JetBrains 对标版)

设计交付：[产品原型设计](docs/prototype-design.md) · [技术实施方案](docs/implementation-plan.md) · [可交互设计稿](docs/design.html)。将 `docs/design.html` 下载后在浏览器中打开即可体验；原型不连接真实 Git 仓库。

## 1. 核心设计理念：从"查看差异"到"解决冲突"

VSCode 原生 Git 体验侧重于 *Inspect（检查）*，而 JetBrains 侧重于 *Resolve（解决）*。本插件的设计重心必须转移到后者。

### 1.1 核心交互范式
- **三栏布局 (Three-Pane Layout)**：这是 JetBrains 合并工具的标志。左侧为当前分支（Local/Base），右侧为传入分支（Incoming/Remote），**中间为最终合并结果（Result/Merged）**。
- **显式操作块 (Explicit Action Blocks)**：每一个差异块（Hunk）都不是静态的高亮，而是带有可点击的操作按钮（Accept Left, Accept Right, Accept Both, Ignore）。
- **非破坏性预览**：在用户点击确认之前，所有的修改都在中间的 Result 面板中以"待应用"的状态展示，允许用户在提交前反复调整。

---

## 2. 功能模块一：JetBrains 风格三向合并编辑器 (The Merge Tool)

这是解决文件冲突的终极武器。当执行 Pull、Merge、Rebase 产生冲突时，自动唤起此编辑器。

### 2.1 界面布局规范

```text
┌───────────────────────────────────────────────────────────────────────────────┐
│  🔍 Search conflicts      [Previous ▲] [Next ▼]      [Apply All] [Abort]     │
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

#### A. 差异块（Conflict Hunk）的处理
在 JetBrains 中，冲突不是简单的红绿高亮，而是一个个独立的"卡片"。
- **视觉表现**：在 Left 和 Right 面板中，发生冲突的代码段被包裹在一个带有圆角的边框内。背景色区分来源（例如：左侧淡蓝表示你的修改，右侧淡绿表示传入的修改）。
- **中间面板（Result）**：默认显示 Base 版本（如果存在）或者留空，并在该位置悬浮一个**操作菜单（Action Menu）**。
- **操作菜单选项**：
  - `>> Accept Left`：将左侧代码写入中间结果，右侧对应区块标记为已解决（变灰或消失）。
  - `<< Accept Right`：将右侧代码写入中间结果。
  - `⇄ Accept Both`：先写入左侧，换行，再写入右侧（适用于追加场景）。
  - `✕ Ignore`：跳过此冲突，保持原样（通常用于 Base 版本）。
  - `✎ Manual Edit`：允许用户直接在中间面板的光标处进行自由编辑。

#### B. 导航与全局控制
- **顶部工具栏**：
  - `[Previous ▲] [Next ▼]`：快速跳转到上一个/下一个未解决的冲突块。解决一个少一个计数器。
  - `[Apply All]`：一键将所有剩余的冲突按默认策略（通常是保留双方或提示）处理。
  - `[Abort]`：放弃本次合并，回滚文件状态。
- **滚动同步**：三个面板必须严格绑定滚动条。滚动左侧，中间和右侧必须像素级同步。

#### C. 技术实现关键点 (给开发的备注)
- **不能使用原生 Diff**：VSCode 原生 `vscode.diff` 只有两栏且只读。必须使用 `vscode.window.createWebviewPanel` 或注册 `CustomTextEditor`。
- **Diff 算法库**：需要在 Webview 内部引入高性能 diff 库（如 `diff-match-patch` 或 `myers-diff`），自行计算 Left vs Base 和 Right vs Base 的差异，然后渲染成三个独立的 Monaco Editor 实例。
- **状态管理**：Webview 需要维护一个复杂的 State，记录每个 Hunk 的解决状态（Resolved/Unresolved），并在用户点击 Apply 时，将三个编辑器的内容拼接生成最终的 File Content，通过 `vscode.workspace.fs.writeFile` 写回磁盘。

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

1.  **文件状态图标化**：
    - `(M)` Modified：黄色/橙色图标。
    - `(A)` Added：绿色加号图标。
    - `(D)` Deleted：红色减号图标。
    - `(C)` Conflict：如果对比时发现潜在冲突，显示警告图标。
2.  **右侧 Inline Preview**：
    - 点击左侧文件树，右侧**不打开新标签页**，而是在当前 Panel 右侧直接渲染一个精简版的 Diff View。
    - 这个 Diff View 应该是**只读的、紧凑的**，只显示变更的行及其上下文（Context Lines = 3）。
3.  **批量操作能力 (JetBrains 精髓)**：
    - 在文件树上方提供复选框或批量操作栏。
    - 用户可以勾选多个文件，然后右键选择：
      - `Cherry-pick selected files`：仅将这些文件的差异应用到当前工作区（高级功能，底层调用 `git checkout <branch> -- <files>`）。
      - `Create Patch from selection`：将选中的文件差异导出为 `.patch` 文件。

---

## 4. 用户体验 (UX) 增强规范

为了真正达到 JetBrains 的流畅度，必须在细节上下功夫：

### 4.1 键盘优先 (Keyboard Centric)
JetBrains 用户极度依赖键盘。所有操作必须有快捷键：
- `Alt + ↑ / ↓`：在冲突块之间跳转。
- `Ctrl + Alt + Y` (Win) / `Cmd + Option + Y` (Mac)：Accept Left。
- `Ctrl + Alt + Z` (Win) / `Cmd + Option + Z` (Mac)：Accept Right。
- `Esc`：关闭合并工具/对比面板。

### 4.2 智能感知与防呆
- **自动检测冲突**：在执行 Pull/Merge 后，插件应自动扫描 `git status`，如果发现 `UU` (Unmerged) 状态的文件，主动弹出 Notification："检测到 3 个文件存在冲突，是否打开合并工具？"
- **Base 版本获取**：在做三向合并时，必须能获取到 `Ours`, `Theirs`, `Base` 三个版本的内容。如果 Git 没有提供 Base（例如某些 squash merge 场景），UI 上应明确提示 "Two-way merge mode" 并隐藏 Base 相关逻辑。

### 4.3 性能要求
- **大文件处理**：对于超过 1000 行的文件，Diff 计算不能在 UI 线程进行。必须使用 Web Worker 或在 Extension Host 后台计算好 Hunk 列表，再传给 Webview 渲染。
- **虚拟滚动**：三个 Monaco Editor 必须开启虚拟化，否则加载 10k 行代码会导致页面卡死。

---

## 5. 总结：与 VSCode 原生功能的区别矩阵

| 特性 | VSCode 原生 Git | Git GUI Plus (本设计) | JetBrains IDE |
| :--- | :--- | :--- | :--- |
| **合并视图** | 双栏 (Left vs Right)，无中间结果栏 | **三栏 (Left vs Result vs Right)**，带操作按钮 | 三栏，带操作按钮 |
| **冲突解决** | 手动编辑文本，或使用 CodeLens (Accept Current/Incoming) | **可视化 Block 操作**，点击按钮即生效，实时预览结果 | 可视化 Block 操作 |
| **分支对比** | 打开 Source Control 面板看文件列表，点文件开新 Diff Tab | **专用对比 Panel**，左侧树状列表，右侧 Inline 预览，支持 Cherry-pick | 专用 Compare Window |
| **多仓库管理** | 需切换 Workspace 或在 SCM 面板下拉选择 | **统一侧边栏树形结构**，颜色标识，一键展开所有分支 | Project 视图 + Git Log |
| **操作反馈** | 底部 Status Bar 小字提示 | **Toast 通知 + 面板内状态实时更新** | 底部事件日志 + 弹窗 |

