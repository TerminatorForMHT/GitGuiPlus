import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import {
  isWebviewToHostMessage,
  type Branch,
  type CompareFile,
  type CompareSnapshot,
  type Repository,
} from '../contracts';
import type { GitRepositoryService } from '../git/repository';
import type { SnapshotDocuments } from './snapshotDocuments';
import { renderWebviewHtml } from './webviewHtml';

export class ComparePanel implements vscode.Disposable {
  private static readonly active = new Map<string, ComparePanel>();

  private readonly panel: vscode.WebviewPanel;
  private readonly sessionId = randomUUID();
  private snapshot: CompareSnapshot | undefined;
  private loadEpoch = 0;
  private disposed = false;

  static createOrShow(
    context: vscode.ExtensionContext,
    git: GitRepositoryService,
    documents: SnapshotDocuments,
    repository: Repository,
    target: Branch,
  ): void {
    const key = `${repository.id}:${target.ref}`;
    const existing = this.active.get(key);
    if (existing) {
      existing.panel.reveal(vscode.ViewColumn.Active);
      return;
    }
    const instance = new ComparePanel(context, git, documents, repository, target);
    this.active.set(key, instance);
  }

  private constructor(
    context: vscode.ExtensionContext,
    private readonly git: GitRepositoryService,
    private readonly documents: SnapshotDocuments,
    private readonly repository: Repository,
    private readonly target: Branch,
  ) {
    this.panel = vscode.window.createWebviewPanel(
      'gitGuiPlus.compare',
      `对比：${target.name}`,
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
      },
    );
    const webview = this.panel.webview;
    webview.html = renderWebviewHtml(webview, 'Git GUI Plus 分支对比', {
      script: webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'compare.js')),
      style: webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'compare.css')),
    });
    webview.onDidReceiveMessage((message: unknown) => this.receive(message), undefined, context.subscriptions);
    this.panel.onDidDispose(() => this.dispose(), undefined, context.subscriptions);
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.loadEpoch++;
    for (const [key, value] of ComparePanel.active) {
      if (value === this) {
        ComparePanel.active.delete(key);
      }
    }
  }

  private async receive(value: unknown): Promise<void> {
    if (!isWebviewToHostMessage(value)) {
      return;
    }
    try {
      if (value.type === 'ready' && value.kind === 'compare') {
        await this.load();
        return;
      }
      if (value.type !== 'requestDiff' && value.type !== 'openFullDiff') {
        return;
      }
      const file = this.validateRequest(value);
      if (value.type === 'requestDiff') {
        const snapshot = this.snapshot;
        if (!snapshot) {
          return;
        }
        const result = await this.git.getFileDiff(
          this.repository,
          snapshot,
          file.path,
          file.oldPath,
        );
        if (!this.disposed && snapshot.snapshotId === this.snapshot?.snapshotId) {
          await this.panel.webview.postMessage({
            type: 'diffResult',
            requestId: value.requestId,
            payload: result,
          });
        }
      } else {
        await this.openFullDiff(file, value.requestId);
      }
    } catch (error) {
      const requestId = 'requestId' in value ? value.requestId : undefined;
      await this.panel.webview.postMessage({
        type: 'operationError',
        requestId,
        message: this.errorMessage(error),
      });
    }
  }

  private async load(): Promise<void> {
    const epoch = ++this.loadEpoch;
    try {
      const snapshot = await this.git.createCompareSnapshot(
        this.repository,
        this.target,
        this.sessionId,
      );
      if (this.disposed || epoch !== this.loadEpoch) {
        return;
      }
      this.snapshot = snapshot;
      await this.panel.webview.postMessage({ type: 'compareSnapshot', payload: snapshot });
    } catch (error) {
      if (!this.disposed && epoch === this.loadEpoch) {
        await this.panel.webview.postMessage({
          type: 'operationError',
          message: this.errorMessage(error),
        });
      }
    }
  }

  private errorMessage(error: unknown): string {
    const message = error instanceof Error ? error.message : String(error);
    return message.split(this.repository.rootPath).join(this.repository.name);
  }

  private validateRequest(message: {
    sessionId: string;
    snapshotId: string;
    path: string;
    oldPath?: string;
  }): CompareFile {
    if (!this.snapshot || this.disposed) {
      throw new Error('分支对比仍在加载，请稍后重试。');
    }
    if (message.sessionId !== this.sessionId || message.snapshotId !== this.snapshot.snapshotId) {
      throw new Error('分支对比快照已更新，请重新选择文件。');
    }
    const file = this.snapshot.files.find(candidate =>
      candidate.path === message.path && candidate.oldPath === message.oldPath,
    );
    if (!file) {
      throw new Error('请求的文件不属于当前对比快照。');
    }
    return file;
  }

  private async openFullDiff(file: CompareFile, requestId: string): Promise<void> {
    const snapshot = this.snapshot;
    if (!snapshot) {
      return;
    }
    const oldPath = file.oldPath ?? file.path;
    const [before, after] = await Promise.all([
      this.git.readFileAtCommit(this.repository, snapshot.current.objectId, oldPath),
      this.git.readFileAtCommit(this.repository, snapshot.target.objectId, file.path),
    ]);
    if (this.disposed || snapshot.snapshotId !== this.snapshot?.snapshotId) {
      return;
    }
    try {
      const left = this.documents.put(oldPath, before);
      const right = this.documents.put(file.path, after);
      await vscode.commands.executeCommand(
        'vscode.diff',
        left,
        right,
        `${file.path} · ${snapshot.current.objectId.slice(0, 8)} ↔ ${snapshot.target.objectId.slice(0, 8)}`,
        { preview: true },
      );
    } catch (error) {
      await this.panel.webview.postMessage({
        type: 'operationError',
        requestId,
        message: this.errorMessage(error),
      });
    }
  }
}
