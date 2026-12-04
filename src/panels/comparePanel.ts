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
import { decodeText, type SnapshotDocuments } from './snapshotDocuments';
import { GuiPanel } from './guiPanel';

export class ComparePanel implements vscode.Disposable {
  private readonly panel: vscode.WebviewPanel;
  private readonly sessionId = randomUUID();
  private snapshot: CompareSnapshot | undefined;
  private loadEpoch = 0;
  private disposed = false;
  private started = false;
  private readonly requests = new Set<string>();

  static createOrShow(
    context: vscode.ExtensionContext,
    git: GitRepositoryService,
    documents: SnapshotDocuments,
    repository: Repository,
    target: Branch,
  ): Promise<void> {
    return GuiPanel.show(context, documents).openCompare(repository, target, git);
  }

  static embedded(context: vscode.ExtensionContext,git: GitRepositoryService,documents: SnapshotDocuments,
    repository: Repository,target: Branch,panel: vscode.WebviewPanel): ComparePanel {
    return new ComparePanel(context,git,documents,repository,target,panel);
  }

  private constructor(
    _context: vscode.ExtensionContext,
    private readonly git: GitRepositoryService,
    _documents: SnapshotDocuments,
    private readonly repository: Repository,
    private readonly target: Branch,
    panel: vscode.WebviewPanel,
  ) {
    this.panel = panel;
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.loadEpoch++;
  }

  async receive(value: unknown): Promise<void> {
    if (this.disposed || !isWebviewToHostMessage(value)) {
      return;
    }
    try {
      if (value.type === 'ready' && value.kind === 'compare') {
        if (this.started) return;
        this.started = true;
        await this.load();
        return;
      }
      if (value.type !== 'requestDiff' && value.type !== 'openFullDiff') {
        return;
      }
      const file = this.validateRequest(value);
      if (this.requests.has(value.requestId)) return;
      if (this.requests.size >= 10000) throw new Error('比较请求超过预算，请重新打开比较。');
      this.requests.add(value.requestId);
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
      if (this.disposed) return;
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
      await this.panel.webview.postMessage({type:'fullDiffResult',requestId,sessionId:snapshot.sessionId,snapshotId:snapshot.snapshotId,
        path:file.path,oldPath:file.oldPath,before:decodeText(before),after:decodeText(after),
        title:`${file.path} · ${snapshot.current.objectId.slice(0,8)} → ${snapshot.target.objectId.slice(0,8)}`});
    } catch (error) {
      await this.panel.webview.postMessage({
        type: 'operationError',
        requestId,
        message: this.errorMessage(error),
      });
    }
  }
}
