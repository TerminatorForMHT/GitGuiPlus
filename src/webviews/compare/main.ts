import './compare.css';
import type {
  CommitSummary,
  CompareFile,
  CompareSnapshot,
  DiffResult,
  HostToWebviewMessage,
  WebviewToHostMessage,
} from '../../contracts';
import { element } from '../shared/dom';
import { mountReadonlyDiff } from '../shared/diff';
import { directoryName, fileName } from '../shared/paths';

type CompareTab = 'commits' | 'files';

const statusLabels: Record<CompareFile['status'], string> = {
  A: '新增',
  D: '删除',
  M: '修改',
  R: '重命名',
  T: '类型变更',
  U: '未合并',
};

export function mountCompare(app:HTMLElement,postToHost:(message:WebviewToHostMessage)=>void) {
app.classList.add('compare-app');
let disposeFullDiff: (()=>void) | undefined;
let fullRequest: string | undefined;

const topbar = element('header', 'topbar');
topbar.append(
  element('strong', 'brand', 'Git GUI Plus'),
  element('span', 'phase-badge', '阶段1 · 只读快照'),
);

const compareHeader = element('header', 'compare-header');
const titleRow = element('div', 'title-row');
const repositoryName = element('h1', 'repository-name', '分支对比');
const divergence = element('div', 'divergence');
const aheadBadge = element('span', 'count-badge', '领先 —');
const behindBadge = element('span', 'count-badge', '落后 —');
divergence.append(aheadBadge, behindBadge);
titleRow.append(repositoryName, divergence);
const direction = element('p', 'compare-direction', '等待宿主提供比较端点…');
const readOnlyNote = element(
  'p',
  'readonly-note',
  '只读阶段：不提供导出、应用或交换按钮。文件预览不会修改分支、工作区或 Git 索引。',
);
compareHeader.append(titleRow, direction, readOnlyNote);

const errorBanner = element('div', 'error-banner');
errorBanner.setAttribute('role', 'alert');
errorBanner.hidden = true;

const tabList = element('div', 'view-tabs');
tabList.setAttribute('role', 'tablist');
tabList.setAttribute('aria-label', '比较内容');

function createTab(id: string, label: string, panelId: string): HTMLButtonElement {
  const tab = element('button', 'view-tab', label);
  tab.type = 'button';
  tab.id = id;
  tab.setAttribute('role', 'tab');
  tab.setAttribute('aria-controls', panelId);
  return tab;
}

const commitsTab = createTab('commits-tab', '提交', 'commits-panel');
const filesTab = createTab('files-tab', '变更文件', 'files-panel');
tabList.append(commitsTab, filesTab);

const commitsPanel = element('section', 'commits-panel');
commitsPanel.id = 'commits-panel';
commitsPanel.setAttribute('role', 'tabpanel');
commitsPanel.setAttribute('aria-labelledby', commitsTab.id);
const commitColumns = element('div', 'commit-columns');

interface CommitColumn {
  count: HTMLElement;
  description: HTMLElement;
  list: HTMLUListElement;
}

function createCommitColumn(title: string): CommitColumn {
  const section = element('section', 'commit-column');
  const headingRow = element('div', 'commit-heading-row');
  const heading = element('h2', '', title);
  const count = element('span', 'section-count', '—');
  headingRow.append(heading, count);
  const description = element('p', 'commit-description', '等待比较快照…');
  const list = element('ul', 'commit-list');
  section.append(headingRow, description, list);
  commitColumns.append(section);
  return { count, description, list };
}

const currentCommits = createCommitColumn('当前独有');
const targetCommits = createCommitColumn('目标独有');
commitsPanel.append(commitColumns);

const filesPanel = element('section', 'files-panel');
filesPanel.id = 'files-panel';
filesPanel.setAttribute('role', 'tabpanel');
filesPanel.setAttribute('aria-labelledby', filesTab.id);
const previewNote = element(
  'p',
  'preview-note',
  '单击文件仅打开预览，不代表勾选或批处理选择；目录展开状态与预览选择互不影响。',
);
const compareWorkspace = element('div', 'compare-workspace');
const fileTreePanel = element('aside', 'file-tree-panel');
fileTreePanel.setAttribute('aria-label', '变更文件树');
const fileTreeHeading = element('div', 'file-tree-heading');
const fileSummary = element('span', 'section-count', '—');
fileTreeHeading.append(element('h2', '', '变更文件'), fileSummary);
const fileTree = element('div', 'file-tree');
fileTreePanel.append(fileTreeHeading, fileTree);

const diffPanel = element('section', 'diff-panel');
diffPanel.setAttribute('aria-label', '只读文件差异预览');
const diffHeader = element('div', 'diff-header');
const diffHeadingGroup = element('div', 'diff-heading-group');
const diffPath = element('h2', 'diff-path', '未选择文件');
const diffStatus = element('span', 'change-status');
diffStatus.hidden = true;
diffHeadingGroup.append(diffPath, diffStatus);
const fullDiffButton = element('button', 'command-button', '完整 Diff');
fullDiffButton.type = 'button';
fullDiffButton.disabled = true;
diffHeader.append(diffHeadingGroup, fullDiffButton);
const diffBody = element('div', 'diff-body');
diffBody.tabIndex = 0;
diffBody.setAttribute('role', 'region');
diffBody.setAttribute('aria-label', 'unified diff 只读内容');
diffPanel.append(diffHeader, diffBody);
compareWorkspace.append(fileTreePanel, diffPanel);
filesPanel.append(previewNote, compareWorkspace);

const statusBar = element('footer', 'status-bar', '正在等待宿主提供比较快照…');
statusBar.setAttribute('role', 'status');
statusBar.setAttribute('aria-live', 'polite');
statusBar.setAttribute('aria-atomic', 'true');
app.append(topbar, compareHeader, errorBanner, tabList, commitsPanel, filesPanel, statusBar);

let snapshot: CompareSnapshot | undefined;
let selectedFile: CompareFile | undefined;
let pendingPreviewRequestId: string | undefined;
let previewResult: DiffResult | undefined;
let previewError: string | undefined;
let activeTab: CompareTab = 'commits';
let requestCounter = 0;

function shortHash(hash: string, abbreviatedHash?: string): string {
  return abbreviatedHash || hash.slice(0, 7);
}

function setStatus(message: string, isError = false): void {
  statusBar.textContent = message;
  statusBar.classList.toggle('error', isError);
}

function clearError(): void {
  errorBanner.hidden = true;
  errorBanner.textContent = '';
  statusBar.classList.remove('error');
}

function showOperationError(message: string): void {
  errorBanner.textContent = `操作失败：${message}`;
  errorBanner.hidden = false;
  setStatus(`操作失败：${message}`, true);
}

function createRequestId(): string {
  requestCounter += 1;
  return `compare-${Date.now().toString(36)}-${requestCounter.toString(36)}`;
}

function activateTab(tab: CompareTab, focus = false): void {
  activeTab = tab;
  const commitsActive = tab === 'commits';
  commitsTab.setAttribute('aria-selected', String(commitsActive));
  filesTab.setAttribute('aria-selected', String(!commitsActive));
  commitsTab.tabIndex = commitsActive ? 0 : -1;
  filesTab.tabIndex = commitsActive ? -1 : 0;
  commitsPanel.hidden = !commitsActive;
  filesPanel.hidden = commitsActive;
  if (focus) {
    (commitsActive ? commitsTab : filesTab).focus();
  }
}

commitsTab.addEventListener('click', () => activateTab('commits'));
filesTab.addEventListener('click', () => activateTab('files'));
tabList.addEventListener('keydown', event => {
  if (!(event.target instanceof HTMLButtonElement)) {
    return;
  }
  let nextTab: CompareTab | undefined;
  if (event.key === 'ArrowLeft' || event.key === 'ArrowRight'
    || event.key === 'Home' || event.key === 'End') {
    nextTab = event.key === 'Home'
      ? 'commits'
      : event.key === 'End'
        ? 'files'
        : activeTab === 'commits' ? 'files' : 'commits';
  }
  if (nextTab) {
    event.preventDefault();
    activateTab(nextTab, true);
  }
});

function formatCommitDate(value: string): string {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? value : date.toLocaleString('zh-CN');
}

function createCommitItem(commit: CommitSummary): HTMLLIElement {
  const item = element('li', 'commit-item');
  const subjectRow = element('div', 'commit-subject-row');
  const subject = element('strong', 'commit-subject', commit.subject);
  const hash = element('code', 'commit-hash', shortHash(commit.hash, commit.abbreviatedHash));
  hash.title = commit.hash;
  subjectRow.append(subject, hash);
  const metadata = element('div', 'commit-metadata');
  const author = element('span', 'commit-author', `作者：${commit.author}`);
  const date = element('time', 'commit-date', formatCommitDate(commit.date));
  date.dateTime = commit.date;
  metadata.append(author, date);
  item.append(subjectRow, metadata);
  return item;
}

function renderCommitColumn(
  column: CommitColumn,
  commits: CommitSummary[],
  description: string,
  emptyText: string,
): void {
  column.description.textContent = description;
  column.count.textContent = `${commits.length} 个提交`;
  column.list.replaceChildren();
  if (commits.length === 0) {
    column.list.append(element('li', 'empty-state compact', emptyText));
    return;
  }
  for (const commit of commits) {
    column.list.append(createCommitItem(commit));
  }
}

function renderCommits(): void {
  if (!snapshot) {
    currentCommits.count.textContent = '—';
    targetCommits.count.textContent = '—';
    currentCommits.description.textContent = '等待比较快照…';
    targetCommits.description.textContent = '等待比较快照…';
    currentCommits.list.replaceChildren(element('li', 'empty-state compact', '等待当前独有提交。'));
    targetCommits.list.replaceChildren(element('li', 'empty-state compact', '等待目标独有提交。'));
    return;
  }
  const current = snapshot.commits.filter(commit => commit.side === 'current');
  const target = snapshot.commits.filter(commit => commit.side === 'target');
  renderCommitColumn(
    currentCommits,
    current,
    `仅存在于 ${snapshot.current.label}，不包含在 ${snapshot.target.label} 中。`,
    '当前侧没有独有提交。',
  );
  renderCommitColumn(
    targetCommits,
    target,
    `仅存在于 ${snapshot.target.label}，不包含在 ${snapshot.current.label} 中。`,
    '目标侧没有独有提交。',
  );
}

function fileDisplayPath(file: { path: string; oldPath?: string }): string {
  return file.oldPath !== undefined ? `${file.oldPath} → ${file.path}` : file.path;
}

function updateFileSelection(): void {
  if (!snapshot) {
    return;
  }
  const buttons = fileTree.querySelectorAll<HTMLButtonElement>('button[data-file-index]');
  buttons.forEach(button => {
    const index = Number(button.dataset.fileIndex);
    const current = snapshot?.files[index] === selectedFile;
    button.setAttribute('aria-current', String(current));
  });
}

function renderFileTree(): void {
  fileTree.replaceChildren();
  if (!snapshot) {
    fileSummary.textContent = '—';
    fileTree.append(element('div', 'empty-state compact', '等待变更文件树…'));
    return;
  }
  fileSummary.textContent = `${snapshot.files.length} 个文件`;
  if (snapshot.files.length === 0) {
    fileTree.append(element('div', 'empty-state compact', '当前比较范围没有变更文件。'));
    return;
  }

  const groups = new Map<string, number[]>();
  snapshot.files.forEach((file, index) => {
    const directory = directoryName(file.path);
    const group = groups.get(directory) ?? [];
    group.push(index);
    groups.set(directory, group);
  });

  const sortedGroups = [...groups.entries()].sort(([left], [right]) => left.localeCompare(right));
  for (const [directory, indexes] of sortedGroups) {
    const details = element('details', 'directory-group');
    details.open = true;
    const summary = element('summary', '', directory ? `${directory}/` : '/（根目录）');
    summary.title = directory || '根目录';
    const files = element('div', 'directory-files');
    indexes.sort((left, right) => {
      const leftFile = snapshot?.files[left];
      const rightFile = snapshot?.files[right];
      return (leftFile?.path ?? '').localeCompare(rightFile?.path ?? '');
    });

    for (const index of indexes) {
      const file = snapshot.files[index];
      const button = element('button', 'preview-file');
      button.type = 'button';
      button.dataset.fileIndex = String(index);
      button.title = fileDisplayPath(file);
      button.setAttribute('aria-current', String(file === selectedFile));
      button.setAttribute(
        'aria-label',
        `${statusLabels[file.status]}：${fileDisplayPath(file)}，单击只读预览`,
      );
      const status = element('span', `change-status status-${file.status.toLowerCase()}`, file.status);
      status.title = statusLabels[file.status];
      const text = element('span', 'file-text');
      text.append(
        element('strong', 'file-name', fileName(file.path)),
        element('span', 'file-path', fileDisplayPath(file)),
      );
      button.append(status, text);
      files.append(button);
    }
    details.append(summary, files);
    fileTree.append(details);
  }
}

function createTextDiffLine(
  kind: 'context' | 'addition' | 'deletion',
  oldLine: string,
  newLine: string,
  sign: string,
  text: string,
): HTMLElement {
  const row = element('div', `diff-line ${kind}`);
  const oldNumber = element('span', 'line-number old-line', oldLine);
  const newNumber = element('span', 'line-number new-line', newLine);
  const marker = element('span', 'diff-sign', sign);
  const content = element('span', 'diff-text', text);
  const spokenKind = kind === 'addition' ? '新增' : kind === 'deletion' ? '删除' : '上下文';
  oldNumber.setAttribute('aria-hidden', 'true');
  newNumber.setAttribute('aria-hidden', 'true');
  marker.setAttribute('aria-hidden', 'true');
  row.append(oldNumber, newNumber, marker, element('span', 'visually-hidden', spokenKind), content);
  return row;
}

function renderPatch(patch: string): DocumentFragment {
  const fragment = document.createDocumentFragment();
  const container = element('div', 'diff-lines');
  const lines = patch.split(/\r?\n/);
  if (lines.at(-1) === '') {
    lines.pop();
  }
  let inHunk = false;
  let oldLine = 0;
  let newLine = 0;

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      inHunk = false;
      container.append(element('div', 'diff-line metadata', line));
      continue;
    }
    if (line.startsWith('@@')) {
      inHunk = true;
      const hunk = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(line);
      if (hunk) {
        oldLine = Number(hunk[1]);
        newLine = Number(hunk[2]);
      }
      container.append(element('div', 'diff-line hunk', line));
      continue;
    }
    if (line.startsWith('\\')) {
      container.append(element('div', 'diff-line newline-note', line));
      continue;
    }
    if (inHunk && line.startsWith('+')) {
      container.append(createTextDiffLine(
        'addition',
        '',
        String(newLine),
        '+',
        line.slice(1),
      ));
      newLine += 1;
      continue;
    }
    if (inHunk && line.startsWith('-')) {
      container.append(createTextDiffLine(
        'deletion',
        String(oldLine),
        '',
        '-',
        line.slice(1),
      ));
      oldLine += 1;
      continue;
    }
    if (inHunk && line.startsWith(' ')) {
      container.append(createTextDiffLine(
        'context',
        String(oldLine),
        String(newLine),
        ' ',
        line.slice(1),
      ));
      oldLine += 1;
      newLine += 1;
      continue;
    }
    container.append(element('div', 'diff-line metadata', line));
  }

  fragment.append(container);
  return fragment;
}

