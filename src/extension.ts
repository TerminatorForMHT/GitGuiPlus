import * as vscode from 'vscode';
import * as path from 'node:path';
import { GitRuntime } from './runtime';
import { relativeResource, repositoryUri } from './workspace';
import { gitCoordinator } from './git/coordinator';
import { guiActions } from './guiContracts';
import { GuiPanel } from './panels/guiPanel';
import { GitOperations } from './git/operations';
import type { Branch, ConflictFile, Repository } from './contracts';
import { GitRepositoryService } from './git/repository';
import { ComparePanel } from './panels/comparePanel';
import { MergePanel } from './panels/mergePanel';
import { SnapshotDocuments } from './panels/snapshotDocuments';
import {
  RepositoryTree,
  ActionsTree,
  type BranchNode,
  type ConflictNode,
} from './scm/repositoryTree';

interface ConflictPick extends vscode.QuickPickItem {
  repository: Repository;
  conflict: ConflictFile;
}

interface BranchPick extends vscode.QuickPickItem {
  repository: Repository;
  branch: Branch;
}

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  const runtime = new GitRuntime();
  await runtime.refresh();
  const git = new GitRepositoryService(runtime.cli);
  GuiPanel.configure(git,()=>runtime.refresh());
  const documents = SnapshotDocuments.register(context);
  const tree = new RepositoryTree(git);
  const status = vscode.window.createStatusBarItem('gitGuiPlus.entry', vscode.StatusBarAlignment.Left, 50);
  status.name = 'Git GUI Plus 图形入口';
  status.text = '$(git-merge) Git GUI Plus';
  status.tooltip = '打开 Git GUI Plus：工作台、提交、分支、合并与比较';
  status.command = 'gitGuiPlus.open';
  status.show();
  context.subscriptions.push(
    tree,
    status,
    vscode.window.registerTreeDataProvider('gitGuiPlus.workbench', new ActionsTree()),
    vscode.commands.registerCommand('gitGuiPlus.open', () => { GuiPanel.show(context,documents); }),
    vscode.commands.registerCommand('gitGuiPlus.copyDiagnostics', async () => { await vscode.env.clipboard.writeText(await runtime.diagnostics()); }),
    vscode.commands.registerCommand('gitGuiPlus.refresh', async () => {
      if (!GuiPanel.busy && !gitCoordinator.busy) await runtime.refresh();
      await tree.refresh();
      GuiPanel.refreshAll();
    }),
    vscode.commands.registerCommand('gitGuiPlus.openMerge', async (node?: ConflictNode) => {
      if (!ensureTrusted()) {
        return;
      }
      try {
        const selection = node?.kind === 'conflict' ? node : await pickConflict(tree);
        if (!selection) {
          return;
        }
        await MergePanel.createOrShow(
          context,
          git,
          selection.repository,
          selection.conflict.path,
        );
      } catch (error) {
        await showError(error);
      }
    }),
    vscode.commands.registerCommand('gitGuiPlus.compareWithCurrent', async (node?: BranchNode) => {
      if (!ensureTrusted()) {
        return;
      }
      try {
        const selection = node?.kind === 'branch' ? node : await pickBranch(tree);
        if (!selection) {
          return;
        }
        await ComparePanel.createOrShow(
          context,
          git,
          documents,
          selection.repository,
          selection.branch,
        );
      } catch (error) {
        await showError(error);
      }
    }),
    vscode.workspace.onDidChangeWorkspaceFolders(() => scheduleRefresh()),
    vscode.workspace.onDidGrantWorkspaceTrust(() => scheduleRefresh()),
  );

  for (const [command, page] of Object.entries({openWorkbench:'commit',openBranches:'branches',openCommit:'commit',openShelf:'shelf',openStash:'stash',openHistory:'history'})) {
    context.subscriptions.push(vscode.commands.registerCommand(`gitGuiPlus.${command}`, () => {
      GuiPanel.show(context,documents,page);
    }));
  }
  for (const action of guiActions.filter(a => a !== 'refresh')) {
    context.subscriptions.push(vscode.commands.registerCommand(`gitGuiPlus.${action}`, async (argument?: vscode.Uri | BranchNode | {resourceUri?: vscode.Uri}) => {
      if (!ensureTrusted()) return;
      try {
        const repositories = await tree.listRepositories();
        let repository: Repository | undefined;
        let paths: string[] | undefined;
        let ref: string | undefined;
        if (argument && 'kind' in argument && argument.kind === 'branch') { repository = argument.repository; ref = argument.branch.ref; }
        else {
          const uri = argument instanceof vscode.Uri ? argument : argument && 'resourceUri' in argument ? argument.resourceUri : vscode.window.activeTextEditor?.document.uri;
          if (uri) {
            repository = [...repositories].sort((a,b) => b.rootPath.length-a.rootPath.length).find(r => relativeResource(r,uri) !== undefined);
            if (repository) paths = [relativeResource(repository,uri)!];
          }
        }
        if (!repository && repositories.length > 1 && !['clone','githubClone','githubAccounts'].includes(action)) {
          const selection = await vscode.window.showQuickPick(repositories.map(r => ({label:r.name,repository:r})),{title:'选择操作仓库'});
          if (!selection) return; repository = selection.repository;
        }
        repository ??= repositories[0];
        const panel = GuiPanel.show(context,documents);
        await panel.action(action,repository?.id,paths,ref);
      } catch (error) { await showError(error); }
    }));
  }

  let refreshTimer: NodeJS.Timeout | undefined;
  let disposed = false;
  const metadataWatchers = new Map<string,vscode.Disposable>();
  const builtinListeners = new Map<string,vscode.Disposable>();
  const ops = new GitOperations(runtime.cli);
  const metadataPattern = '{index,HEAD,packed-refs,config,refs/**,MERGE_HEAD,CHERRY_PICK_HEAD,REBASE_HEAD,rebase-merge/**,rebase-apply/**}';
  const watcher = vscode.workspace.createFileSystemWatcher(`**/.git/${metadataPattern}`);
  const syncWatchers = async () => {
    if (disposed || !vscode.workspace.isTrusted) return;
    const directories = new Map<string,vscode.Uri>();
    for (const repo of await tree.listRepositories()) {
      try {
        for (const directory of [await ops.gitPath(repo.rootPath,''),path.resolve(repo.rootPath,(await ops.git.runText(['rev-parse','--git-common-dir'],repo.rootPath)).trimEnd())]) {
          directories.set(directory,repositoryUri(repo).with({path:vscode.Uri.file(directory).path}));
        }
      } catch { /* 仓库已移出时由下一次发现重新核验。 */ }
    }
    if (disposed) return;
    for (const [directory,subscription] of metadataWatchers) if (!directories.has(directory)) {subscription.dispose();metadataWatchers.delete(directory);}
    for (const [directory,uri] of directories) {
      if (metadataWatchers.has(directory)) continue;
      const w = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(uri,metadataPattern));
      const listeners = [w,w.onDidChange(scheduleRefresh),w.onDidCreate(scheduleRefresh),w.onDidDelete(scheduleRefresh)];
      metadataWatchers.set(directory,{dispose:() => listeners.forEach(l => l.dispose())});
    }
  };
  const scheduleRefresh = () => {
    if (refreshTimer) {
      clearTimeout(refreshTimer);
    }
    if (disposed) return;
    refreshTimer = setTimeout(() => {
      void tree.refresh().then(syncWatchers).catch(() => {});
      GuiPanel.refreshAll();
    }, 250);
  };
  watcher.onDidChange(scheduleRefresh, undefined, context.subscriptions);
  watcher.onDidCreate(scheduleRefresh, undefined, context.subscriptions);
  watcher.onDidDelete(scheduleRefresh, undefined, context.subscriptions);
  context.subscriptions.push(watcher, { dispose: () => {
    disposed = true; clearTimeout(refreshTimer);
    for (const w of metadataWatchers.values()) w.dispose(); metadataWatchers.clear();
    for (const listener of builtinListeners.values()) listener.dispose(); builtinListeners.clear();
  } });

  if (vscode.workspace.onDidSaveTextDocument) context.subscriptions.push(vscode.workspace.onDidSaveTextDocument(scheduleRefresh));
  if (vscode.workspace.onDidCreateFiles) context.subscriptions.push(vscode.workspace.onDidCreateFiles(scheduleRefresh));
  if (vscode.workspace.onDidDeleteFiles) context.subscriptions.push(vscode.workspace.onDidDeleteFiles(scheduleRefresh));
  if (vscode.workspace.onDidRenameFiles) context.subscriptions.push(vscode.workspace.onDidRenameFiles(scheduleRefresh));
  if (vscode.workspace.onDidChangeConfiguration) context.subscriptions.push(vscode.workspace.onDidChangeConfiguration(event => {
    if (!event.affectsConfiguration('git.path')) return;
    const update = () => {
      if (disposed) return;
      if (GuiPanel.busy || gitCoordinator.busy) { setTimeout(update,250); return; }
      void runtime.refresh().then(scheduleRefresh);
    }; update();
  }));
  await tree.refresh(); await syncWatchers();
  // 复用同宿主的 Git API 路径及仓库变化信号。
  if (runtime.builtin) {
      try {
        const api = runtime.builtin;
        const attach = (repository: any) => {
          const key = repository.rootUri.toString();
          if (!builtinListeners.has(key)) builtinListeners.set(key,repository.state.onDidChange(scheduleRefresh));
        };
        api.repositories.forEach(attach);
        context.subscriptions.push(api.onDidOpenRepository((r:any) => {attach(r);scheduleRefresh();}),api.onDidCloseRepository((r:any) => {const key=r.rootUri.toString();builtinListeners.get(key)?.dispose();builtinListeners.delete(key);scheduleRefresh();}));
      } catch { /* 内置 Git 不可用时继续使用文件事件。 */ }
  }
}

