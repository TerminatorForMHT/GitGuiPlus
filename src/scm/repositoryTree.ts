import * as vscode from 'vscode';
import type { Branch, ConflictFile, Repository } from '../contracts';
import type { GitRepositoryService } from '../git/repository';
import { discoverWorkspace } from '../workspace';

export interface RepositoryNode {
  kind: 'repository';
  repository: Repository;
}

export interface ConflictGroupNode {
  kind: 'conflicts';
  repository: Repository;
}

export interface ConflictNode {
  kind: 'conflict';
  repository: Repository;
  conflict: ConflictFile;
}

export interface BranchGroupNode {
  kind: 'branch-group';
  repository: Repository;
  branchKind: 'local' | 'remote';
}

export interface BranchNode {
  kind: 'branch';
  repository: Repository;
  branch: Branch;
}

export interface MessageNode {
  kind: 'message';
  label: string;
}

export type TreeNode =
  | RepositoryNode
  | ConflictGroupNode
  | ConflictNode
  | BranchGroupNode
  | BranchNode
  | MessageNode;

export interface ActionNode {
  label: string;
  description: string;
  command: string;
  icon: string;
}

// 常驻的可点击操作区，不依赖仓库发现成功或是否存在冲突。
export class ActionsTree implements vscode.TreeDataProvider<ActionNode> {
  getChildren(element?: ActionNode): ActionNode[] {
    if (element) return [];
    return [{label:'打开工作台',description:'本地更改与 Git 日志',command:'gitGuiPlus.openWorkbench',icon:'repo'}];
  }

  getTreeItem(element: ActionNode): vscode.TreeItem {
    const item = new vscode.TreeItem(element.label, vscode.TreeItemCollapsibleState.None);
    item.id = `action:${element.command}`;
    item.description = element.description;
    item.tooltip = `${element.label}：${element.description}`;
    item.iconPath = new vscode.ThemeIcon(element.icon);
    item.command = { command: element.command, title: element.label, arguments: [] };
    return item;
  }
}