function renderDiff(): void {
  disposeFullDiff?.(); disposeFullDiff = undefined;
  diffBody.replaceChildren();
  diffBody.setAttribute('aria-busy', String(pendingPreviewRequestId !== undefined));
  fullDiffButton.disabled = !snapshot || !selectedFile || !!pendingPreviewRequestId || !!fullRequest;
  diffStatus.hidden = !selectedFile;

  if (!selectedFile) {
    diffPath.textContent = '未选择文件';
    diffPath.removeAttribute('title');
    const emptyText = !snapshot
      ? '等待宿主提供比较快照与差异内容。'
      : snapshot.files.length === 0
        ? '当前比较范围没有可预览的变更文件。'
        : '从文件树选择一项进行只读预览；预览不等于勾选。';
    diffBody.append(element('div', 'empty-state', emptyText));
    return;
  }

  const displayPath = fileDisplayPath(selectedFile);
  diffPath.textContent = displayPath;
  diffPath.title = displayPath;
  diffStatus.textContent = `${selectedFile.status} · ${statusLabels[selectedFile.status]}`;
  diffStatus.className = `change-status status-${selectedFile.status.toLowerCase()}`;

  if (pendingPreviewRequestId) {
    diffBody.append(
      element('div', 'empty-state', `正在加载 ${selectedFile.path} 的只读差异…`),
    );
    return;
  }
  if (previewError) {
    const error = element('div', 'empty-state error-state');
    error.append(
      element('strong', '', '差异加载失败'),
      element('p', '', previewError),
    );
    diffBody.append(error);
    return;
  }
  if (!previewResult) {
    diffBody.append(element('div', 'empty-state', '尚未收到此文件的差异内容。'));
    return;
  }
  if (previewResult.binary) {
    diffBody.append(element(
      'div',
      'diff-notice binary-notice',
      '二进制文件：无法按文本 unified diff 预览。可尝试使用“完整 Diff”。',
    ));
  }
  if (previewResult.truncated) {
    diffBody.append(element(
      'div',
      'diff-notice truncated-notice',
      '差异已截断：以下仅显示宿主返回的部分，请使用“完整 Diff”检查完整内容。',
    ));
  }
  if (previewResult.binary) {
    return;
  }
  if (!previewResult.patch) {
    diffBody.append(element('div', 'empty-state', '此文件没有可显示的文本差异。'));
    return;
  }
  diffBody.append(renderPatch(previewResult.patch));
}

