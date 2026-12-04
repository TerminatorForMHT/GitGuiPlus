import * as monaco from 'monaco-editor/esm/vs/editor/editor.api';
import 'monaco-editor/min/vs/editor/editor.main.css';
import './merge.css';
import type { HostToWebviewMessage, MergeSnapshot } from '../../contracts';
import { MergeDraft, isDraftCheckpoint, type MergeChoice, type ChangeBlock } from '../../domain/merge';
import { element } from '../shared/dom';
import { postToHost } from '../shared/host';
import { fileName } from '../shared/paths';

declare global {
  interface Window {
    gitGuiPlus: {
      editorWorkerUrl: string;
    };
  }
}

globalThis.MonacoEnvironment = {
  getWorker: () => new Worker(window.gitGuiPlus.editorWorkerUrl),
};

const app = document.getElementById('app');
if (!app) {
  throw new Error('缺少 Webview 挂载节点。');
}
app.className = 'merge-app';

const topbar = element('header', 'topbar');
const brand = element('strong', 'brand', 'Git GUI Plus');
const phaseBadge = element('span', 'phase-badge', '阶段2 · 合并草稿');
topbar.append(brand, phaseBadge);

const workspace = element('div', 'merge-workspace');
const sidebar = element('aside', 'conflict-sidebar');
sidebar.setAttribute('aria-label', '冲突文件队列');
const queueHeading = element('h2', 'sidebar-heading', '冲突文件');
const queueSummary = element('p', 'sidebar-summary', '等待宿主提供文件队列');
const queueList = element('ul', 'conflict-list');
const queueNote = element(
  'p',
  'sidebar-note',
  '切换与关闭保留本次会话草稿；保存并暂存需要单独确认。重启扩展后草稿不保留。',
);
sidebar.append(queueHeading, queueSummary, queueList, queueNote);

const content = element('main', 'merge-content');
content.setAttribute('aria-busy', 'true');
const snapshotHeader = element('header', 'snapshot-header');
const titleRow = element('div', 'title-row');
const repositoryName = element('h1', 'repository-name', '合并快照');
const operationBadge = element('span', 'operation-badge', '等待快照');
titleRow.append(repositoryName, operationBadge);
const activeFile = element('p', 'active-file', '尚未提供文件路径');

const metadata = element('dl', 'snapshot-metadata');
function metadataItem(label: string): HTMLElement {
  const item = element('div', 'metadata-item');
  const term = element('dt', '', label);
  const value = element('dd', '', '—');
  item.append(term, value);
  metadata.append(item);
  return value;
}
const headValue = metadataItem('HEAD');
const eolValue = metadataItem('行尾');
const bomValue = metadataItem('BOM');
const finalNewlineValue = metadataItem('末尾换行');
snapshotHeader.append(titleRow, activeFile, metadata);

const errorBanner = element('div', 'error-banner');
errorBanner.setAttribute('role', 'alert');
errorBanner.hidden = true;

const stageNotice = element(
  'div',
  'stage-notice',
  '左、右只读，中间为结果草稿。块决策不写磁盘；直接编辑中间结果会进入整份手动复核模式。',
);

