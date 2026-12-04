import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { Repository } from '../contracts';
import type { GuiRepository, GuiRef, GuiFile } from '../guiContracts';
import { GitCli, type GitRunOptions, GitCliError } from './cli';
import { GitRepositoryService } from './repository';
import { parseStatus, parseRefs, pathspec, safePath, safeRemoteUrl, redactUrl } from './statusParsers';

export const digest = (data: Buffer | string): string => createHash('sha256').update(data).digest('hex');
export class GitOperations {
  constructor(readonly git = new GitCli()) {}
  async optional(root: string, args: string[]): Promise<string | null> {
    try { return (await this.git.runText(args, root)).trimEnd(); }
    catch (error) { if (error instanceof GitCliError && error.exitCode !== null) return null; throw error; }
  }
  async gitPath(root: string, name: string): Promise<string> {
    return path.resolve(root, (await this.git.runText(['rev-parse', '--git-path', name], root)).trimEnd());
  }
  async state(repo: Repository): Promise<GuiRepository> {
    const root = repo.rootPath;
    const [status, head, headRef, refs, worktrees, index, remoteNames, operation] = await Promise.all([
      this.git.runBuffer(['status', '--porcelain=v1', '-z', '--untracked-files=all'], root),
      this.optional(root, ['rev-parse','--verify','HEAD']), this.optional(root, ['symbolic-ref','--quiet','HEAD']),
      this.git.runBuffer(['for-each-ref','--format=%(refname)%00%(objectname)%00%(HEAD)%00%(symref)%00%(upstream)', 'refs/heads','refs/remotes','refs/tags'], root),
      this.git.runText(['worktree','list','--porcelain','-z'], root),
      this.git.runBuffer(['ls-files','--stage','-z'], root), this.git.runText(['remote'], root),
      new GitRepositoryService(this.git).getOperation(repo),
    ]);
    const files = parseStatus(status);
    const occupied = new Set(worktrees.split('\0').filter(x => x.startsWith('branch ')).map(x => x.slice(7)));
    const refList = parseRefs(refs, occupied);
    const remotes = await Promise.all(remoteNames.trim().split('\n').filter(Boolean).map(async name => ({ name,
      fetchUrl: redactUrl((await this.git.runText(['remote','get-url',name],root)).trimEnd()),
      pushUrl: redactUrl((await this.git.runText(['remote','get-url','--push',name],root)).trimEnd()),
    })));
    const upstream = refList.find(x => x.current)?.upstream;
    const counts = head && upstream ? await this.optional(root,['rev-list','--left-right','--count',`HEAD...${upstream}`]) : null;
    const [ahead, behind] = counts?.split(/\s+/).map(Number) ?? [0,0];
    const identities = await Promise.all(files.map(async file => {
      try {
        const target = path.resolve(root, safePath(file.path));
        const stat = await fs.lstat(target);
        if (stat.isSymbolicLink()) return [file.path, await fs.readlink(target)];
        if (!stat.isFile()) return [file.path, stat.mode, stat.mtimeMs];
        if (stat.size > 64 * 1024 * 1024) return [file.path, stat.size, stat.mtimeMs, stat.mode];
        return [file.path, digest(await fs.readFile(target)), stat.mode];
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [file.path,null];
        throw error;
      }
    }));
    const metadata = await Promise.all(['MERGE_HEAD','CHERRY_PICK_HEAD','REBASE_HEAD','rebase-merge/onto','rebase-merge/msgnum','rebase-apply/next'].map(async name => {
      try { return digest(await fs.readFile(await this.gitPath(root,name))); }
      catch (error) { if (['ENOENT','ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return null; throw error; }
    }));
    return { id: repo.id, name: repo.name, head, headRef, files, refs: refList, remotes, ahead, behind,
      operation: operation.kind, snapshotId: digest(JSON.stringify([head,headRef,status.toString('hex'),index.toString('hex'),refs.toString('hex'),worktrees,identities,metadata,remotes])),
      shelves: [], stashes: [], favorites: [], recent: [] };
  }
  async assertSnapshot(repo: Repository, snapshot: string): Promise<GuiRepository> {
    const state = await this.state(repo);
    if (state.snapshotId !== snapshot) throw new Error('仓库快照已变化，请刷新并重新确认；未执行请求。');
    return state;
  }
  selected(state: GuiRepository, paths: string[]): string[] {
    const allowed = new Set(state.files.flatMap(f => [f.path, ...(f.oldPath ? [f.oldPath] : [])]));
    const result = new Set<string>();
    for (const name of paths) {
      if (!allowed.has(safePath(name))) throw new Error('文件不属于当前变更快照。');
      result.add(name);
      const file = state.files.find(f => f.path === name || f.oldPath === name);
      if (file?.oldPath) { result.add(file.path); result.add(file.oldPath); }
    }
    if (!result.size) throw new Error('请先勾选文件。');
    return [...result];
  }
  async writable(root: string, name: string): Promise<string> {
    const absolute = path.resolve(root, safePath(name));
    let current = root;
    for (const part of path.relative(root,absolute).split(path.sep)) {
      current = path.join(current,part);
      try {
        const stat = await fs.lstat(current);
        if (stat.isSymbolicLink() || (stat.isFile() && stat.nlink > 1) || (!stat.isFile() && !stat.isDirectory())) throw new Error('不支持写入链接或特殊文件路径。');
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
    }
    return absolute;
  }
  async resolve(root: string, ref: string): Promise<string> {
    if (!ref || ref.includes('\0') || ref.startsWith('-') || ref.length > 4096) throw new Error('修订无效。');
    const hash = (await this.git.runText(['rev-parse','--verify','--end-of-options',`${ref}^{commit}`],root)).trimEnd();
    if (!/^[a-f0-9]{40,64}$/i.test(hash)) throw new Error('修订不是唯一提交。');
    return hash;
  }
  ref(state: GuiRepository, value: string): GuiRef {
    const found = state.refs.find(x => x.ref === value);
    if (!found) throw new Error('引用不属于当前仓库快照。');
    return found;
  }
  clean(state: GuiRepository): void {
    if (state.operation !== 'unknown' || state.files.length) throw new Error('请先提交、搁置或隐藏更改，并完成当前 Git 操作。');
  }
  async branchName(root: string, name: string): Promise<string> {
    if (!name || name.startsWith('-') || name.includes('\0')) throw new Error('分支名称无效。');
    await this.git.runText(['check-ref-format','--branch',name],root);
    return name;
  }
  async checkout(root: string, ref: GuiRef, name?: string, options: GitRunOptions = {}): Promise<void> {
    if (ref.occupied) throw new Error('该分支被其他 worktree 占用。');
    if (ref.kind === 'tag') await this.git.runText(['checkout','--detach',await this.resolve(root,ref.ref)],root,options);
    else if (ref.kind === 'remote') {
      if (!name) throw new Error('请指定追踪分支名称。');
      await this.branchName(root,name);
      await this.git.runText(['checkout','-b',name,'--track',ref.ref],root,options);
    } else await this.git.runText(['checkout',ref.name,'--'],root,options);
  }
  async stage(root: string, paths: string[], options: GitRunOptions = {}): Promise<void> {
    for (const p of paths) await this.writable(root,p);
    await this.git.runText(['add','--',...paths.map(pathspec)],root,options);
  }
  async unstage(root: string, state: GuiRepository, paths: string[], options: GitRunOptions = {}): Promise<void> {
    if (state.head) await this.git.runText(['restore','--staged','--source=HEAD','--',...paths.map(pathspec)],root,options);
    else await this.git.runText(['update-index','--force-remove','--',...paths.map(safePath)],root,options);
  }
  async commit(repo: Repository, state: GuiRepository, paths: string[], message: string, mode: 'selected' | 'staged', amend: boolean, options: GitRunOptions = {}): Promise<string> {
    if (!message.trim() || message.includes('\0') || message.length > 65536) throw new Error('请输入有效提交信息。');
    if (state.files.some(f => f.conflict)) throw new Error('请先解决全部冲突。');
    if (state.operation === 'rebase' || state.operation === 'cherry-pick') throw new Error('请使用继续操作完成当前 Git 流程。');
    if (state.operation === 'merge' && (mode !== 'staged' || amend)) throw new Error('Merge 中只能提交整个暂存区，不能部分提交或 amend。');
    const root = repo.rootPath;
    const selected = mode === 'selected' && paths.length ? this.selected(state,paths) : [];
    if (mode === 'selected' && !selected.length && !amend) throw new Error('请先勾选文件。');
    for (const p of selected) await this.writable(root,p);
    await this.assertSnapshot(repo,state.snapshotId);
    const indexPath = await this.gitPath(root,'index');
    const original = await fs.readFile(indexPath).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; });
    const fresh = selected.filter(p => state.files.some(f => f.path === p && f.untracked));
    if (fresh.length) await this.git.runText(['add','--intent-to-add','--',...fresh.map(pathspec)],root,options);
    const prepared = await fs.readFile(indexPath).catch(() => null);
    const args = ['commit','--file=-',...(amend ? ['--amend'] : [])];
    if (mode === 'selected') args.push('--only',...(selected.length ? ['--',...selected.map(pathspec)] : []));
    try {
      await this.git.runText(args,root,{ ...options, input: message });
    } catch (error) {
      // 仅移除本次 intent-to-add，不恢复可能由 hook 或外部进程改变的索引。
      if (fresh.length && prepared) {
        const current = await fs.readFile(indexPath).catch(() => null);
        if (current?.equals(prepared)) {
          const lock = await fs.open(`${indexPath}.lock`,'wx').catch(() => null);
          if (lock) {
            try {
              if ((await fs.readFile(indexPath)).equals(prepared)) {
                if (original) {await lock.writeFile(original); await lock.close(); await fs.rename(`${indexPath}.lock`,indexPath);}
                else {await fs.unlink(indexPath); await lock.close(); await fs.unlink(`${indexPath}.lock`);}
              } else { await lock.close(); await fs.unlink(`${indexPath}.lock`); }
            } catch { await lock.close().catch(() => {}); }
          }
        }
      }
      throw error;
    }
    return await this.resolve(root,'HEAD');
  }
  remote(state: GuiRepository, name: string): string {
    const found = state.remotes.find(r => r.name === name);
    if (!found || name.startsWith('-') || /[\s\0]/.test(name)) throw new Error('远程不属于当前仓库。');
    safeRemoteUrl(found.fetchUrl); safeRemoteUrl(found.pushUrl);
    return name;
  }
  async pull(root: string, state: GuiRepository, rebase: boolean, target?: GuiRef, options: GitRunOptions = {}): Promise<void> {
    this.clean(state);
    if (!state.headRef) throw new Error('Detached HEAD 不能拉入分支。');
    const upstream = target?.kind === 'remote' ? target : state.refs.find(r => r.ref === state.refs.find(r => r.current)?.upstream);
    if (!upstream || upstream.kind !== 'remote') throw new Error('请先设置有效的远程跟踪分支。');
    const [remote,...parts] = upstream.name.split('/');
    this.remote(state,remote);
    await this.git.runText(['fetch','--no-tags',remote,`refs/heads/${parts.join('/')}`],root,options);
    const fetched = await this.resolve(root,'FETCH_HEAD');
    await this.git.runText([rebase ? 'rebase' : 'merge',fetched],root,options);
  }
  async checkHardReset(root: string,state: GuiRepository,target: string): Promise<void> {
    if (!state.head || state.operation !== 'unknown') throw new Error('请先创建提交并完成当前操作。');
    const ignored = await this.git.runBuffer(['ls-files','--others','--ignored','--exclude-standard','-z'],root);
    if (ignored.length) throw new Error('存在忽略文件，为防覆盖，请先移出仓库再 hard reset。');
    const names = (await this.git.runText(['ls-tree','-r','--name-only','-z',target],root)).split('\0').filter(Boolean);
    for (const p of names) await this.writable(root,p);
    for (const f of state.files.filter(f => f.untracked)) {
      if (names.some(p => p === f.path || p.startsWith(`${f.path}/`) || f.path.startsWith(`${p}/`))) throw new Error(`目标修订会覆盖未跟踪文件：${f.path}。请先搁置或移出。`);
    }
    const modules = await this.git.runText(['ls-files','--stage'],root);
    if (/^160000 /m.test(modules)) throw new Error('含子模块的仓库暂不支持 hard reset，请使用 Git 手动核验。');
  }
  async pushTag(root: string,state: GuiRepository,remote: string,tag: GuiRef,remove: boolean,options: GitRunOptions = {}): Promise<void> {
    this.remote(state,remote);
    if (tag.kind !== 'tag' || !tag.ref.startsWith('refs/tags/') || !state.refs.some(r => r.ref === tag.ref && r.objectId === tag.objectId)) throw new Error('标签不属于当前快照。');
    await this.git.runText(['push',remote,remove ? `:${tag.ref}` : `${tag.ref}:${tag.ref}`],root,options);
  }
  async push(root: string, state: GuiRepository, remote: string, branch: string, options: GitRunOptions = {}): Promise<void> {
    if (!state.headRef || !state.head) throw new Error('请先签出并提交本地分支。');
    this.remote(state,remote);
    await this.branchName(root,branch);
    await this.git.runText(['push','--set-upstream',remote,`${state.headRef}:refs/heads/${branch}`],root,options);
  }
  async diff(root: string, file: GuiFile, staged = false, ref?: string): Promise<string> {
    if (file.untracked && !ref) {
      const bytes = await fs.readFile(await this.writable(root,file.path));
      if (bytes.length > 1024 * 1024 || bytes.includes(0)) return '二进制或大文件：请使用文件编辑器查看。';
      return new TextDecoder('utf-8',{fatal:true}).decode(bytes);
    }
    return this.git.runText(['diff','--no-ext-diff','--no-textconv','--no-color',...(staged ? ['--cached'] : []),
      ...(ref ? [await this.resolve(root,ref)] : []),'--',...([file.oldPath,file.path].filter(Boolean) as string[]).map(pathspec)],root,{maxBytes:4*1024*1024});
  }
}