function selectPreviewFile(file: CompareFile): void {
  if (!snapshot) {
    return;
  }
  const requestId = createRequestId();
  selectedFile = file;
  fullRequest = undefined;
  previewResult = undefined;
  previewError = undefined;
  pendingPreviewRequestId = requestId;
  clearError();
  updateFileSelection();
  renderDiff();
  setStatus(`正在加载差异：${fileDisplayPath(file)}`);
  postToHost({
    type: 'requestDiff',
    sessionId: snapshot.sessionId,
    snapshotId: snapshot.snapshotId,
    path: file.path,
    oldPath: file.oldPath,
    requestId,
  });
}

fileTree.addEventListener('click', event => {
  if (!(event.target instanceof Element) || !snapshot) {
    return;
  }
  const button = event.target.closest<HTMLButtonElement>('button[data-file-index]');
  if (!button) {
    return;
  }
  const file = snapshot.files[Number(button.dataset.fileIndex)];
  if (file) {
    selectPreviewFile(file);
  }
});

fullDiffButton.addEventListener('click', () => {
  if (!snapshot || !selectedFile || pendingPreviewRequestId || fullRequest) {
    return;
  }
  const file = selectedFile;
  const requestId = createRequestId();
  fullRequest = requestId;
  fullDiffButton.disabled = true;
  diffBody.setAttribute('aria-busy','true');
  clearError();
  postToHost({
    type: 'openFullDiff',
    sessionId: snapshot.sessionId,
    snapshotId: snapshot.snapshotId,
    path: file.path,
    oldPath: file.oldPath,
    requestId,
  });
  setStatus(`正在加载内部完整差异：${fileDisplayPath(file)}`);
});