let snapshot: MergeSnapshot | undefined;
let draft: MergeDraft | undefined;
let currentBlock = 0;
let updating = false;
let saveRequest: string | undefined;
let locked = false;
let lockReason = '已写入 · 只读审查';
let selecting = false;
const toolbar = element('div', 'merge-toolbar');
const actionButtons: HTMLButtonElement[] = [];
function command(label: string, action: () => void | Promise<void>, parent = toolbar): HTMLButtonElement {
  const button = element('button', 'merge-command', label);
  button.type = 'button';
  button.addEventListener('click', async () => { try { await action(); } catch (error) { setStatus(String(error)); } });
  parent.append(button); actionButtons.push(button); return button;
}
const undoButton = command('撤销', () => { draft?.undo(); updateDraft(); });
const redoButton = command('重做', () => { draft?.redo(); updateDraft(); });
command('重置草稿', async () => {
  if (await confirmAction('将草稿恢复到初始状态？可通过撤销恢复，不修改磁盘。')) { draft?.reset(); updateDraft(); }
});
for (const choice of ['left', 'right'] as const) {
  command(`整份采用${choice === 'left' ? '左侧' : '右侧'}`, async () => {
    if (await confirmAction('替换整份草稿的所有块决策？不写磁盘，可撤销。')) { draft?.chooseAll(choice); updateDraft(); }
  });
}
for (const choice of ['left', 'right', 'both'] as const) {
  command(`剩余采用${choice === 'left' ? '左侧' : choice === 'right' ? '右侧' : '双方'}`, async () => {
    if (!draft || draft.manual || !draft.pending.length) return;
    const candidate = new MergeDraft(draft.model, draft.autoApply, draft.checkpoint());
    candidate.chooseAll(choice, true);
    if (await confirmAction(`按此策略处理 ${draft.pending.length} 个剩余块？已处理块不变。`, candidate.content)) {
      draft.chooseAll(choice, true); updateDraft();
    }
  });
}
for (const scope of ['all', 'left', 'right'] as const) {
  command(`应用${scope === 'all' ? '全部' : scope === 'left' ? '左侧' : '右侧'}无冲突`, () => { draft?.applyNonConflicting(scope); updateDraft(); });
}
const manualButton = command('确认整份手动结果', () => { draft?.confirmManual(); updateDraft(); });
const saveButton = command('保存结果并暂存', () => {
  if (!snapshot || !draft || draft.pending.length || draft.needsReview) {
    setStatus('请先明确处理全部变更块并确认手动结果；不会隐式选择剩余冲突。'); return;
  }
  saveRequest = `save-${Date.now()}`; updateControls();
  postToHost({ type: 'applyMergeResult', sessionId: snapshot.sessionId, snapshotId: snapshot.snapshotId,
    requestId: saveRequest, result: draft.content, resolvedBlockIds: draft.resolvedIds });
});
saveButton.classList.add('primary');
const navigation = element('div', 'merge-toolbar');
const search = element('input', 'block-search');
search.type = 'search'; search.placeholder = '搜索变更块、行号或内容'; search.setAttribute('aria-label', '搜索变更块');
const viewFilter = element('select'); viewFilter.setAttribute('aria-label', '变更块显示范围');
for (const [value, text] of [['all', '全部变更'], ['conflict', '仅冲突']]) {
  const option = element('option', '', text); option.value = value; viewFilter.append(option);
}
navigation.append(search, viewFilter);
const prevButton = command('上一个冲突', () => navigate(-1), navigation);
const nextButton = command('下一个冲突', () => navigate(1), navigation);
const counter = element('span', 'block-counter'); counter.setAttribute('role', 'status'); navigation.append(counter);
const reloadButton = command('重新加载', async () => {
  if (!snapshot || !await confirmAction('重新读取磁盘与索引会放弃当前草稿。需要保留时请先复制结果。')) return;
  postToHost({ type: 'discardMergeDraft', sessionId: snapshot.sessionId, snapshotId: snapshot.snapshotId });
  draft = snapshot.mergeModel ? new MergeDraft(snapshot.mergeModel, snapshot.autoApply ?? true) : undefined;
  locked = false; requestFile(snapshot.activeFile);
}, navigation);
command('复制结果', () => { if (snapshot && draft) postToHost({ type: 'copyMergeResult', sessionId: snapshot.sessionId, result: draft.content }); }, navigation);
command('在 SCM 处理中止', () => { if (snapshot) postToHost({ type: 'showMergeScm', sessionId: snapshot.sessionId }); }, navigation);
const blockHeading = element('h2', 'sidebar-heading', '变更块');
const blockList = element('div', 'block-list');
const blockActions = element('div', 'merge-toolbar block-actions');
const decisionButtons: HTMLButtonElement[] = [];
for (const choice of ['left', 'right', 'both', 'base'] as const) {
  decisionButtons.push(command(({ left: '采用左侧', right: '采用右侧', both: '保留双方', base: '保留 Base' })[choice], () => choose(choice), blockActions));
}
command('恢复待处理', () => { const block = activeBlock(); if (block) { draft?.choose(block.id, 'pending'); updateDraft(); } }, blockActions);
sidebar.append(blockHeading, blockList);
search.addEventListener('input', () => { renderBlocks(); updateControls(); });
viewFilter.addEventListener('change', () => { renderBlocks(); updateControls(); });

const statePanel = element('section', 'state-panel');
const stateTitle = element('h2', '', '等待合并快照');
const stateText = element('p', '', '页面加载后将从宿主接收 MergeSnapshot。');
statePanel.append(stateTitle, stateText);