async function pickConflict(tree: RepositoryTree): Promise<ConflictNode | undefined> {
  const entries = await tree.listConflicts();
  if (!entries.length) {
    await vscode.window.showInformationMessage('当前工作区没有 Git 冲突文件。');
    return undefined;
  }
  if (entries.length === 1) {
    return { kind: 'conflict', ...entries[0] };
  }
  const picked = await vscode.window.showQuickPick<ConflictPick>(
    entries.map(entry => ({
      label: entry.conflict.path,
      description: entry.repository.name,
      detail: entry.conflict.reason,
      repository: entry.repository,
      conflict: entry.conflict,
    })),
    { placeHolder: '选择要查看的冲突文件' },
  );
  return picked ? { kind: 'conflict', repository: picked.repository, conflict: picked.conflict } : undefined;
}

async function pickBranch(tree: RepositoryTree): Promise<BranchNode | undefined> {
  const entries = await tree.listBranches();
  if (!entries.length) {
    await vscode.window.showInformationMessage('当前工作区没有可比较的 Git 分支。');
    return undefined;
  }
  const picked = await vscode.window.showQuickPick<BranchPick>(
    entries.map(entry => ({
      label: entry.branch.name,
      description: `${entry.repository.name} · ${entry.branch.objectId.slice(0, 8)}`,
      detail: entry.branch.current ? '当前分支' : entry.branch.ref,
      repository: entry.repository,
      branch: entry.branch,
    })),
    { placeHolder: '选择与当前提交比较的目标分支' },
  );
  return picked ? { kind: 'branch', repository: picked.repository, branch: picked.branch } : undefined;
}

function ensureTrusted(): boolean {
  if (vscode.workspace.isTrusted) {
    return true;
  }
  void vscode.window.showWarningMessage('Git GUI Plus 需要受信任的工作区。');
  return false;
}

async function showError(error: unknown): Promise<void> {
  await vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
}