function renderSnapshot(nextSnapshot: CompareSnapshot): void {
  snapshot = nextSnapshot;
  selectedFile = undefined;
  fullRequest = undefined;
  pendingPreviewRequestId = undefined;
  previewResult = undefined;
  previewError = undefined;
  clearError();

  repositoryName.textContent = nextSnapshot.repositoryName;
  const currentHash = shortHash(nextSnapshot.current.objectId);
  const targetHash = shortHash(nextSnapshot.target.objectId);
  direction.textContent = `${nextSnapshot.current.label} [${currentHash}] → ${nextSnapshot.target.label} [${targetHash}]`;
  direction.title = `当前：${nextSnapshot.current.label} (${nextSnapshot.current.objectId})\n目标：${nextSnapshot.target.label} (${nextSnapshot.target.objectId})`;
  aheadBadge.textContent = `领先 ${nextSnapshot.ahead}`;
  behindBadge.textContent = `落后 ${nextSnapshot.behind}`;
  aheadBadge.setAttribute('aria-label', `当前端点领先 ${nextSnapshot.ahead} 个提交`);
  behindBadge.setAttribute('aria-label', `当前端点落后 ${nextSnapshot.behind} 个提交`);

  renderCommits();
  renderFileTree();
  renderDiff();
  setStatus(`已加载只读比较快照：${nextSnapshot.current.label} → ${nextSnapshot.target.label}`);
}