const editorArea = element('section', 'editor-area');
editorArea.setAttribute('aria-label', '三栏合并草稿');
editorArea.hidden = true;
const editorScroll = element('div', 'editor-scroll');
const editorGrid = element('div', 'editor-grid');

interface EditorPane {
  host: HTMLElement;
  title: HTMLElement;
  label: HTMLElement;
}

function createEditorPane(titleText: string, className: string): EditorPane {
  const pane = element('section', `editor-pane ${className}`);
  const heading = element('div', 'editor-heading');
  const title = element('h2', '', titleText);
  const readonly = element('span', 'readonly-label', className === 'base-pane' ? '可编辑草稿' : '只读');
  heading.append(title, readonly);
  const host = element('div', 'editor-host');
  pane.append(heading, host);
  editorGrid.append(pane);
  return { host, title, label: readonly };
}

const leftPane = createEditorPane('左侧 · 当前版本', 'left-pane');
const basePane = createEditorPane('合并结果', 'base-pane');
const rightPane = createEditorPane('右侧 · 待合入版本', 'right-pane');
const editorPanes = [leftPane, basePane, rightPane];
editorScroll.append(editorGrid);
editorArea.append(editorScroll);
content.append(snapshotHeader, errorBanner, stageNotice, toolbar, navigation, blockActions, statePanel, editorArea);
workspace.append(sidebar, content);

const statusBar = element('footer', 'status-bar', '正在等待宿主提供合并快照…');
statusBar.setAttribute('role', 'status');
statusBar.setAttribute('aria-live', 'polite');
statusBar.setAttribute('aria-atomic', 'true');
app.append(topbar, workspace, statusBar);
const confirmationDialog = element('dialog', 'merge-dialog');
confirmationDialog.setAttribute('aria-label', '确认草稿操作');
app.append(confirmationDialog);
let cancelConfirmation: (() => void) | undefined;
function confirmAction(question: string, preview?: string): Promise<boolean> {
  cancelConfirmation?.();
  const focus = document.activeElement as HTMLElement | null;
  const sessionId = snapshot?.sessionId;
  const currentDraft = draft;
  confirmationDialog.replaceChildren(element('h2', '', '确认草稿操作'), element('p', '', question));
  if (preview !== undefined) confirmationDialog.append(element('pre', 'result-preview', preview.slice(0, 4000) + (preview.length > 4000 ? '\n…预览截断，应用后请检查完整结果。' : '')));
  return new Promise(resolve => {
    let finished = false;
    const finish = (accepted: boolean) => {
      if (finished) return;
      finished = true; cancelConfirmation = undefined;
      confirmationDialog.close(); focus?.focus();
      resolve(accepted && sessionId === snapshot?.sessionId && currentDraft === draft && !saveRequest && !selecting);
    };
    cancelConfirmation = () => finish(false);
    const cancel = element('button', 'merge-command', '取消'); cancel.type = 'button'; cancel.autofocus = true;
    const accept = element('button', 'merge-command primary', '确认草稿操作'); accept.type = 'button';
    cancel.onclick = () => finish(false); accept.onclick = () => finish(true);
    confirmationDialog.oncancel = event => { event.preventDefault(); finish(false); };
    confirmationDialog.append(cancel, accept); confirmationDialog.showModal();
  });
}

let editors: monaco.editor.IStandaloneCodeEditor[] = [];
let models: monaco.editor.ITextModel[] = [];
let scrollSubscriptions: Array<{ dispose(): void }> = [];
let syncingScroll = false;

const extensionLanguages: Record<string, string> = {
  '.bat': 'bat',
  '.c': 'c',
  '.cc': 'cpp',
  '.cfg': 'ini',
  '.cjs': 'javascript',
  '.cmd': 'bat',
  '.cpp': 'cpp',
  '.cs': 'csharp',
  '.css': 'css',
  '.cxx': 'cpp',
  '.d.ts': 'typescript',
  '.go': 'go',
  '.h': 'c',
  '.hpp': 'cpp',
  '.htm': 'html',
  '.html': 'html',
  '.ini': 'ini',
  '.java': 'java',
  '.js': 'javascript',
  '.json': 'json',
  '.jsonc': 'json',
  '.jsx': 'javascript',
  '.less': 'less',
  '.markdown': 'markdown',
  '.md': 'markdown',
  '.mjs': 'javascript',
  '.php': 'php',
  '.ps1': 'powershell',
  '.py': 'python',
  '.rb': 'ruby',
  '.rs': 'rust',
  '.scss': 'scss',
  '.sh': 'shell',
  '.sql': 'sql',
  '.svelte': 'svelte',
  '.toml': 'toml',
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.txt': 'plaintext',
  '.vue': 'vue',
  '.xml': 'xml',
  '.yaml': 'yaml',
  '.yml': 'yaml',
  '.zsh': 'shell',
};
const extensionsByLength = Object.entries(extensionLanguages).sort(
  ([left], [right]) => right.length - left.length,
);
const fileNameLanguages: Record<string, string> = {
  dockerfile: 'dockerfile',
  license: 'plaintext',
  makefile: 'makefile',
};

