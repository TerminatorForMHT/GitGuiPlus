import * as vscode from 'vscode';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { Branch, Repository } from '../contracts';
import type { GuiRequest, GuiRepository } from '../guiContracts';
import { GitOperations } from '../git/operations';
import { GitHistory } from '../git/history';
import { ShelfService } from '../git/shelf';
import { StashService } from '../git/stash';
import { gitCoordinator } from '../git/coordinator';
import { pathspec, safeRemoteUrl, safePath } from '../git/statusParsers';
import { GithubService, input, confirm, cloneDestination, openCloned } from '../github/service';
import { ComparePanel } from '../panels/comparePanel';
import { MergePanel } from '../panels/mergePanel';
import { GitRepositoryService } from '../git/repository';
import { decodeText, type SnapshotDocuments } from '../panels/snapshotDocuments';
import { GitCli, type GitRunOptions } from '../git/cli';
import { hostPath, relativeResource } from '../workspace';

const readActions = new Set(['fileRevisionDiff','fileRefDiff','diff','compare','worktreeDiff','history','selectionHistory','blame','currentRevision','shelfPreview','stashPreview','favorite']);
export class OperationController {
  readonly ops: GitOperations;
  readonly history: GitHistory;
  readonly stash: StashService;
  readonly shelf: ShelfService;
  readonly github: GithubService;
  private readonly cancellations = new Set<AbortController>();
  private disposed = false;
  dispose(): void {this.disposed = true; for (const abort of this.cancellations) abort.abort();}
  private ensureActive(): void {if (this.disposed || !vscode.workspace.isTrusted) throw new Error('工作台已关闭或工作区不再受信任，已停止操作。');}
  constructor(private readonly context: vscode.ExtensionContext,private readonly documents: SnapshotDocuments,private readonly send: (message: unknown) => void,git: GitCli,
    private readonly tools?: {compare(repo:Repository,target:Branch):Promise<void>;merge(repo:Repository,path:string):Promise<void>}) {
    this.ops = new GitOperations(git);
    this.history = new GitHistory(this.ops);
    this.stash = new StashService(this.ops);
    this.shelf = new ShelfService((context.storageUri ?? context.globalStorageUri).fsPath,this.ops);
    this.github = new GithubService(context,this.ops);
  }
  private async dirty(repo: Repository,save: boolean): Promise<void> {
    this.ensureActive();
    const docs = vscode.workspace.textDocuments.filter(d => d.isDirty && relativeResource(repo,d.uri) !== undefined);
    if (!docs.length) return;
    if (!save || await vscode.window.showWarningMessage('仓库中有未保存文档。',{modal:true,detail:'保存后请刷新并重新确认操作。'},'保存文档') !== '保存文档') throw new Error('存在未保存文档，未执行 Git 操作。');
    for (const doc of docs) if (!await doc.save()) throw new Error('文档保存失败。');
    throw new Error('文档已保存，请刷新后重新执行操作。');
  }
  private async file(repo: Repository,request: GuiRequest): Promise<string> {
    const p = request.paths?.[0];
    if (!p) throw new Error('请先选择文件。');
    safePath(p);
    const state = await this.ops.state(repo);
    if (!state.files.some(f => f.path === p)) await this.ops.git.runText(['ls-files','--error-unmatch','--',pathspec(p)],repo.rootPath);
    return p;
  }
  private detail(request: GuiRequest,title: string,text: string): void { this.send({type:'guiDetail',requestId:request.requestId,title,text,repositoryId:request.repositoryId,snapshotId:['diff','worktreeDiff'].includes(request.action) ? request.snapshotId : undefined}); }
  async execute(request: GuiRequest,repo?: Repository): Promise<void> {
    this.ensureActive();
    if (request.action === 'githubAccounts') { await this.github.accounts(); return; }
    if (request.action === 'githubClone') { await this.network('在 GitHub 克隆仓库',opts => this.github.clone(opts)); return; }
    if (request.action === 'clone') {
      const url = safeRemoteUrl(await input('克隆仓库地址'));
      const target = await cloneDestination(url.replace(/\.git$/,'').split(/[/:]/).pop() || 'repository');
      await confirm('克隆仓库？',`${url}\n目标：${target}`);
      this.ensureActive();
      try { await fs.lstat(target); throw new Error('目标目录已被创建，请重新选择新目录；未执行克隆。'); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
      try {
        await this.network('克隆仓库',opts => this.ops.git.runText(['clone','--progress','--',url,target],path.dirname(target),opts));
      } catch (error) {
        const exists = await fs.lstat(target).then(() => true,() => false);
        throw new Error(`克隆未完成：${error instanceof Error ? error.message : '请检查网络或认证'}。目标目录 ${target} ${exists ? '已存在，可能包含部分文件，已保留' : '尚未创建'}；请核验后重试，不覆盖或清理目录。`);
      }
      await openCloned(target); return;
    }
    if (request.action === 'githubShare' && !repo) { await this.initializeShare(); return; }
    if (!repo || request.repositoryId !== repo.id || !request.snapshotId) throw new Error('请先选择仓库并加载快照。');
    const state = await this.ops.assertSnapshot(repo,request.snapshotId);
    if (readActions.has(request.action)) { await this.read(request,repo,state); return; }
    await gitCoordinator.run(repo.rootPath,async () => {
      await this.ops.assertSnapshot(repo,state.snapshotId);
      await this.dirty(repo,request.action !== 'abort');
      try { await this.network('Git GUI Plus 操作',opts => this.write(request,repo,state,opts)); }
      catch (error) {
        const conflicts = await new GitRepositoryService(this.ops.git).getConflicts(repo).catch(() => []);
        if (conflicts.length && await vscode.window.showWarningMessage('Git 操作留下未解决冲突，已保留真实仓库状态。','打开合并工具') === '打开合并工具') {
          this.ensureActive();
          if (this.tools) await this.tools.merge(repo,conflicts[0].path);
          else await MergePanel.createOrShow(this.context,new GitRepositoryService(this.ops.git),repo,conflicts[0].path);
        }
        throw error;
      }
    },this.ops.git);
  }
  private async network<T>(title: string,operation: (opts: GitRunOptions) => Promise<T>): Promise<T> {
    this.ensureActive();
    return vscode.window.withProgress({location:vscode.ProgressLocation.Notification,title,cancellable:true},async (progress,token) => {
      const abort = new AbortController(), subscription = token.onCancellationRequested(() => abort.abort()); this.cancellations.add(abort);
      if (this.disposed || token.isCancellationRequested) abort.abort();
      try { return await operation({signal:abort.signal,progress:() => progress.report({message:'Git 正在处理…'})}); }
      finally { subscription.dispose(); this.cancellations.delete(abort); }
    });
  }
  private async read(request: GuiRequest,repo: Repository,state: GuiRepository): Promise<void> {
    const root = repo.rootPath;
    switch (request.action) {
      case 'favorite': {
        const ref = this.ops.ref(state,request.ref ?? '');
        const key = `favorites.${repo.id}`, values = this.context.workspaceState.get<string[]>(key,[]);
        await this.context.workspaceState.update(key,values.includes(ref.ref) ? values.filter(v => v !== ref.ref) : [...values,ref.ref]); return;
      }
      case 'compare': {
        const ref = this.ops.ref(state,request.ref ?? '');
        const target: Branch = {repositoryId:repo.id,ref:ref.ref,name:ref.name,objectId:ref.objectId,kind:ref.kind === 'remote' ? 'remote' : 'local',current:ref.current};
        this.ensureActive();
        if (this.tools) await this.tools.compare(repo,target);
        else await ComparePanel.createOrShow(this.context,new GitRepositoryService(this.ops.git),this.documents,repo,target);
        return;
      }
      case 'worktreeDiff': {
        await this.dirty(repo,false);
        const hash = await this.ops.resolve(root,request.ref ?? 'HEAD');
        const text = await this.ops.git.runText(['diff','--no-color','--no-ext-diff','--no-textconv',hash,'--'],root,{maxBytes:4*1024*1024});
        const untracked = await Promise.all(state.files.filter(f => f.untracked).map(async f => `\n--- 未跟踪：${f.path} ---\n${await this.ops.diff(root,f)}`));
        await this.ops.assertSnapshot(repo,state.snapshotId);
        this.detail(request,`工作树比较 · ${hash.slice(0,8)}（只读快照）`,text+untracked.join('')); return;
      }
      case 'shelfPreview': this.detail(request,'搁置预览',await this.shelf.preview(repo,request.entryId ?? '')); return;
      case 'stashPreview': this.detail(request,'Stash 预览',await this.stash.preview(root,request.entryId ?? '')); return;
      case 'history': {
        const file = request.paths?.length ? await this.file(repo,request) : undefined;
        const offset = request.entryId ? Number(request.entryId) : 0;
        const ref = await this.ops.resolve(root,request.ref ?? 'HEAD');
        const commits = await this.history.list(root,ref,file,offset);
        this.send({type:'guiHistory',requestId:request.requestId,repositoryId:repo.id,commits,ref,file,offset}); return;
      }
      case 'diff': {
        const p = await this.file(repo,request), file = state.files.find(f => f.path === p) ?? {path:p,index:' ',worktree:' ',untracked:false,conflict:false};
        const text = await this.ops.diff(root,file,request.mode === 'staged',request.ref);
        this.detail(request,`${p} · ${request.mode === 'staged' ? '暂存区' : '工作区'}（只读）`,text || '没有差异。'); return;
      }
      case 'fileRevisionDiff': case 'fileRefDiff': {
        await this.dirty(repo,false);
        const p = await this.file(repo,request);
        const selected = request.action === 'fileRevisionDiff' ? await input('与修订比较','HEAD')
          : await vscode.window.showQuickPick(state.refs.map(r => r.ref),{title:'选择比较分支或标签'});
        if (!selected) throw new Error('比较已取消。');
        const hash = await this.ops.resolve(root,selected);
        const before = await new GitRepositoryService(this.ops.git).readFileAtCommit(repo,hash,p);
        const after = await fs.readFile(await this.ops.writable(root,p));
        if (after.includes(0) || after.length > 4*1024*1024) throw new Error('二进制或大文件暂不支持文本比较。');
        await this.ops.assertSnapshot(repo,state.snapshotId);
        this.send({type:'guiFullDiff',requestId:request.requestId,repositoryId:repo.id,snapshotId:state.snapshotId,path:p,before:decodeText(before),
          after:decodeText(after),title:`${p} · ${hash.slice(0,8)} → 工作树快照`}); return;
      }
      case 'blame': { await this.dirty(repo,false); const p = await this.file(repo,request); this.detail(request,`Git 追溯注解 · ${p}`,await this.history.blame(root,p)); return; }
      case 'currentRevision': {
        const hash=await this.ops.resolve(root,request.ref ?? 'HEAD');
        const files=await this.history.files(root,hash);
        const selected=request.paths?.[0];
        if(selected){safePath(selected);if(!files.some(f=>f.path===selected||f.oldPath===selected))await this.file(repo,request);}
        this.detail(request,'提交详情',await this.history.detail(root,hash,selected));
        this.send({type:'guiCommitFiles',requestId:request.requestId,repositoryId:repo.id,hash,files});return;
      }
      case 'selectionHistory': {
        await this.dirty(repo,false); const editor = vscode.window.activeTextEditor;
        if (!editor || relativeResource(repo,editor.document.uri) === undefined || editor.document.isDirty) throw new Error('请在已保存的文件编辑器中选择行。');
        const p = safePath(path.relative(root,editor.document.uri.fsPath));
        if (state.files.some(f => f.path === p || f.oldPath === p)) throw new Error('文件相对 HEAD 已修改，选区行号无法可靠映射；请先提交再查看选区历史。');
        const bytes = await fs.readFile(await this.ops.writable(root,p));
        if (bytes.includes(0)) throw new Error('二进制不支持选区历史。');
        const start = editor.selection.start.line+1;
        const end = editor.selection.end.line + (editor.selection.end.character === 0 && !editor.selection.isEmpty ? 0 : 1);
        this.detail(request,'选区历史（跨重命名可能无法追踪）',await this.history.selection(root,p,start,Math.max(start,end))); return;
      }
    }
  }
  private async write(request: GuiRequest,repo: Repository,state: GuiRepository,opts: GitRunOptions): Promise<void> {
    const root = repo.rootPath, git = this.ops.git;
    const guard = async () => { if (opts.signal?.aborted) throw new Error('操作已取消。'); await this.dirty(repo,false); await this.ops.assertSnapshot(repo,state.snapshotId); };
    let ref = request.ref ? this.ops.ref(state,request.ref) : undefined;
    if (!ref && ['merge','rebase'].includes(request.action)) {
      const selection = await vscode.window.showQuickPick(state.refs.filter(r => !r.current).map(r => ({label:r.name,ref:r.ref})),{title:'选择目标分支或标签'});
      if (!selection) throw new Error('操作已取消。');
      ref = this.ops.ref(state,selection.ref);
    }
    const paths = () => this.ops.selected(state,request.paths ?? []);
    switch (request.action) {
      case 'stage': await guard(); await this.ops.stage(root,paths(),opts); break;
      case 'unstage': await guard(); await this.ops.unstage(root,state,paths(),opts); break;
      case 'commit': case 'commitPush': {
        if (request.amend) await confirm('修正上次提交？','将改写提交历史；已推送的提交可能需要重新协调。不会自动强制推送。');
        const selected = request.mode === 'staged' ? [] : request.paths ?? [];
        await confirm(request.amend ? '修正提交？' : '创建提交？',`${repo.name}\n${request.mode === 'staged' ? '完整暂存区（保留部分暂存）' : `选定整文件（含未暂存修改）：\n${selected.join('\n') || '仅修正信息'}`}\n\n${request.message ?? ''}`);
        await guard();
        const hash = await this.ops.commit(repo,state,selected,request.message ?? '',request.mode ?? 'selected',!!request.amend,opts);
        const history = this.context.workspaceState.get<string[]>(`messages.${repo.id}`,[]);
        await this.context.workspaceState.update(`messages.${repo.id}`,[request.message!,...history.filter(m => m !== request.message)].slice(0,20));
        this.send({type:'guiCommitted',repositoryId:repo.id,hash});
        if (request.action === 'commitPush') {
          try { await this.push(repo,await this.ops.state(repo),opts); }
          catch (error) { throw new Error(`提交 ${hash.slice(0,8)} 已成功，但推送未完成：${error instanceof Error ? error.message : '请检查远程'}。请单独重试推送，不重复提交。`); }
        } break;
      }
      case 'checkout': case 'checkoutRebase': {
        if (!ref) throw new Error('请选择分支。');
        if (request.action === 'checkoutRebase' && (!state.head || ref.kind === 'tag' || ref.current)) throw new Error('签出并变基需要不同的分支和有效的当前提交，不支持标签；未执行签出。');
        this.ops.clean(state);
        let target = ref;
        if (ref.kind === 'remote') {
          const locals = state.refs.filter(r => r.kind === 'local' && r.upstream === ref!.ref);
          const choice = await vscode.window.showQuickPick([...locals.map(r => ({label:`签出已有追踪分支 ${r.name}`,ref:r})),{label:'创建新的追踪分支…',ref}],{title:`签出远程分支 ${ref.name}`});
          if (!choice) throw new Error('签出已取消。'); target = choice.ref;
        }
        const name = target.kind === 'remote' ? await input('新追踪分支名称',target.name.split('/').slice(1).join('/')) : undefined;
        await confirm('签出引用？',`${target.name}${target.kind === 'tag' ? '\n将进入 detached HEAD。' : ''}${request.action === 'checkoutRebase' ? `\n签出后变基到原当前提交 ${state.head?.slice(0,8)}` : ''}`);
        await guard(); await this.ops.checkout(root,target,name,opts);
        const recent = this.context.workspaceState.get<string[]>(`recent.${repo.id}`,[]);
        const current = (await this.ops.state(repo)).headRef;
        if (current) await this.context.workspaceState.update(`recent.${repo.id}`,[current,...recent.filter(v => v !== current)].slice(0,20));
        if (request.action === 'checkoutRebase' && state.head) {
          try {
            const checkedOut = await this.ops.state(repo); await this.ops.assertSnapshot(repo,checkedOut.snapshotId); await this.dirty(repo,false);
            await git.runText(['rebase',state.head],root,opts);
          } catch { throw new Error('签出成功，但变基未完成。请处理当前冲突或中止；不会自动切回。'); }
        } break;
      }
      case 'createBranch': {
        const name = await this.ops.branchName(root,await input(`从 ${ref?.name ?? 'HEAD'} 新建分支`));
        const target = ref ? await this.ops.resolve(root,ref.ref) : state.head;
        if (!target) throw new Error('请先创建初始提交。');
        await guard(); await git.runText(['branch',name,target],root,opts); break;
      }
      case 'renameBranch': {
        if (!ref || ref.kind !== 'local' || ref.occupied) throw new Error('仅可重命名未被其他工作树占用的本地分支。');
        const name = await this.ops.branchName(root,await input('重命名分支',ref.name));
        await guard(); await git.runText(['branch','-m',ref.name,name],root,opts); break;
      }
      case 'deleteBranch': {
        if (!ref || ref.current || ref.occupied || ref.kind === 'tag') throw new Error('不能删除当前/占用的分支。');
        await confirm('删除分支？',`${ref.name}${ref.kind === 'remote' ? '\n将从远程服务器删除，影响其他协作者。' : '\n仅执行安全删除，不强制删除未合并分支。'}`);
        await guard();
        if (ref.kind === 'local') await git.runText(['branch','-d',ref.name],root,opts);
        else { const [remote,...name] = ref.name.split('/'); this.ops.remote(state,remote); await git.runText(['push',remote,`:refs/heads/${name.join('/')}`],root,opts); }
        break;
      }
      case 'tracking': {
        const local = ref?.kind === 'local' ? ref : state.refs.find(r => r.current);
        if (!local || local.occupied) throw new Error('请选择本地分支。');
        const selected = await vscode.window.showQuickPick(state.refs.filter(r => r.kind === 'remote').map(r => ({label:r.name,ref:r.ref})),{title:'设置跟踪分支'});
        if (!selected) throw new Error('操作已取消。');
        await guard(); await git.runText(['branch',`--set-upstream-to=${selected.ref}`,local.name],root,opts); break;
      }
      case 'merge': case 'rebase': {
        if (!ref || ref.current) throw new Error('请选择不同的目标引用。'); this.ops.clean(state);
        await confirm(request.action === 'merge' ? '将目标合入当前分支？' : '将当前分支变基到目标？',`${ref.name}\n当前：${state.headRef ?? 'detached HEAD'}`);
        await guard(); await git.runText([request.action,await this.ops.resolve(root,ref.ref)],root,opts); break;
      }
      case 'fetch': {
        const remote = await this.chooseRemote(state); await confirm('获取远程更新？',remote);
        await guard(); await git.runText(['fetch','--progress',remote],root,opts); break;
      }
      case 'pullMerge': case 'pullRebase': {
        await confirm('拉入远程更新？',`${request.action === 'pullRebase' ? '变基' : '合并'}到当前分支\n${ref?.name ?? state.refs.find(r => r.current)?.upstream ?? '未设置跟踪分支'}`);
        await guard(); await this.ops.pull(root,state,request.action === 'pullRebase',ref,opts); break;
      }
      case 'push': await this.push(repo,state,opts); break;
      case 'continue': case 'abort': {
        if (state.operation === 'unknown') throw new Error('没有可识别的 Git 操作。');
        if (request.action === 'continue' && state.files.some(f => f.conflict)) throw new Error('请先解决并暂存全部冲突。');
        const detail = `当前 HEAD：${state.head}\n操作：${state.operation}\n涉及文件：\n${state.files.map(f => f.path).join('\n')}\n${request.action === 'abort' ? '中止可能撤销冲突解决及操作开始后的本地修改；Git 无法恢复的内容请先手动备份。' : '将保留原提交信息并运行 hooks/signing。'}\n不会使用 hard reset 代替中止。`;
        const message = request.action === 'continue' && state.operation === 'merge' ? await input('合并提交信息',(await fs.readFile(await this.ops.gitPath(root,'MERGE_MSG'),'utf8')).trimEnd()) : undefined;
        await confirm(`${request.action === 'abort' ? '中止' : '继续'} ${state.operation}？`,detail);
        await guard();
        if (message !== undefined) {if (!message.trim()) throw new Error('合并提交信息不能为空。'); await git.runText(['commit','--file=-'],root,{...opts,input:message});}
        else await git.runText([state.operation,request.action === 'abort' ? '--abort' : '--continue'],root,
          request.action === 'continue' ? {...opts,env:{...opts.env,GIT_EDITOR:process.platform === 'win32' ? 'cmd /c exit 0' : 'true'}} : opts);
        break;
      }
      case 'createTag': {
        const name = await input('新建标签名称'); await git.runText(['check-ref-format',`refs/tags/${name}`],root);
        if (!name || name.startsWith('-')) throw new Error('标签无效。');
        const kind = await vscode.window.showQuickPick(['轻量标签','附注标签'],{title:'标签类型'}); if (!kind) throw new Error('操作已取消。');
        const message = kind === '附注标签' ? await input('标签说明') : '';
        await guard(); await git.runText(['tag',...(kind === '附注标签' ? ['-a','-m',message] : []),name,await this.ops.resolve(root,ref?.ref ?? 'HEAD')],root,opts); break;
      }
      case 'deleteTag': case 'pushTag': case 'deleteRemoteTag': {
        if (!ref) {
          const selected = await vscode.window.showQuickPick(state.refs.filter(r => r.kind === 'tag').map(r => r.ref),{title:'选择标签'});
          if (selected) ref = this.ops.ref(state,selected);
        }
        if (!ref || ref.kind !== 'tag') throw new Error('请选择标签。');
        if (request.action === 'deleteTag') {await confirm('删除本地标签？',ref.ref); await guard(); await git.runText(['tag','-d',ref.name],root,opts);}
        else {
          const remote = await this.chooseRemote(state);
          await confirm(request.action === 'pushTag' ? '推送单个标签？' : '从远程删除单个标签？',`${remote}\n${ref.ref}\n${request.action === 'pushTag' ? '仅推送此标签，不强制覆盖，不推送其他标签。' : '影响远程协作者，本地标签保留。'}`);
          await guard(); await this.ops.pushTag(root,state,remote,ref,request.action === 'deleteRemoteTag',opts);
        } break;
      }
      case 'revision': {
        this.ops.clean(state); const value = await input('签出标签或修订'); const hash = await this.ops.resolve(root,value);
        await confirm('签出修订并进入 detached HEAD？',hash); await guard(); await git.runText(['checkout','--detach',hash],root,opts); break;
      }
      case 'reset': {
        if (state.operation !== 'unknown') throw new Error('请先完成当前 Git 操作。');
        const target = await this.ops.resolve(root,await input('重置到修订','HEAD'));
        const mode = await vscode.window.showQuickPick(['soft','mixed','hard'],{title:'Reset 模式（默认 soft）'}); if (!mode) throw new Error('操作已取消。');
        await confirm(`重置 HEAD（${mode}）？`,`${target}\n${mode === 'hard' ? '覆盖已跟踪文件的工作区和索引；先保存可恢复备份。' : '将改变分支历史，请确认影响。'}`);
        await guard();
        if (mode === 'hard') {
          await this.ops.checkHardReset(root,state,target);
          const backup = await this.shelf.save(repo,state,state.files.map(f => f.path),'Reset 前备份',false,opts);
          this.detail(request,'Reset 备份',`搁置 ${backup.id} 已保存。原 HEAD：${state.head}\n失败时不自动回滚；恢复原 HEAD 后可恢复搁置。`);
          await guard();
        }
        await git.runText(['reset',`--${mode}`,target],root,opts); break;
      }
      case 'discard': {
        const selected = paths(); await confirm('回滚选定文件的工作区和索引？',selected.join('\n')+'\n先保存 Shelf 备份，可从搁置页恢复。');
        await guard(); await this.shelf.save(repo,state,selected,'回滚前备份',true,opts); break;
      }
      case 'shelfSave': case 'stashSave': {
        const selected = paths(), name = await input(request.action === 'shelfSave' ? '搁置名称' : 'Stash 名称','保存更改');
        const untracked = request.action === 'stashSave' ? await vscode.window.showQuickPick(['包含未跟踪文件','仅已跟踪文件'],{title:'隐藏更改范围'}) : undefined;
        if (request.action === 'stashSave' && !untracked) throw new Error('操作已取消。');
        await confirm(request.action === 'shelfSave' ? '保存到 Shelf 并清除选定更改？' : '保存 Git Stash？',selected.join('\n'));
        await guard();
        if (request.action === 'shelfSave') await this.shelf.save(repo,state,selected,name,true,opts);
        else await this.stash.save(root,state,selected,name,untracked === '包含未跟踪文件',opts); break;
      }
      case 'shelfRestore': case 'shelfDelete': case 'shelfRename': {
        const id = request.entryId ?? ''; if (!(await this.shelf.list(repo)).some(r => r.id === id)) throw new Error('搁置已变化。');
        if (request.action === 'shelfRename') { const name = await input('重命名搁置'); await guard(); await this.shelf.rename(repo,id,name); }
        else { await confirm(request.action === 'shelfRestore' ? '恢复搁置？' : '永久删除搁置？',id); await guard(); if (request.action === 'shelfRestore') await this.shelf.restore(repo,id,opts); else await this.shelf.remove(repo,id); } break;
      }
      case 'stashApply': case 'stashPop': case 'stashDrop': {
        const id = request.entryId ?? ''; const index = request.action !== 'stashDrop' ? await vscode.window.showQuickPick(['恢复原暂存状态','只恢复工作区'],{title:'Stash 恢复选项'}) : '';
        if (request.action !== 'stashDrop' && !index) throw new Error('操作已取消。');
        await confirm(request.action === 'stashDrop' ? '永久删除 Stash？' : '恢复 Stash？',`${id}\n冲突或失败保留 stash。`); await guard();
        if (request.action === 'stashDrop') await this.stash.drop(root,id,opts);
        else { if (state.files.length || state.operation !== 'unknown') throw new Error('请先整理工作区再恢复 stash，避免覆盖修改。'); await this.stash.apply(root,id,request.action === 'stashPop',index === '恢复原暂存状态',opts); } break;
      }
      case 'remotes': await this.manageRemote(repo,state,opts); break;
      case 'githubShare': {
        if (!state.head) {
          await confirm('先创建初始提交？','共享要求先完成提交。将打开提交页，由你勾选初始文件并输入信息；本次不创建远端。');
          this.send({type:'guiNavigate',page:'commit',repositoryId:repo.id});
          this.detail(request,'GitHub 初始提交引导','请在提交页明确选择文件并创建初始提交，然后重新点击“在 GitHub 共享项目”。');
          break;
        }
        await guard(); const url = await this.github.share(repo,opts,() => this.dirty(repo,false)); this.detail(request,'GitHub 共享完成',url); break;
      }
      default: throw new Error('操作尚无有效处理器。');
    }
  }
  private async initializeShare(): Promise<void> {
    const folders = vscode.workspace.workspaceFolders ?? [];
    const selected = await vscode.window.showQuickPick(folders.map(f => ({label:f.name,root:hostPath(f.uri)})),{title:'选择需要初始化并共享的工作区项目'});
    if (!selected) throw new Error('未选择项目，未初始化 Git。');
    if ((await new GitRepositoryService(this.ops.git).discover([selected.root])).length) throw new Error('项目已是 Git 仓库，请刷新并选择该仓库。');
    const branch = await this.ops.branchName(selected.root,await input('初始本地分支名称','main'));
    await confirm('初始化 Git 仓库？',`${selected.label}\n初始分支：${branch}\n只执行 init，不自动添加文件或提交。下一步在提交页选择初始文件范围。`);
    this.ensureActive();
    if ((await new GitRepositoryService(this.ops.git).discover([selected.root])).length) throw new Error('目录已被外部初始化，请刷新。');
    await this.ops.git.runText(['init',`--initial-branch=${branch}`],selected.root);
    this.send({type:'guiNavigate',page:'commit'});
    this.send({type:'guiDetail',title:'GitHub 初始提交引导',text:'Git 已初始化。请在提交页勾选文件并创建初始提交，然后重新共享；尚未进行登录或远端创建。'});
  }
  private async chooseRemote(state: GuiRepository): Promise<string> {
    const name = await vscode.window.showQuickPick(state.remotes.map(r => r.name),{title:'选择远程'});
    if (!name) throw new Error('没有选择远程，请先配置。'); return this.ops.remote(state,name);
  }
  private async push(repo: Repository,state: GuiRepository,opts: GitRunOptions): Promise<void> {
    const remote = await this.chooseRemote(state), branch = await this.ops.branchName(repo.rootPath,await input('远程目标分支',state.headRef?.replace('refs/heads/','')));
    await confirm('推送当前分支？',`${repo.name}\n${state.headRef} → ${remote}/${branch}\n普通推送，不强制覆盖。`);
    await this.ops.assertSnapshot(repo,state.snapshotId); await this.dirty(repo,false);
    await this.ops.push(repo.rootPath,state,remote,branch,opts);
  }
  private async manageRemote(repo: Repository,state: GuiRepository,opts: GitRunOptions): Promise<void> {
    const action = await vscode.window.showQuickPick(['新增','修改获取 URL','修改推送 URL','重命名','删除'],{title:'管理远程'});
    if (!action) throw new Error('操作已取消。');
    const name = action === '新增' ? await input('新远程名称','origin') : await this.chooseRemote(state);
    if (!/^[\w.-]+$/.test(name) || name.startsWith('-') || (action === '新增' && state.remotes.some(r => r.name === name))) throw new Error('远程名称无效或已存在。');
    const value = ['新增','修改获取 URL','修改推送 URL'].includes(action) ? safeRemoteUrl(await input('远程 URL')) : action === '重命名' ? await input('新远程名称') : '';
    if (action === '重命名' && (!/^[\w.-]+$/.test(value) || value.startsWith('-') || state.remotes.some(r => r.name === value))) throw new Error('新远程名称无效或已存在。');
    await confirm(`${action}远程？`,`${name}\n${value}`); await this.dirty(repo,false); await this.ops.assertSnapshot(repo,state.snapshotId);
    if (opts.signal?.aborted) throw new Error('操作已取消。');
    const args = action === '新增' ? ['add',name,value] : action === '删除' ? ['remove',name] : action === '重命名' ? ['rename',name,value] : ['set-url',...(action === '修改推送 URL' ? ['--push'] : []),name,value];
    await this.ops.git.runText(['remote',...args],repo.rootPath,opts);
  }
}