function receive(data:unknown): void {
  const raw = data as Record<string,unknown> | null;
  if (raw?.type === 'fullDiffResult') {
    if (!fullRequest || raw.requestId !== fullRequest || raw.sessionId !== snapshot?.sessionId
      || raw.snapshotId !== snapshot?.snapshotId || raw.path !== selectedFile?.path || raw.oldPath !== selectedFile?.oldPath
      || typeof raw.before !== 'string' || typeof raw.after !== 'string') return;
    fullRequest = undefined; disposeFullDiff?.(); diffBody.replaceChildren();
    const container = element('div','full-diff-editor'); diffBody.append(container);
    disposeFullDiff = mountReadonlyDiff(container,raw.before,raw.after);
    fullDiffButton.disabled = false;diffBody.setAttribute('aria-busy','false');
    setStatus(`已加载内部完整差异：${fileDisplayPath(selectedFile!)}`);return;
  }
  const message = data as HostToWebviewMessage | null;
  if (!message || typeof message !== 'object') {
    return;
  }
  if (message.type === 'compareSnapshot') {
    renderSnapshot(message.payload);
    return;
  }
  if (message.type === 'diffResult') {
    if (message.requestId !== pendingPreviewRequestId) {
      return;
    }
    pendingPreviewRequestId = undefined;
    previewResult = message.payload;
    previewError = undefined;
    renderDiff();
    setStatus(`已加载只读差异：${fileDisplayPath(message.payload)}${message.payload.binary ? '（二进制）' : ''}${message.payload.truncated ? '（已截断）' : ''}`);
    return;
  }
  if (message.type === 'operationError') {
    if (message.requestId && message.requestId !== pendingPreviewRequestId && message.requestId !== fullRequest) return;
    if (fullRequest && (!message.requestId || message.requestId === fullRequest)) {
      fullRequest = undefined;fullDiffButton.disabled = false;diffBody.setAttribute('aria-busy','false');
    }
    if (pendingPreviewRequestId
      && (!message.requestId || message.requestId === pendingPreviewRequestId)) {
      pendingPreviewRequestId = undefined;
      previewResult = undefined;
      previewError = message.message;
      renderDiff();
    }
    showOperationError(message.message);
  }
}

activateTab('files');
renderCommits();
renderFileTree();
renderDiff();
postToHost({ type: 'ready', kind: 'compare' });
return {receive,dispose:()=>{disposeFullDiff?.();app.replaceChildren();app.classList.remove('compare-app');}};
}