function inferLanguage(path: string): string {
  const normalized = path.replace(/\\/g, '/').toLowerCase();
  const name = fileName(normalized);
  const languages = monaco.languages.getLanguages();

  for (const language of languages) {
    if (language.filenames?.some(candidate => candidate.toLowerCase() === name)) {
      return language.id;
    }
  }

  let registeredMatch: { id: string; length: number } | undefined;
  for (const language of languages) {
    for (const extension of language.extensions ?? []) {
      const normalizedExtension = extension.toLowerCase();
      if (
        normalized.endsWith(normalizedExtension)
        && normalizedExtension.length > (registeredMatch?.length ?? 0)
      ) {
        registeredMatch = { id: language.id, length: normalizedExtension.length };
      }
    }
  }
  if (registeredMatch) {
    return registeredMatch.id;
  }

  if (fileNameLanguages[name]) {
    return fileNameLanguages[name];
  }
  for (const [extension, language] of extensionsByLength) {
    if (normalized.endsWith(extension)) {
      return language;
    }
  }
  return 'plaintext';
}

function monacoTheme(): string {
  const classes = document.body.classList;
  if (classes.contains('vscode-high-contrast-light')
    || (classes.contains('vscode-high-contrast') && classes.contains('vscode-light'))) {
    return 'hc-light';
  }
  if (classes.contains('vscode-high-contrast')) {
    return 'hc-black';
  }
  return classes.contains('vscode-light') ? 'vs' : 'vs-dark';
}

function disposeEditors(): void {
  decorationIds = [[], [], []]; zoneIds = [[], [], []];
  for (const subscription of scrollSubscriptions) {
    subscription.dispose();
  }
  scrollSubscriptions = [];
  for (const editor of editors) {
    editor.dispose();
  }
  editors = [];
  for (const model of models) {
    model.dispose();
  }
  models = [];
  for (const pane of editorPanes) {
    pane.host.replaceChildren();
  }
}

function createReadonlyEditor(
  host: HTMLElement,
  contentValue: string,
  language: string,
  ariaLabel: string,
): void {
  const model = monaco.editor.createModel(contentValue, language);
  const editor = monaco.editor.create(host, {
    model,
    readOnly: host !== basePane.host || locked,
    domReadOnly: host !== basePane.host || locked,
    readOnlyMessage: { value: '来源只读；保存后结果也只读。' },
    ariaLabel,
    automaticLayout: true,
    folding: true,
    fontFamily: 'var(--vscode-editor-font-family)',
    fontSize: 13,
    lineNumbersMinChars: 3,
    minimap: { enabled: false },
    padding: { top: 8, bottom: 8 },
    renderLineHighlight: 'none',
    scrollBeyondLastLine: false,
    scrollbar: { useShadows: false },
    wordWrap: 'off',
  });
  model.setEOL(monaco.editor.EndOfLineSequence.LF);
  if (host === basePane.host) {
    scrollSubscriptions.push(editor.onDidChangeModelContent(() => {
      if (updating || locked || selecting || saveRequest || !draft) return;
      draft.edit(editor.getValue()); updateDraft(false);
    }));
  }
  models.push(model);
  editors.push(editor);
}

