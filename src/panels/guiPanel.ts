import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';
import type { Repository, Branch } from '../contracts';
import { ComparePanel } from './comparePanel';
import { MergePanel } from './mergePanel';
import { discoverWorkspace } from '../workspace';
import { isGuiRequest, type GuiRequest, type GuiState } from '../guiContracts';
import { GitRepositoryService } from '../git/repository';
import { gitCoordinator } from '../git/coordinator';
import { OperationController } from '../operations/operationController';
import { SnapshotDocuments } from './snapshotDocuments';
import { renderWebviewHtml } from './webviewHtml';

export class GuiPanel implements vscode.Disposable {
  private static active: GuiPanel | undefined;
  private static git: GitRepositoryService;
  private static retryRuntime: (()=>Promise<void>) | undefined;
  static configure(git: GitRepositoryService,retryRuntime?:()=>Promise<void>): void { this.git = git; this.retryRuntime = retryRuntime; }
  static get busy(): boolean { return !!this.active?.running || !!(this.active?.tool?.controller instanceof MergePanel && this.active.tool.controller.isSaving); }
  private tool: {id:string;kind:'compare'|'merge';repositoryId:string;controller:ComparePanel|MergePanel} | undefined;
  readonly sessionId = randomUUID();
  private readonly panel: vscode.WebviewPanel;
  private readonly controller: OperationController;
  private readonly disposables: vscode.Disposable[] = [];
  private readonly requests = new Set<string>();
  private repositories: Repository[] = [];
  private epoch = 0;
  private disposed = false;
  private ready = false;
  private page = 'commit';
  private running = false;
  private navigating = false;
  private refreshTask: Promise<void> | undefined;
  private refreshAgain = false;
  private state: GuiState | undefined;
  private readError: unknown;
  static show(context: vscode.ExtensionContext,documents?: SnapshotDocuments,page?: string): GuiPanel {
    if (this.active) {
      this.active.panel.reveal();
      if (page) void this.active.switchPage(page).catch(error => this.active?.post({type:'guiError',message:this.active.error(error)}));
      return this.active;
    }
    return this.active = new GuiPanel(context,documents ?? SnapshotDocuments.register(context),page ?? 'commit');
  }
  static refreshAll(): void { if (this.active) void this.active.refresh().catch(() => {}); }
  private constructor(private readonly context: vscode.ExtensionContext,private readonly documents: SnapshotDocuments,page: string) {
    if (!GuiPanel.git) throw new Error('Git runtime 尚未初始化，请重试激活扩展。');
    this.page = page;
    this.panel = vscode.window.createWebviewPanel('gitGuiPlus.gui','Git GUI Plus · 工作台',vscode.ViewColumn.Active,
      {enableScripts:true,retainContextWhenHidden:true,localResourceRoots:[vscode.Uri.joinPath(context.extensionUri,'media')]});
    const w = this.panel.webview;
    w.html = renderWebviewHtml(w,'Git GUI Plus 工作台',{
      script:w.asWebviewUri(vscode.Uri.joinPath(context.extensionUri,'media','gui.js')),
      style:w.asWebviewUri(vscode.Uri.joinPath(context.extensionUri,'media','gui.css')),
      editorWorkerUrl:w.asWebviewUri(vscode.Uri.joinPath(context.extensionUri,'media','workers','editor-worker.js')).toString(),
    });
    this.controller = new OperationController(context,documents,message => this.post(message),GuiPanel.git.git,{
      compare:(repository,target)=>this.openTool('compare',repository,surface=>ComparePanel.embedded(context,GuiPanel.git,documents,repository,target,surface),true),
      merge:(repository,path)=>this.openTool('merge',repository,surface=>MergePanel.embedded(context,GuiPanel.git,repository,path,surface),true),
    });
    this.disposables.push(w.onDidReceiveMessage(value => { void this.receive(value); }),this.panel.onDidDispose(() => this.dispose()));
    const stop = gitCoordinator.onChange(() => { this.post({type:'guiBusy',busy:gitCoordinator.busy || this.running}); });
    this.disposables.push({dispose:stop});
    this.disposables.push(vscode.authentication.onDidChangeSessions(() => { void this.refresh(); }));
  }
  private post(message: unknown): void { if (!this.disposed && this.ready) void this.panel.webview.postMessage(message); }
  private navigate(): void { this.post({type:'guiNavigate',page:this.page}); }
  async refresh(): Promise<void> {
    if (this.disposed || !this.ready) return;
    if (this.refreshTask) {this.refreshAgain = true;return this.refreshTask;}
    const task = (async () => {
      do {this.refreshAgain = false;await this.readState();}
      while (this.refreshAgain && !this.disposed);
    })();
    this.refreshTask = task;
    try {await task;} finally {if (this.refreshTask === task) this.refreshTask = undefined;}
  }
  private async readState(): Promise<void> {
    const epoch = ++this.epoch;
    try {
      const repositories = vscode.workspace.isTrusted ? await discoverWorkspace(GuiPanel.git) : [];
      const entries = await Promise.all(repositories.map(async repo => {
        const state = await this.controller.ops.state(repo);
        state.shelves = await this.controller.shelf.list(repo);
        state.stashes = await this.controller.stash.list(repo.rootPath);
        state.favorites = this.context.workspaceState.get<string[]>(`favorites.${repo.id}`,[]);
        state.recent = this.context.workspaceState.get<string[]>(`recent.${repo.id}`,[]);
        return state;
      }));
      if (this.disposed || epoch !== this.epoch) return;
      this.readError = undefined;
      this.repositories = repositories;
      const next = {sessionId:this.sessionId,repositories:entries,busy:gitCoordinator.busy || this.running};
      const changed = JSON.stringify(this.state?.repositories) !== JSON.stringify(entries);
      const merge = this.tool?.controller;
      const toolRepositoryId = this.tool?.repositoryId;
      const toolChanged = toolRepositoryId && this.state?.repositories.find(r=>r.id===toolRepositoryId)?.snapshotId !== entries.find(r=>r.id===toolRepositoryId)?.snapshotId;
      this.state = next;
      if (changed) this.post({type:'guiState',state:next});
      this.post({type:'guiMessages',messages:Object.fromEntries(repositories.map(r => [r.id,this.context.workspaceState.get<string[]>(`messages.${r.id}`,[])]))});
      if (toolChanged && !this.navigating && merge instanceof MergePanel && merge === this.tool?.controller) await merge.refreshExternalState();
    } catch (error) { if (epoch === this.epoch) { this.readError = error; this.post({type:'guiError',message:this.error(error)}); } }
  }
  async action(action: GuiRequest['action'],repositoryId?: string,paths?: string[],ref?: string): Promise<void> {
    if (!this.ready) {
      await new Promise<void>((resolve,reject) => {
        let attempts = 0;
        const wait = () => {
          if (this.disposed || attempts++ > 100) { reject(new Error('工作台未就绪。')); return; }
          if (this.ready) resolve(); else setTimeout(wait,100);
        }; wait();
      });
    }
    await this.refresh();
    const state = repositoryId ? this.state?.repositories.find(r => r.id === repositoryId) : this.state?.repositories[0];
    if (repositoryId && !state) throw new Error('所选仓库已移出工作区，请重新选择。');
    const page = ['commit','commitPush'].includes(action) ? 'commit' : action.startsWith('shelf') ? 'shelf' : action.startsWith('stash') ? 'stash' : ['history','currentRevision'].includes(action) ? 'history' : this.page;
    await this.switchPage(page,state?.id);
    if (action === 'commit' || action === 'commitPush') return;
    await this.receive({type:'guiRequest',version:1,sessionId:this.sessionId,requestId:randomUUID(),action,
      repositoryId:state?.id,snapshotId:state?.snapshotId,paths,ref});
  }
  private async guardNavigation(): Promise<void> {
    const merge = this.tool?.controller;
    if (merge instanceof MergePanel) {
      if (merge.isSaving) throw new Error('保存期间不能切换工作台内容。');
      if (merge.hasDraft) {
        const result = await vscode.window.showWarningMessage('切换工作台内容？合并草稿尚未保存。',{modal:true},'保留草稿','放弃草稿');
        if (this.disposed || merge !== this.tool?.controller) throw new Error('工作台会话已变化。');
        if (result === '放弃草稿') merge.discardDraft();
        else if (result !== '保留草稿') throw new Error('已取消切换，草稿保留。');
      }
    }
  }
  private closeTool(): void { this.tool?.controller.dispose(); this.tool = undefined; }
  private async switchPage(page:string,repositoryId?:string): Promise<void> {
    if (this.running || gitCoordinator.busy || this.navigating) throw new Error('已有操作正在执行，不能切换。');
    this.navigating = true;
    try {
      await this.guardNavigation();
      if (this.disposed || this.running || gitCoordinator.busy) throw new Error('会话已关闭或操作状态已变化。');
      this.closeTool(); this.page = page;
      this.post({type:'guiNavigate',page,repositoryId});
    } finally { this.navigating = false; }
  }
  private async waitReady(): Promise<void> {
    for (let attempt=0;attempt<100 && !this.ready;attempt++) {
      if (this.disposed) throw new Error('工作台已关闭。');
      await new Promise(resolve => setTimeout(resolve,100));
    }
    if (!this.ready || this.disposed) throw new Error('工作台未就绪。');
  }
  private async openTool(kind:'compare'|'merge',repository:Repository,create:(surface:vscode.WebviewPanel)=>ComparePanel|MergePanel,fromOperation=false): Promise<void> {
    await this.waitReady();
    if (this.navigating || (!fromOperation && (this.running || gitCoordinator.busy))) throw new Error('已有操作或切换正在执行，请稍后重试。');
    this.navigating = true;
    try {
    await this.guardNavigation();
    if (this.disposed || (!fromOperation && (this.running || gitCoordinator.busy))) throw new Error('会话已关闭或操作状态已变化。');
    this.closeTool();
    const id = randomUUID();
    const surface = {webview:{postMessage:(payload:unknown) => {
      if (this.tool?.id === id) this.post({type:'toolMessage',toolId:id,payload});
      return Promise.resolve(true);
    }},title:'Git 工作台'} as unknown as vscode.WebviewPanel;
    const controller = create(surface);
    this.tool = {id,kind,repositoryId:repository.id,controller};
    this.page = kind === 'compare' ? 'history' : 'commit';
    this.post({type:'guiTool',toolId:id,kind,page:this.page,repositoryId:repository.id});
    } finally { this.navigating = false; }
  }
  async openCompare(repository:Repository,target:Branch,git = GuiPanel.git): Promise<void> {
    await this.openTool('compare',repository,surface => ComparePanel.embedded(this.context,git,this.documents,repository,target,surface));
  }
  async openMerge(repository:Repository,path:string,git = GuiPanel.git): Promise<void> {
    await this.openTool('merge',repository,surface => MergePanel.embedded(this.context,git,repository,path,surface));
  }
  private async receive(value: unknown): Promise<void> {
    if (this.disposed) return;
    if (value && typeof value === 'object' && this.ready) {
      const message = value as Record<string,unknown>;
      if (message.type === 'guiDiagnostics' && message.sessionId === this.sessionId && Object.keys(message).length === 2) {
        await vscode.commands.executeCommand('gitGuiPlus.copyDiagnostics'); return;
      }
      if (message.type === 'guiMerge') {
        if(message.sessionId!==this.sessionId || typeof message.path!=='string' || Object.keys(message).some(k=>!['type','sessionId','repositoryId','path'].includes(k))) return;
        const repo=this.repositories.find(r=>r.id===message.repositoryId);
        if(!repo || this.running || gitCoordinator.busy) return;
        try {
          const conflicts=await GuiPanel.git.getConflicts(repo);
          if(!conflicts.some(f=>f.path===message.path)) throw new Error('所选文件不再处于冲突状态，请刷新。');
          await this.openMerge(repo,message.path);
        } catch(error){this.post({type:'guiError',message:this.error(error)});}
        return;
      }
      if (message.type === 'toolRequest') {
        if (message.sessionId !== this.sessionId || message.toolId !== this.tool?.id || Object.keys(message).some(k => !['type','sessionId','toolId','payload'].includes(k))) return;
        if (this.navigating) return;
        await this.tool?.controller.receive(message.payload); return;
      }
      if (message.type === 'guiSwitch') {
        if (message.sessionId !== this.sessionId || typeof message.page !== 'string' || !['commit','shelf','stash','history','branches'].includes(message.page)
          || (message.repositoryId !== undefined && (typeof message.repositoryId !== 'string' || !this.repositories.some(r=>r.id===message.repositoryId)))
          || Object.keys(message).some(k=>!['type','sessionId','page','repositoryId'].includes(k))) return;
        try { await this.switchPage(message.page,message.repositoryId as string|undefined); }
        catch(error) { this.post({type:'guiError',message:this.error(error)}); }
        return;
      }
    }
    if (value && typeof value === 'object' && (value as {type?: string}).type === 'guiReady') {
      const ready = value as Record<string,unknown>;
      if (this.ready || ready.version !== 1 || Object.keys(ready).some(k => !['type','version'].includes(k))) return;
      this.ready = true;
      this.post({type:'guiState',state:{sessionId:this.sessionId,repositories:[],busy:false}});
      await this.refresh(); this.navigate(); return;
    }
    if (!this.ready || !isGuiRequest(value) || value.sessionId !== this.sessionId || this.requests.has(value.requestId)) return;
    if (this.running || this.navigating || (this.tool?.controller instanceof MergePanel && this.tool.controller.isSaving)) { this.post({type:'guiError',requestId:value.requestId,message:'已有操作或保存正在处理，请稍后重试。'}); return; }
    if (this.requests.size >= 10000) { this.post({type:'guiError',message:'请求预算已达上限，请重新打开工作台。'}); return; }
    this.requests.add(value.requestId); this.running = true;
    this.post({type:'guiRequestStarted',requestId:value.requestId,repositoryId:value.repositoryId});
    this.post({type:'guiBusy',busy:true});
    let result: {type:string;requestId:string;message:string};
    try {
      const repo = this.repositories.find(r => r.id === value.repositoryId);
      if (value.action !== 'refresh' && this.tool) { await this.guardNavigation(); this.closeTool(); this.post({type:'guiNavigate',page:this.page,repositoryId:repo?.id}); }
      if (value.action === 'refresh') { if (!gitCoordinator.busy) await GuiPanel.retryRuntime?.(); await this.refresh(); if (this.readError) throw this.readError; }
      else await this.controller.execute(value,repo);
      result = {type:'guiResult',requestId:value.requestId,message:'操作完成。'};
    } catch (error) { result = {type:'guiError',requestId:value.requestId,message:this.error(error)}; }
    finally {
      await this.refresh();
      this.running = false;
      if (this.state) this.state.busy = gitCoordinator.busy;
      this.post({type:'guiBusy',busy:gitCoordinator.busy});
    }
    this.post(result);
  }
  private error(error: unknown): string {
    let message = error instanceof Error ? error.message : '操作失败，请检查仓库状态。';
    for (const repo of this.repositories) message = message.split(repo.rootPath).join(repo.name);
    return message;
  }
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true; this.epoch++; this.closeTool(); this.controller.dispose();
    for (const d of this.disposables) d.dispose();
    if (GuiPanel.active === this) GuiPanel.active = undefined;
  }
}
