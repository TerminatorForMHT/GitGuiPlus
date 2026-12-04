import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import {
  isWebviewToHostMessage,
  type ConflictFile,
  type MergeSnapshot,
  type Repository,
  type WebviewToHostMessage,
} from '../contracts';
import type { GitRepositoryService } from '../git/repository';
import { renderWebviewHtml } from './webviewHtml';

export class MergePanel implements vscode.Disposable {
  private static readonly active = new Map<string, MergePanel>();

  private readonly panel: vscode.WebviewPanel;
  private sessionId = randomUUID();
  private snapshot: MergeSnapshot | undefined;
  private loadEpoch = 0;
  private disposed = false;

  static async createOrShow(
    context: vscode.ExtensionContext,
    git: GitRepositoryService,
    repository: Repository,
    activePath: string,
  ): Promise<void> {
    const existing = this.active.get(repository.id);
    if (existing) {
      existing.panel.reveal(vscode.ViewColumn.Active);
      await existing.selectFile(activePath);
      return;
    }
    const instance = new MergePanel(context, git, repository, activePath);
    this.active.set(repository.id, instance);
  }

  private constructor(
    context: vscode.ExtensionContext,
    private readonly git: GitRepositoryService,
    private readonly repository: Repository,
    private activePath: string,
  ) {
    this.panel = vscode.window.createWebviewPanel(
      'gitGuiPlus.merge',
      `合并：${activePath}`,
      vscode.ViewColumn.Active,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        localResourceRoots: [vscode.Uri.joinPath(context.extensionUri, 'media')],
      },
    );
    const webview = this.panel.webview;
    webview.html = renderWebviewHtml(webview, 'Git GUI Plus 合并', {
      script: webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'merge.js')),
      style: webview.asWebviewUri(vscode.Uri.joinPath(context.extensionUri, 'media', 'merge.css')),
      editorWorkerUrl: webview.asWebviewUri(
        vscode.Uri.joinPath(context.extensionUri, 'media', 'workers', 'editor-worker.js'),
      ).toString(),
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
    MergePanel.active.delete(this.repository.id);
  }

  private async selectFile(path: string): Promise<void> {
    const conflicts = await this.git.getConflicts(this.repository);
    if (!conflicts.some(conflict => conflict.path === path)) {
      throw new Error('该文件已不在当前冲突队列中，请刷新仓库树。');
    }
    this.sessionId = randomUUID();
    this.snapshot = undefined;
    this.activePath = path;
    this.panel.title = `合并：${path}`;
    await this.load(conflicts);
  }

  private async receive(value: unknown): Promise<void> {
    if (!isWebviewToHostMessage(value)) {
      return;
    }
    try {
      if (value.type === 'ready' && value.kind === 'merge') {
        await this.load(await this.git.getConflicts(this.repository));
      } else if (value.type === 'selectConflictFile') {
        this.assertSession(value);
        await this.selectFile(value.path);
      }
    } catch (error) {
      this.postError(error);
    }
  }

  private async load(conflicts: ConflictFile[]): Promise<void> {
    const active = conflicts.find(conflict => conflict.path === this.activePath);
    if (!active) {
      throw new Error('该文件已不在当前冲突队列中，请刷新仓库树。');
    }
    const sessionId = this.sessionId;
    const epoch = ++this.loadEpoch;
    try {
      const snapshot = await this.git.createMergeSnapshot(
        this.repository,
        conflicts,
        this.activePath,
        sessionId,
      );
      if (this.disposed || epoch !== this.loadEpoch || sessionId !== this.sessionId) {
        return;
      }
      this.snapshot = snapshot;
      await this.panel.webview.postMessage({ type: 'mergeSnapshot', payload: snapshot });
    } catch (error) {
      if (!this.disposed && epoch === this.loadEpoch) {
        this.postError(error);
      }
    }
  }

  private assertSession(message: Extract<WebviewToHostMessage, { sessionId: string }>): void {
    if (!this.snapshot || message.sessionId !== this.sessionId || this.disposed) {
      throw new Error('合并会话已更新，请刷新当前面板。');
    }
  }

  private postError(error: unknown): void {
    if (this.disposed) {
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    void this.panel.webview.postMessage({
      type: 'operationError',
      message: message.split(this.repository.rootPath).join(this.repository.name),
    });
  }
}