function renderEditors(snapshot: MergeSnapshot): void {
  monaco.editor.setTheme(monacoTheme());
  const language = inferLanguage(snapshot.activeFile);
  const contents = [
    snapshot.left?.content ?? '',
    draft?.content ?? snapshot.base?.content ?? '',
    snapshot.right?.content ?? '',
  ];
  const labels = ['左侧只读快照', '可编辑合并结果', '右侧只读快照'];

  editorPanes.forEach((pane, index) => {
    pane.host.setAttribute('aria-label', `${snapshot.activeFile} · ${labels[index]}`);
    createReadonlyEditor(pane.host, contents[index], language, labels[index]);
  });

  editors.forEach((source, sourceIndex) => {
    scrollSubscriptions.push(source.onDidScrollChange(event => {
      if (syncingScroll || !event.scrollTopChanged) {
        return;
      }
      syncingScroll = true;
      try {
        editors.forEach((target, targetIndex) => {
          if (
            targetIndex !== sourceIndex
            && Math.abs(target.getScrollTop() - event.scrollTop) > 0.5
          ) {
            target.setScrollTop(event.scrollTop);
          }
        });
      } finally {
        syncingScroll = false;
      }
    }));
  });
}

let decorationIds: string[][] = [[], [], []];
let zoneIds: string[][] = [[], [], []];
function activeBlock(): ChangeBlock | undefined { return draft?.model.blocks[currentBlock]; }
function retainDraft(): void {
  if (snapshot && draft && !locked) postToHost({ type: 'retainMergeDraft', sessionId: snapshot.sessionId,
    snapshotId: snapshot.snapshotId, checkpoint: draft.checkpoint() });
}
function requestFile(path: string): void {
  if (!snapshot || saveRequest || selecting) return;
  retainDraft(); selecting = true; updateControls();
  content.setAttribute('aria-busy', 'true'); setStatus(`正在读取 ${path}…`);
  postToHost({ type: 'selectConflictFile', sessionId: snapshot.sessionId, path });
}
function choose(choice: MergeChoice): void {
  const block = activeBlock();
  if (block && draft) { draft.choose(block.id, choice); updateDraft(); }
}
function filteredBlocks(): ChangeBlock[] {
  const q = search.value.trim().toLowerCase();
  return draft?.model.blocks.filter((b, index) => (viewFilter.value !== 'conflict' || b.kind === 'conflict')
    && (!q || `${index + 1} ${b.baseLine} ${b.left} ${b.right}`.toLowerCase().includes(q))) ?? [];
}
function navigate(step: number): void {
  if (!draft || draft.manual || locked) return;
  const available = filteredBlocks().filter(b => b.kind === 'conflict' && draft?.decision(b.id) === 'pending');
  if (!available.length) return;
  const active = available.findIndex(b => b === activeBlock());
  const next = available[active < 0 ? (step > 0 ? 0 : available.length - 1) : (active + step + available.length) % available.length];
  currentBlock = draft.model.blocks.indexOf(next); revealBlock(); renderBlocks(); updateControls();
}
function revealBlock(): void {
  const block = activeBlock(); if (!block || !draft) return;
  const positions = [block.leftLine, draft.manual ? 1 : draft.resultLine(block.id), block.rightLine];
  editors.forEach((editor, index) => editor.revealLineInCenter(Math.min(positions[index], models[index].getLineCount())));
}
function renderBlocks(): void {
  blockList.replaceChildren();
  if (!draft) return;
  const visible = filteredBlocks();
  for (const block of visible) {
    const index = draft.model.blocks.indexOf(block);
    const decision = draft.decision(block.id);
    const labels = { conflict: '冲突', identical: '相同修改', left: '左侧修改', right: '右侧修改' };
    const button = element('button', `block-item ${decision === 'pending' ? 'pending' : 'resolved'}`,
      `${index + 1}. ${labels[block.kind]} · L${block.baseLine} · ${decision === 'pending' ? '待处理' : decision}`);
    button.type = 'button'; button.disabled = !!saveRequest || selecting;
    button.setAttribute('aria-current', String(index === currentBlock));
    button.addEventListener('click', () => { currentBlock = index; revealBlock(); renderBlocks(); updateControls(); });
    blockList.append(button);
  }
  if (!visible.length) blockList.append(element('p', 'sidebar-note', '没有匹配的变更块。'));
}
function updateControls(): void {
  const busy = !!saveRequest || selecting;
  for (const button of actionButtons) button.disabled = !draft || locked || busy;
  undoButton.disabled ||= !draft?.canUndo; redoButton.disabled ||= !draft?.canRedo;
  manualButton.disabled ||= !draft?.needsReview;
  saveButton.disabled ||= !!draft?.pending.length || !!draft?.needsReview || snapshot?.eol === 'mixed';
  const block = activeBlock();
  for (const [index, button] of decisionButtons.entries()) button.disabled ||= !block || !!draft?.manual || (index === 3 && block.base === null);
  if (draft?.manual) for (const button of actionButtons) {
    if (button.textContent?.includes('无冲突') || button.textContent?.startsWith('整份采用') || button.textContent?.startsWith('剩余采用') || button.textContent === '恢复待处理') button.disabled = true;
  }
  reloadButton.disabled = !snapshot || busy;
  for (const button of actionButtons) {
    if (button.textContent === '复制结果') button.disabled = !draft || busy;
    if (button.textContent === '在 SCM 处理中止') button.disabled = !snapshot || busy;
    if (button.textContent?.startsWith('剩余采用')) button.disabled ||= !draft?.pending.length;
  }
  const pending = filteredBlocks().filter(b => b.kind === 'conflict' && draft?.decision(b.id) === 'pending');
  prevButton.disabled ||= !pending.length || !!draft?.manual; nextButton.disabled ||= !pending.length || !!draft?.manual;
  counter.textContent = locked ? lockReason : draft ? `${draft.pending.length} 个待处理 / ${draft.model.blocks.length} 个变更${draft.needsReview ? ' · 手动结果需复核' : ''}` : '等待快照';
  basePane.label.textContent = locked ? '只读保留' : busy ? '处理中 · 只读' : '可编辑草稿';
  editors[1]?.updateOptions({ readOnly: locked || busy, domReadOnly: locked || busy });
  queueList.querySelectorAll('button').forEach(button => { button.disabled = busy; });
}
function updateDecorations(): void {
  if (!draft || editors.length !== 3) return;
  const decorations: monaco.editor.IModelDeltaDecoration[][] = [[], [], []];
  const zones: Array<{ line: number; height: number }>[] = [[], [], []];
  if (!draft.manual) for (const block of draft.model.blocks) {
    const choice = draft.decision(block.id);
    const result = choice === 'both' ? block.left + (block.left && block.right && !block.left.endsWith('\n') ? '\n' : '') + block.right
      : choice === 'left' || choice === 'right' ? block[choice] : block.base ?? '';
    const texts = [block.left, result, block.right];
    const starts = [block.leftLine, draft.resultLine(block.id), block.rightLine];
    const heights = texts.map(text => (text.match(/[^\n]*\n|[^\n]+$/g) ?? []).length);
    const max = Math.max(...heights, 1);
    starts.forEach((start, index) => {
      const line = Math.min(start, models[index].getLineCount());
      decorations[index].push({ range: new monaco.Range(line, 1, Math.min(line + Math.max(heights[index], 1) - 1, models[index].getLineCount()), 1),
        options: { isWholeLine: true, className: choice === 'pending' && block.kind === 'conflict' ? 'merge-conflict-line' : `merge-source-${index}`,
          glyphMarginClassName: choice === 'pending' ? 'merge-pending-glyph' : undefined } });
      if (max > heights[index]) zones[index].push({ line: Math.min(Math.max(0, start + heights[index] - 1), models[index].getLineCount()), height: max - heights[index] });
    });
  }
  editors.forEach((editor, index) => {
    decorationIds[index] = editor.deltaDecorations(decorationIds[index], decorations[index]);
    editor.changeViewZones(accessor => {
      zoneIds[index].forEach(id => accessor.removeZone(id));
      zoneIds[index] = zones[index].map(zone => accessor.addZone({ afterLineNumber: zone.line, heightInLines: zone.height, domNode: element('div', 'merge-padding') }));
    });
  });
}
function updateDraft(syncText = true, persist = true): void {
  if (!draft) { updateControls(); return; }
  if (syncText && models[1] && models[1].getValue() !== draft.content) {
    updating = true;
    try { models[1].setValue(draft.content); } finally { updating = false; }
  }
  updateDecorations(); renderBlocks(); updateControls();
  finalNewlineValue.textContent = draft.content.endsWith('\n') ? '有（结果）' : '无（结果）';
  if (persist) retainDraft();
  if (draft.manual) setStatus(draft.needsReview ? '整份手动模式：请复核后确认结果，块按钮暂时禁用。可撤销恢复块决策。' : '手动结果已确认；继续编辑会重新要求复核。');
}
document.addEventListener('keydown', event => {
  if (event.isComposing || !draft || selecting || locked || saveRequest || confirmationDialog.open) return;
  const modifier = event.ctrlKey || event.metaKey;
  if (modifier && !event.altKey && !(event.target instanceof HTMLInputElement) && (event.code === 'KeyZ' || event.code === 'KeyY')) {
    event.preventDefault(); event.stopPropagation();
    if (event.code === 'KeyY' || event.shiftKey) draft.redo(); else draft.undo(); updateDraft(); return;
  }
  if (event.target instanceof HTMLInputElement || event.target instanceof HTMLSelectElement) return;
  if (event.altKey && (event.code === 'ArrowUp' || event.code === 'ArrowDown')) {
    event.preventDefault(); navigate(event.code === 'ArrowUp' ? -1 : 1);
  } else if (event.altKey && modifier && (event.code === 'KeyY' || event.code === 'KeyZ')) {
    event.preventDefault(); if (!draft.manual) choose(event.code === 'KeyY' ? 'left' : 'right');
  }
}, true);

