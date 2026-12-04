import { randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import * as path from 'node:path';
import { isDraftCheckpoint, MergeDraft, type DraftCheckpoint, type MergeModel } from '../domain/merge';
import * as vscode from 'vscode';
import {
  isWebviewToHostMessage,
  type ConflictFile,
  type MergeSnapshot,
  type Repository,
  type WebviewToHostMessage,
} from '../contracts';
import type { GitRepositoryService } from '../git/repository';
import { GuiPanel } from './guiPanel';
import { repositoryUri, resourceUri, relativeResource } from '../workspace';

export class MergePanel implements vscode.Disposable {
  private static readonly drafts = new Map<string, { snapshotId: string; checkpoint: DraftCheckpoint; model: MergeModel; warning?: string }>();

  private readonly panel: vscode.WebviewPanel;
  private sessionId = randomUUID();
  private snapshot: MergeSnapshot | undefined;
  private loadEpoch = 0;
  private disposed = false;
  private saving = false;
  private saved = false;
  private stale = false;
  private selecting = false;
  private started = false;
  private worker: Worker | undefined;

  static async createOrShow(
    context: vscode.ExtensionContext,
    git: GitRepositoryService,
    repository: Repository,
    activePath: string,
  ): Promise<void> {
    await GuiPanel.show(context).openMerge(repository, activePath, git);
  }

  static embedded(context: vscode.ExtensionContext,git: GitRepositoryService,repository: Repository,
    activePath: string,panel: vscode.WebviewPanel): MergePanel {
    return new MergePanel(context,git,repository,activePath,panel);
  }

  private constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly git: GitRepositoryService,
    private readonly repository: Repository,
    private activePath: string,
    panel: vscode.WebviewPanel,
  ) {
    this.panel = panel;
  }

  get isSaving(): boolean { return this.saving; }
  get hasDraft(): boolean { return !this.saved && MergePanel.drafts.has(this.draftKey()); }
  discardDraft(): void { MergePanel.drafts.delete(this.draftKey()); }

  async refreshExternalState(): Promise<void> {
    if (!this.snapshot || !this.started || this.disposed || this.saving || this.saved || this.selecting) return;
    try { await this.selectFile(this.activePath); }
    catch (error) {
      if (this.disposed) return;
      await this.preserveStaleDraft();
      this.postError(error);
    }
  }

  dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    this.loadEpoch++;
    void this.worker?.terminate();
  }

  private async selectFile(path: string): Promise<void> {
    if (this.saving || this.selecting || this.disposed) throw new Error('正在保存、切换或会话已关闭，不能切换文件。');
    this.selecting = true;
    const session = this.sessionId;
    try {
    if (path !== this.activePath && this.hasDraft) {
      const result = await vscode.window.showWarningMessage('切换冲突文件？当前合并草稿尚未保存。',{modal:true},'保留草稿','放弃草稿');
      if (this.disposed || this.saving || session !== this.sessionId) throw new Error('合并会话已变化。');
      if (result === '放弃草稿') this.discardDraft();
      else if (result !== '保留草稿') throw new Error('已取消切换，草稿保留。');
    }
    const conflicts = await this.git.getConflicts(this.repository);
    if (this.disposed || this.saving || session !== this.sessionId) throw new Error('合并会话已变化。');
    if (!conflicts.some(conflict => conflict.path === path)) {
      throw new Error('该文件已不在当前冲突队列中，请刷新仓库树。');
    }
    const previousSnapshot = this.snapshot;
    this.sessionId = randomUUID();
    this.saved = false;
    this.snapshot = undefined;
    this.activePath = path;
    this.panel.title = `合并：${path}`;
    await this.load(conflicts,previousSnapshot);
    } finally { this.selecting = false; }
  }

  async receive(value: unknown): Promise<void> {
    if (this.disposed || !isWebviewToHostMessage(value)) {
      return;
    }
    try {
      if (value.type === 'ready' && value.kind === 'merge') {
        if (this.saving || this.started) return;
        this.started = true;
        await this.load(await this.git.getConflicts(this.repository));
      } else if (value.type === 'selectConflictFile') {
        this.assertSession(value);
        await this.selectFile(value.path);
      } else if (value.type === 'copyMergeResult') {
        this.assertSession(value); await vscode.env.clipboard.writeText(value.result);
      } else if (value.type === 'showMergeScm') {
        this.assertSession(value);
        await vscode.window.showInformationMessage('请使用工作台顶部的“继续 / 中止 Git 操作”。中止作用于整个仓库，请先保全草稿和本地修改。');
      } else if (value.type === 'discardMergeDraft') {
        this.assertSession(value);
        if (this.saving || value.snapshotId !== this.snapshot?.snapshotId) throw new Error('快照已更新或正在保存，不能放弃草稿。');
        MergePanel.drafts.delete(this.draftKey());
      } else if (value.type === 'retainMergeDraft') {
        this.assertSession(value);
        if (!this.saved && !this.saving && !this.stale && value.snapshotId === this.snapshot?.snapshotId && this.snapshot.mergeModel
          && isDraftCheckpoint(value.checkpoint, this.snapshot.mergeModel) && JSON.stringify(value.checkpoint).length <= 8 * 1024 * 1024) {
          MergePanel.drafts.set(this.draftKey(), { snapshotId: value.snapshotId, checkpoint: value.checkpoint, model: this.snapshot.mergeModel });
          this.trimDrafts();
        }
      } else if (value.type === 'applyMergeResult') {
        await this.save(value);
      }
    } catch (error) {
      this.postError(error, 'requestId' in value ? value.requestId : undefined);
    }
  }

  private async load(conflicts: ConflictFile[], previousSnapshot?: MergeSnapshot): Promise<void> {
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
      if (snapshot.supported && snapshot.left && snapshot.right) {
        snapshot.mergeModel = await this.computeModel(snapshot);
      }
      if (this.disposed || epoch !== this.loadEpoch || sessionId !== this.sessionId) return;
      snapshot.autoApply = vscode.workspace.getConfiguration('gitGuiPlus', repositoryUri(this.repository))
        .get<boolean>('merge.autoApplyNonConflicting', true);
      this.snapshot = snapshot;
      const retained = MergePanel.drafts.get(this.draftKey());
      this.stale = !!retained && (retained.snapshotId !== snapshot.snapshotId || !!retained.warning);
      await this.panel.webview.postMessage({ type: 'mergeSnapshot', payload: snapshot });
      if (retained?.snapshotId === snapshot.snapshotId && !retained.warning) {
        await this.panel.webview.postMessage({ type: 'mergeDraftRestored', sessionId, checkpoint: retained.checkpoint });
      } else if (retained) {
        await this.panel.webview.postMessage({ type: 'mergeDraftStale', sessionId,
          result: new MergeDraft(retained.model, true, retained.checkpoint).content, warning: retained.warning });
      }
    } catch (error) {
      if (!this.disposed && epoch === this.loadEpoch && sessionId === this.sessionId) {
        if (previousSnapshot?.activeFile === this.activePath) {
          this.snapshot = {...previousSnapshot,sessionId};
          await this.panel.webview.postMessage({type:'mergeSnapshot',payload:this.snapshot});
        }
        await this.preserveStaleDraft();
        this.postError(error);
      }
    }
  }

  private async preserveStaleDraft(): Promise<void> {
    this.stale = true;
    const retained = MergePanel.drafts.get(this.draftKey());
    if (retained) {
      retained.warning ??= '仓库状态无法重新验证，原合并草稿仅供只读恢复。';
      await this.panel.webview.postMessage({type:'mergeDraftStale',sessionId:this.sessionId,
        result:new MergeDraft(retained.model,true,retained.checkpoint).content,warning:retained.warning});
    }
  }

  private draftKey(): string { return `${this.repository.id}:${this.activePath}`; }
  private trimDrafts(): void {
    if (MergePanel.drafts.size > 20) MergePanel.drafts.delete(MergePanel.drafts.keys().next().value!);
  }

  private computeModel(snapshot: MergeSnapshot): Promise<MergeModel> {
    void this.worker?.terminate();
    const worker = new Worker(vscode.Uri.joinPath(this.context.extensionUri, 'dist', 'merge-worker.js').fsPath, {
      workerData: { base: snapshot.base?.content ?? null, left: snapshot.left!.content, right: snapshot.right!.content },
    });
    this.worker = worker;
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (error?: Error, model?: MergeModel) => {
        if (settled) return;
        settled = true; clearTimeout(timeout); void worker.terminate();
        if (this.worker === worker) this.worker = undefined;
        if (error) reject(error); else resolve(model!);
      };
      const timeout = setTimeout(() => finish(new Error('变更块计算超时，请使用原生工具。')), 10000);
      worker.once('message', (value: { model?: MergeModel; error?: string }) => {
        if (value.model) finish(undefined, value.model); else finish(new Error(value.error ?? '计算失败。'));
      });
      worker.once('error', error => finish(error));
      worker.once('exit', () => finish(new Error('变更块计算已取消。')));
    });
  }

  private async save(message: Extract<WebviewToHostMessage, { type: 'applyMergeResult' }>): Promise<void> {
    this.assertSession(message);
    const snapshot = this.snapshot!;
    if (this.saving || this.saved || this.selecting) throw new Error('该文件正在保存、切换或已写入，请查看当前状态。');
    if (this.stale) throw new Error('合并草稿已过期，仅供只读恢复；请放弃旧草稿并重新加载。');
    if (!vscode.workspace.isTrusted) throw new Error('工作区不再受信任，已阻止写入。');
    if (message.snapshotId !== snapshot.snapshotId || !snapshot.mergeModel) throw new Error('合并快照已更新，请重新加载。');
    const ids = new Set(message.resolvedBlockIds);
    if (ids.size !== snapshot.mergeModel.blocks.length || message.resolvedBlockIds.length !== ids.size
      || snapshot.mergeModel.blocks.some(block => !ids.has(block.id))) throw new Error('还有未确认的变更块，不能保存。');
    this.saving = true;
    try {
      const confirmation = await vscode.window.showWarningMessage(
        `保存并暂存 ${snapshot.activeFile}？只操作当前文件，不提交、不继续 ${snapshot.operation.label}。`,
        { modal: true, detail: `仓库：${this.repository.name}。请先复核结果，生产代码不会验证合并的语义正确性。` }, '保存并暂存',
      );
      if (confirmation !== '保存并暂存') {
        await this.panel.webview.postMessage({ type: 'mergeSaveCancelled', sessionId: snapshot.sessionId, requestId: message.requestId });
        return;
      }
      if (this.disposed || !vscode.workspace.isTrusted) throw new Error('面板已关闭或信任已撤销，已取消保存。');
      const result = await this.git.saveMergeResult(this.repository, snapshot, message.result, {
        isDirty: () => !vscode.workspace.isTrusted || this.disposed || vscode.workspace.textDocuments.some(document => document.isDirty && relativeResource(this.repository,document.uri) === snapshot.activeFile),
        writeFile: (absolutePath, data) => Promise.resolve(vscode.workspace.fs.writeFile(resourceUri(this.repository,path.relative(this.repository.rootPath,absolutePath)), data)),
      });
      this.saved = true;
      if (result.status === 'applied') MergePanel.drafts.delete(this.draftKey());
      else {
        const retained = new MergeDraft(snapshot.mergeModel);
        retained.edit(message.result); retained.confirmManual();
        MergePanel.drafts.set(this.draftKey(), { snapshotId: snapshot.snapshotId, model: snapshot.mergeModel,
          checkpoint: retained.checkpoint(), warning: '上次写入或暂存未完成，状态需检查。只读保留结果供复制；重新加载前请检查 SCM 和磁盘。' });
        this.trimDrafts();
      }
      await this.panel.webview.postMessage({ type: 'mergeSaved', sessionId: snapshot.sessionId, requestId: message.requestId, ...result });
      await vscode.commands.executeCommand('gitGuiPlus.refresh');
    } finally { this.saving = false; }
  }

  private assertSession(message: Extract<WebviewToHostMessage, { sessionId: string }>): void {
    if (!this.snapshot || message.sessionId !== this.sessionId || this.disposed) {
      throw new Error('合并会话已更新，请刷新当前面板。');
    }
  }

  private postError(error: unknown, requestId?: string): void {
    if (this.disposed) {
      return;
    }
    const message = error instanceof Error ? error.message : String(error);
    void this.panel.webview.postMessage({
      type: 'operationError',
      requestId,
      message: message.split(this.repository.rootPath).join(this.repository.name),
    });
  }
}
