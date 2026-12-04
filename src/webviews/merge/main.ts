import * as monaco from 'monaco-editor/esm/vs/editor/editor.api';
import 'monaco-editor/min/vs/editor/editor.main.css';
import './merge.css';
import type { HostToWebviewMessage, MergeSnapshot } from '../../contracts';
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
const phaseBadge = element('span', 'phase-badge', '阶段1 · 只读快照');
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
  '选择文件只会请求对应的只读快照，不会修改工作区或 Git 索引。',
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
  '合并决策与保存将在阶段2启用。本轮左侧、中央 Base 与右侧均为只读；无 Base 时中央显示空内容。',
);

const statePanel = element('section', 'state-panel');
const stateTitle = element('h2', '', '等待只读快照');
const stateText = element('p', '', '页面加载后将从宿主接收 MergeSnapshot。');
statePanel.append(stateTitle, stateText);

const editorArea = element('section', 'editor-area');
editorArea.setAttribute('aria-label', '三栏只读文本快照');
editorArea.hidden = true;
const editorScroll = element('div', 'editor-scroll');
const editorGrid = element('div', 'editor-grid');

interface EditorPane {
  host: HTMLElement;
  title: HTMLElement;
}

function createEditorPane(titleText: string, className: string): EditorPane {
  const pane = element('section', `editor-pane ${className}`);
  const heading = element('div', 'editor-heading');
  const title = element('h2', '', titleText);
  const readonly = element('span', 'readonly-label', '只读');
  heading.append(title, readonly);
  const host = element('div', 'editor-host');
  pane.append(heading, host);
  editorGrid.append(pane);
  return { host, title };
}

const leftPane = createEditorPane('左侧 · 当前版本', 'left-pane');
const basePane = createEditorPane('中央 Base', 'base-pane');
const rightPane = createEditorPane('右侧 · 待合入版本', 'right-pane');
const editorPanes = [leftPane, basePane, rightPane];
editorScroll.append(editorGrid);
editorArea.append(editorScroll);
content.append(snapshotHeader, errorBanner, stageNotice, statePanel, editorArea);
workspace.append(sidebar, content);

const statusBar = element('footer', 'status-bar', '正在等待宿主提供只读快照…');
statusBar.setAttribute('role', 'status');
statusBar.setAttribute('aria-live', 'polite');
statusBar.setAttribute('aria-atomic', 'true');
app.append(topbar, workspace, statusBar);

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
    readOnly: true,
    domReadOnly: true,
    readOnlyMessage: { value: '阶段1为只读快照，合并决策与保存将在阶段2启用。' },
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
  models.push(model);
  editors.push(editor);
}

function renderEditors(snapshot: MergeSnapshot): void {
  if (!snapshot.left || !snapshot.right) {
    return;
  }
  monaco.editor.setTheme(monacoTheme());
  const language = inferLanguage(snapshot.activeFile);
  const contents = [
    snapshot.left.content,
    snapshot.base?.content ?? '',
    snapshot.right.content,
  ];
  const labels = ['左侧只读快照', '中央 Base 只读快照', '右侧只读快照'];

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
      setStatus(`正在请求文件快照：${file.path}`);
      postToHost({
        type: 'selectConflictFile',
        sessionId: snapshot.sessionId,
        path: file.path,
      });
    });
    item.append(button);
    queueList.append(item);
  }
}

function renderSnapshot(snapshot: MergeSnapshot): void {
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
  basePane.title.textContent = snapshot.base ? '中央 Base' : '中央 Base · 无 Base（空）';
  renderQueue(snapshot);

  const fileEntry = snapshot.files.find(file => file.path === snapshot.activeFile);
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
    return;
  }

  statePanel.hidden = true;
  editorArea.hidden = false;
  renderEditors(snapshot);
  setStatus(`已加载只读快照：${snapshot.activeFile}`);
}

window.addEventListener('message', (event: MessageEvent<unknown>) => {
  const message = event.data as HostToWebviewMessage | null;
  if (!message || typeof message !== 'object') {
    return;
  }
  if (message.type === 'mergeSnapshot') {
    renderSnapshot(message.payload);
  } else if (message.type === 'operationError') {
    content.setAttribute('aria-busy', 'false');
    errorBanner.textContent = `操作失败：${message.message}`;
    errorBanner.hidden = false;
    setStatus(`操作失败：${message.message}`);
  }
});

window.addEventListener('beforeunload', disposeEditors);
postToHost({ type: 'ready', kind: 'merge' });