function setStatus(message: string): void {
  statusBar.textContent = message;
}

function renderQueue(snapshot: MergeSnapshot): void {
  queueList.replaceChildren();
  const activeIndex = snapshot.files.findIndex(file => file.path === snapshot.activeFile);
  queueSummary.textContent = activeIndex >= 0
    ? `共 ${snapshot.files.length} 个文件 · 当前第 ${activeIndex + 1} 个`
    : `共 ${snapshot.files.length} 个文件`;

  if (snapshot.files.length === 0) {
    const empty = element('li', 'queue-empty', '当前快照没有冲突文件。');
    queueList.append(empty);
    return;
  }

  for (const file of snapshot.files) {
    const item = element('li');
    const button = element('button', 'conflict-item');
    button.type = 'button';
    button.title = file.path;
    button.setAttribute('aria-current', String(file.path === snapshot.activeFile));
    button.setAttribute(
      'aria-label',
      `${file.path}，${file.supported ? '支持只读预览' : `不支持：${file.reason ?? '未提供原因'}`}`,
    );

    const status = element(
      'span',
      `support-status ${file.supported ? 'supported' : 'unsupported'}`,
      file.supported ? '可预览' : '不支持',
    );
    const details = element('span', 'conflict-details');
    const name = element('strong', 'conflict-name', fileName(file.path));
    const path = element('span', 'conflict-path', file.path);
    details.append(name, path);
    if (!file.supported) {
      details.append(element('span', 'unsupported-reason', file.reason ?? '宿主未提供原因。'));
    }
    button.append(status, details);
    button.addEventListener('click', () => {
      content.setAttribute('aria-busy', 'true');
      errorBanner.hidden = true;
      requestFile(file.path);
    });
    item.append(button);
    queueList.append(item);
  }
}

