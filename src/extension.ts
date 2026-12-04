import * as vscode from 'vscode';
import type { Branch, ConflictFile, Repository } from './contracts';
import { GitRepositoryService } from './git/repository';
import { ComparePanel } from './panels/comparePanel';
import { MergePanel } from './panels/mergePanel';
import { SnapshotDocuments } from './panels/snapshotDocuments';
import {
  RepositoryTree,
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
  const git = new GitRepositoryService();
  const documents = SnapshotDocuments.register(context);
  const tree = new RepositoryTree(git);
  context.subscriptions.push(
    tree,
    vscode.window.registerTreeDataProvider('gitGuiPlus.repositories', tree),
    vscode.commands.registerCommand('gitGuiPlus.refresh', async () => {
      await tree.refresh();
    }),
    vscode.commands.registerCommand('gitGuiPlus.openMerge', async (node?: ConflictNode) => {
      if (!ensureTrusted()) {
        return;
      }
      try {
        const selection = node ?? await pickConflict(tree);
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
        const selection = node ?? await pickBranch(tree);
        if (!selection) {
          return;
        }
        ComparePanel.createOrShow(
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
    vscode.workspace.onDidChangeWorkspaceFolders(() => {
      void tree.refresh();
    }),
  );

  let refreshTimer: NodeJS.Timeout | undefined;
  const watcher = vscode.workspace.createFileSystemWatcher(
    '**/.git/{index,MERGE_HEAD,CHERRY_PICK_HEAD}',
  );
  const scheduleRefresh = () => {
    if (refreshTimer) {
      clearTimeout(refreshTimer);
    }
    refreshTimer = setTimeout(() => {
      void tree.refresh();
    }, 250);
  };
  watcher.onDidChange(scheduleRefresh, undefined, context.subscriptions);
  watcher.onDidCreate(scheduleRefresh, undefined, context.subscriptions);
  watcher.onDidDelete(scheduleRefresh, undefined, context.subscriptions);
  context.subscriptions.push(watcher, { dispose: () => clearTimeout(refreshTimer) });

  await tree.refresh();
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