export class RepositoryTree implements vscode.TreeDataProvider<TreeNode>, vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<TreeNode | undefined | null>();
  private repositories: Repository[] = [];
  private readonly conflicts = new Map<string, ConflictFile[]>();
  private readonly branches = new Map<string, Branch[]>();
  private refreshEpoch = 0;
  private discoveryError: string | undefined;

  readonly onDidChangeTreeData = this.emitter.event;

  constructor(private readonly git: GitRepositoryService) {}

  async refresh(): Promise<void> {
    const epoch = ++this.refreshEpoch;
    this.discoveryError = undefined;
    if (!vscode.workspace.isTrusted) {
      this.repositories = [];
      this.conflicts.clear();
      this.branches.clear();
      this.discoveryError = '请先信任工作区，再读取 Git 仓库。';
      this.emitter.fire(undefined);
      return;
    }
    try {
      const repositories = await discoverWorkspace(this.git);
      if (epoch !== this.refreshEpoch) {
        return;
      }
      this.repositories = repositories;
      this.conflicts.clear();
      this.branches.clear();
    } catch (error) {
      if (epoch !== this.refreshEpoch) {
        return;
      }
      this.repositories = [];
      this.discoveryError = error instanceof Error ? error.message : String(error);
    }
    this.emitter.fire(undefined);
  }

  async listRepositories(): Promise<readonly Repository[]> {
    if (!this.repositories.length && !this.discoveryError) {
      await this.refresh();
    }
    return this.repositories;
  }

  async listConflicts(): Promise<readonly { repository: Repository; conflict: ConflictFile }[]> {
    const repositories = await this.listRepositories();
    const groups = await Promise.all(repositories.map(async repository => {
      const conflicts = await this.getRepositoryConflicts(repository);
      return conflicts.map(conflict => ({ repository, conflict }));
    }));
    return groups.flat();
  }

  async listBranches(): Promise<readonly { repository: Repository; branch: Branch }[]> {
    const repositories = await this.listRepositories();
    const groups = await Promise.all(repositories.map(async repository => {
      const branches = await this.getRepositoryBranches(repository);
      return branches.map(branch => ({ repository, branch }));
    }));
    return groups.flat();
  }

  getTreeItem(element: TreeNode): vscode.TreeItem {
    switch (element.kind) {
      case 'repository': {
        const { repository } = element;
        const item = new vscode.TreeItem(repository.name, vscode.TreeItemCollapsibleState.Expanded);
        item.id = `repository:${repository.id}`;
        item.description = repository.headRef ?? repository.headCommit?.slice(0, 8) ?? '无 HEAD';
        item.tooltip = `${repository.rootPath}\n${repository.conflictCount} 个冲突文件`;
        item.iconPath = new vscode.ThemeIcon('repo');
        item.contextValue = 'gitGuiPlus.repository';
        return item;
      }
      case 'conflicts': {
        const item = new vscode.TreeItem('冲突文件', vscode.TreeItemCollapsibleState.Expanded);
        item.id = `conflicts:${element.repository.id}`;
        item.description = String(element.repository.conflictCount);
        item.iconPath = new vscode.ThemeIcon('git-merge');
        return item;
      }
      case 'conflict': {
        const item = new vscode.TreeItem(element.conflict.path);
        item.id = `conflict:${element.repository.id}:${element.conflict.path}`;
        item.description = element.conflict.supported ? undefined : '只读说明';
        item.tooltip = element.conflict.reason ?? element.conflict.path;
        item.iconPath = new vscode.ThemeIcon(element.conflict.supported ? 'warning' : 'info');
        item.contextValue = 'gitGuiPlus.conflict';
        item.command = {
          command: 'gitGuiPlus.openMerge',
          title: '打开合并工具',
          arguments: [element],
        };
        return item;
      }
      case 'branch-group': {
        const local = element.branchKind === 'local';
        const item = new vscode.TreeItem(local ? '本地分支' : '远端分支', vscode.TreeItemCollapsibleState.Collapsed);
        item.id = `branches:${element.repository.id}:${element.branchKind}`;
        item.iconPath = new vscode.ThemeIcon(local ? 'git-branch' : 'remote');
        return item;
      }
      case 'branch': {
        const item = new vscode.TreeItem(element.branch.name);
        item.id = `branch:${element.repository.id}:${element.branch.ref}`;
        item.description = `${element.branch.current ? '当前 · ' : ''}${element.branch.objectId.slice(0, 8)}`;
        item.tooltip = `${element.branch.ref}\n点击与当前提交比较；比较不会切换分支或修改文件。`;
        item.iconPath = new vscode.ThemeIcon(element.branch.current ? 'git-branch' : 'git-commit');
        item.contextValue = 'gitGuiPlus.branch';
        item.command = {
          command: 'gitGuiPlus.compareWithCurrent',
          title: '与当前提交比较',
          arguments: [element],
        };
        return item;
      }
      case 'message': {
        const item = new vscode.TreeItem(element.label, vscode.TreeItemCollapsibleState.None);
        item.iconPath = new vscode.ThemeIcon('info');
        return item;
      }
    }
  }

  async getChildren(element?: TreeNode): Promise<TreeNode[]> {
    if (!element) {
      if (this.discoveryError) {
        return [{ kind: 'message', label: this.discoveryError }];
      }
      if (!this.repositories.length) {
        await this.refresh();
      }
      if (this.discoveryError) {
        return [{ kind: 'message', label: this.discoveryError }];
      }
      return this.repositories.length
        ? this.repositories.map(repository => ({ kind: 'repository', repository }))
        : [{ kind: 'message', label: '未发现 Git 仓库，请点击上方“打开仓库文件夹”' }];
    }
    switch (element.kind) {
      case 'repository':
        return [
          { kind: 'conflicts', repository: element.repository },
          { kind: 'branch-group', repository: element.repository, branchKind: 'local' },
          { kind: 'branch-group', repository: element.repository, branchKind: 'remote' },
        ];
      case 'conflicts': {
        const conflicts = await this.getRepositoryConflicts(element.repository);
        return conflicts.length
          ? conflicts.map(conflict => ({ kind: 'conflict', repository: element.repository, conflict }))
          : [{ kind: 'message', label: '没有未合并索引记录' }];
      }
      case 'branch-group': {
        const branches = await this.getRepositoryBranches(element.repository);
        const filtered = branches.filter(branch => branch.kind === element.branchKind);
        return filtered.length
          ? filtered.map(branch => ({ kind: 'branch', repository: element.repository, branch }))
          : [{ kind: 'message', label: '没有分支' }];
      }
      default:
        return [];
    }
  }

  dispose(): void {
    this.emitter.dispose();
  }

  private async getRepositoryConflicts(repository: Repository): Promise<ConflictFile[]> {
    const cached = this.conflicts.get(repository.id);
    if (cached) {
      return cached;
    }
    const conflicts = await this.git.getConflicts(repository);
    this.conflicts.set(repository.id, conflicts);
    return conflicts;
  }

  private async getRepositoryBranches(repository: Repository): Promise<Branch[]> {
    const cached = this.branches.get(repository.id);
    if (cached) {
      return cached;
    }
    const branches = await this.git.getBranches(repository);
    this.branches.set(repository.id, branches);
    return branches;
  }
}