function renderSnapshot(incoming: MergeSnapshot): void {
  cancelConfirmation?.();
  snapshot = incoming;
  draft = snapshot.mergeModel ? new MergeDraft(snapshot.mergeModel, snapshot.autoApply ?? true) : undefined;
  currentBlock = Math.max(0, draft?.model.blocks.findIndex(block => draft?.decision(block.id) === 'pending') ?? 0);
  locked = false; selecting = false; saveRequest = undefined;
  stageNotice.classList.remove('write-warning');
  search.value = '';
  disposeEditors();
  content.setAttribute('aria-busy', 'false');
  errorBanner.hidden = true;
  repositoryName.textContent = snapshot.repositoryName;
  operationBadge.textContent = snapshot.operation.label;
  operationBadge.title = `操作类型：${snapshot.operation.kind}`;
  activeFile.textContent = snapshot.activeFile;
  activeFile.title = snapshot.activeFile;
  headValue.textContent = snapshot.head ?? '未提供';
  eolValue.textContent = ({ LF: 'LF', CRLF: 'CRLF', mixed: '混合', none: '无' })[snapshot.eol];
  bomValue.textContent = snapshot.bom ? '有' : '无';
  finalNewlineValue.textContent = snapshot.finalNewline ? '有' : '无';
  basePane.title.textContent = snapshot.base ? '合并结果 · 草稿' : '合并结果 · 无 Base';
  leftPane.title.textContent = snapshot.operation.kind === 'rebase' ? '左侧 · 上游' : '左侧 · 当前版本';
  rightPane.title.textContent = snapshot.operation.kind === 'rebase' ? '右侧 · 重放提交' : '右侧 · 待合入版本';
  stageNotice.textContent = snapshot.mergeModel?.fallback
    ? '变更复杂度超预算，回退整文件显式决策。不会自动猜测合并结果。'
    : '块决策只改变草稿。直接编辑中间结果后，需复核并确认整份文件；可撤销回到块决策模式。';
  renderQueue(snapshot);

  const fileEntry = snapshot.files.find(file => file.path === incoming.activeFile);
  if (!snapshot.supported || !snapshot.left || !snapshot.right) {
    editorArea.hidden = true;
    statePanel.hidden = false;
    stateTitle.textContent = '无法显示文本快照';
    stateText.textContent = snapshot.reason
      ?? fileEntry?.reason
      ?? ((!snapshot.left || !snapshot.right)
        ? '快照缺少左侧或右侧文本版本。'
        : '当前文件不支持只读文本预览。');
    setStatus(`当前文件不可预览：${stateText.textContent}`);
    updateControls(); blockList.replaceChildren();
    return;
  }

  statePanel.hidden = true;
  editorArea.hidden = false;
  renderEditors(snapshot);
  updateDraft(true, false);
  setStatus(`已加载合并草稿：${snapshot.activeFile}；未写入磁盘。`);
}

window.addEventListener('message', (event: MessageEvent<unknown>) => {
  const message = event.data as HostToWebviewMessage | null;
  if (!message || typeof message !== 'object') {
    return;
  }
  if (message.type === 'mergeSnapshot') {
    renderSnapshot(message.payload);
  } else if (message.type === 'mergeDraftRestored' && message.sessionId === snapshot?.sessionId && snapshot.mergeModel) {
    if (isDraftCheckpoint(message.checkpoint, snapshot.mergeModel)) {
      draft = new MergeDraft(snapshot.mergeModel, snapshot.autoApply ?? true, message.checkpoint); updateDraft();
      setStatus('已恢复本次扩展会话的草稿及撤销历史。');
    }
  } else if (message.type === 'mergeDraftStale' && message.sessionId === snapshot?.sessionId) {
    cancelConfirmation?.();
    // 旧草稿不套用新快照的块位置；新来源不可预览时也保留结果供复制。
    draft = new MergeDraft({ blocks: [], segments: [{ text: message.result }], fallback: false });
    locked = true; lockReason = message.warning ? '写入状态需检查 · 只读保留' : '草稿已过期 · 只读保留';
    if (!editors.length) renderEditors(snapshot);
    statePanel.hidden = true; editorArea.hidden = false;
    updateDraft(true, false);
    stageNotice.textContent = message.warning ?? '磁盘或索引已变化。中间保留旧草稿，只能复制；重新加载会放弃旧草稿。';
    stageNotice.classList.toggle('write-warning', !!message.warning);
    setStatus(stageNotice.textContent);
  } else if (message.type === 'mergeSaved' && message.sessionId === snapshot?.sessionId && message.requestId === saveRequest) {
    saveRequest = undefined; locked = true; lockReason = message.status === 'applied' ? '已暂存 · 只读审查' : '写入状态需检查 · 只读保留';
    updateControls(); setStatus(message.message);
    stageNotice.textContent = message.message;
    stageNotice.classList.toggle('write-warning', message.status === 'written-not-staged');
    queueSummary.textContent = message.status === 'applied' ? '当前文件已暂存。请从队列选择下一个冲突文件。' : '写入后状态需检查；当前结果保留为只读。';
  } else if (message.type === 'mergeSaveCancelled' && message.sessionId === snapshot?.sessionId && message.requestId === saveRequest) {
    saveRequest = undefined; updateControls(); setStatus('已取消保存，草稿保留。');
  } else if (message.type === 'operationError') {
    if (message.requestId && message.requestId !== saveRequest) return;
    saveRequest = undefined; selecting = false; updateControls();
    content.setAttribute('aria-busy', 'false');
    errorBanner.textContent = `操作失败：${message.message}`;
    errorBanner.hidden = false;
    setStatus(`操作失败：${message.message}`);
  }
});

window.addEventListener('beforeunload', () => { cancelConfirmation?.(); retainDraft(); disposeEditors(); });
updateControls();
postToHost({ type: 'ready', kind: 'merge' });
