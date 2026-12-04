import * as vscode from 'vscode';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { Repository } from '../contracts';
import { GitOperations } from '../git/operations';
import { withGithubCredentials } from './credentialsBridge';
import type { GitRunOptions } from '../git/cli';
import { hostPath, hostUri } from '../workspace';
export interface GithubRepository { name: string; full_name: string; clone_url: string; html_url: string; private: boolean }
export class GithubApi {
  constructor(private readonly token: string, private readonly request = fetch,private readonly signal?: AbortSignal) {}
  async call<T>(endpoint: string,method = 'GET',body?: unknown): Promise<T> {
    if (!endpoint.startsWith('/') || endpoint.startsWith('//')) throw new Error('GitHub API 路径无效。');
    const response = await this.request(`https://api.github.com${endpoint}`,{method,redirect:'error',
      headers:{Authorization:`Bearer ${this.token}`,Accept:'application/vnd.github+json','X-GitHub-Api-Version':'2022-11-28','User-Agent':'Git-GUI-Plus',...(body ? {'Content-Type':'application/json'} : {})},
      body: body ? JSON.stringify(body) : undefined, signal:this.signal ? AbortSignal.any([this.signal,AbortSignal.timeout(30000)]) : AbortSignal.timeout(30000)})
      .catch(() => {throw new Error(this.signal?.aborted ? 'GitHub 请求已取消；请检查远端实际状态。' : 'GitHub 网络请求失败或超时；请检查远端实际状态。');});
    if (!response.ok) throw new Error(`GitHub 请求失败（${response.status}）：${response.status === 401 ? '请重新登录' : response.status === 403 ? '权限不足或 API 限流' : response.status === 422 ? '名称已存在或参数无效' : '请检查网络和账户权限'}。`);
    return response.json() as Promise<T>;
  }
}
export async function input(title: string,value?: string): Promise<string> {
  const result = await vscode.window.showInputBox({title,value,ignoreFocusOut:true});
  if (result === undefined) throw new Error('操作已取消。');
  return result;
}
export async function confirm(title: string,detail: string): Promise<void> {
  if (await vscode.window.showWarningMessage(title,{modal:true,detail},'确认执行') !== '确认执行') throw new Error('操作已取消，未继续执行。');
}
export async function cloneDestination(defaultName: string): Promise<string> {
  const parent = await vscode.window.showOpenDialog({title:'选择克隆项目的父目录',canSelectFolders:true,canSelectFiles:false,canSelectMany:false});
  if (!parent?.[0]) throw new Error('克隆已取消。');
  const name = await input('新项目文件夹名称',defaultName);
  if (!name || name === '.' || name === '..' || /[\\/\0]/.test(name)) throw new Error('文件夹名称无效。');
  const target = path.join(hostPath(parent[0]),name);
  try { await fs.lstat(target); throw new Error('目标目录已存在，请使用新的空目录。'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
  return target;
}
export async function openCloned(target: string): Promise<void> {
  if (await vscode.window.showInformationMessage('克隆完成。','在新窗口打开') === '在新窗口打开') await vscode.commands.executeCommand('vscode.openFolder',hostUri(target),true);
}
export class GithubService {
  constructor(private readonly context: vscode.ExtensionContext,private readonly ops = new GitOperations(),private readonly request = fetch) {}
  private async session(): Promise<vscode.AuthenticationSession> {
    const accounts = await vscode.authentication.getAccounts('github');
    const preferred = this.context.globalState.get<string>('github.account');
    const selected = await vscode.window.showQuickPick([
      ...accounts.map(a => ({label:a.label,description:a.id === preferred ? '默认账户' : '',id:a.id})),
      {label:'添加 GitHub 账户…',description:'通过 VS Code 安全登录',id:''},
    ],{title:'选择 GitHub 账户（私仓及共享需要 repo 授权）',ignoreFocusOut:true});
    if (!selected) throw new Error('GitHub 操作已取消。');
    const account = accounts.find(a => a.id === selected.id);
    const session = await vscode.authentication.getSession('github',['repo'],account ? {createIfNone:true,account} : {forceNewSession:true});
    if (!session) throw new Error('GitHub 登录未完成。');
    await this.context.globalState.update('github.account',session.account.id);
    return session;
  }
  async accounts(): Promise<void> {
    const choice = await vscode.window.showQuickPick(['添加或选择默认账户','查看账户与授权状态','移除插件默认账户关联','在 VS Code 账户菜单管理全局登录'],{title:'管理 GitHub 账户'});
    if (!choice) return;
    if (choice === '添加或选择默认账户') { const s = await this.session(); await vscode.window.showInformationMessage(`已选择 GitHub 账户：${s.account.label}`); }
    else if (choice === '查看账户与授权状态') {
      const accounts = await vscode.authentication.getAccounts('github');
      const rows = await Promise.all(accounts.map(async account => {
        const session = await vscode.authentication.getSession('github',['repo'],{silent:true,account});
        return `${account.label}：${session ? '已授权 repo' : '未授权 repo（操作时需授权）'}${account.id === this.context.globalState.get('github.account') ? ' · 默认' : ''}`;
      }));
      await vscode.window.showInformationMessage(rows.join('\n') || '尚未关联 GitHub 账户。');
    }
    else if (choice === '移除插件默认账户关联') { await this.context.globalState.update('github.account',undefined); await vscode.window.showInformationMessage('已移除插件默认账户关联，其他插件登录状态不变。'); }
    else {
      const commands = await vscode.commands.getCommands(true);
      if (commands.includes('workbench.action.accountsMenu')) await vscode.commands.executeCommand('workbench.action.accountsMenu');
      else await vscode.window.showInformationMessage('请打开 VS Code 左下角“账户”菜单，选择 GitHub 账户退出登录。');
    }
  }
  private async credentials<T>(session: vscode.AuthenticationSession,operation: (args: string[],options: GitRunOptions) => Promise<T>,url: string): Promise<T> {
    return withGithubCredentials(session.accessToken,path.join(this.context.extensionPath,'dist','credentials-helper.js'),
      path.join(this.context.globalStorageUri.fsPath,'credentials'),operation,url);
  }
  async clone(options: GitRunOptions = {}): Promise<void> {
    const session = await this.session(), api = new GithubApi(session.accessToken,this.request,options.signal);
    const repos: GithubRepository[] = [];
    let page = 1, selected: GithubRepository | undefined;
    while (!selected) {
      const rows = await api.call<GithubRepository[]>(`/user/repos?per_page=100&page=${page}&sort=updated&affiliation=owner,collaborator,organization_member`);
      repos.push(...rows);
      const choice = await vscode.window.showQuickPick([
        ...repos.map(r => ({label:r.full_name,description:r.private ? '私有' : '公开',repo:r})),
        ...(rows.length === 100 ? [{label:'加载更多仓库…',description:'下一页',repo:undefined}] : []),
      ],{title:'在 GitHub 克隆仓库',matchOnDescription:true});
      if (!choice) throw new Error('克隆已取消。');
      selected = choice.repo; page++;
    }
    if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+\.git$/.test(selected.clone_url)) throw new Error('GitHub 克隆地址无效。');
    const target = await cloneDestination(selected.name);
    await confirm('从 GitHub 克隆仓库？',`${session.account.label}\n${selected.full_name}\n目标：${target}`);
    try {
      if (options.signal?.aborted) throw new Error('已取消。');
      await this.credentials(session,(args,auth) => this.ops.git.runText([...args,'clone','--progress','--',selected!.clone_url,target],path.dirname(target),{...options,env:{...options.env,...auth.env}}),selected.clone_url);
    } catch {
      const exists = await fs.lstat(target).then(() => true,() => false);
      throw new Error(`GitHub 克隆未完成。目标目录${exists ? '已存在，可能包含部分文件，已保留' : '尚未创建'}；请核验后重试，不覆盖或清理目录。`);
    }
    await openCloned(target);
  }
  async share(repo: Repository,options: GitRunOptions = {},dirty: () => Promise<void> = async () => {}): Promise<string> {
    const state = await this.ops.state(repo);
    if (!state.head || !state.headRef) throw new Error('请先在提交页完成初始提交并签出本地分支，再共享；不会自动暂存或提交文件。');
    const session = await this.session(), api = new GithubApi(session.accessToken,this.request,options.signal);
    const user = await api.call<{login:string}>('/user');
    const orgs: {login:string}[] = [];
    for (let page=1;page<=100;page++) {
      const rows = await api.call<{login:string}[]>(`/user/orgs?per_page=100&page=${page}`); orgs.push(...rows); if (rows.length < 100) break;
    }
    const owner = await vscode.window.showQuickPick([user.login,...orgs.map(o => o.login)],{title:'共享项目的所有者（组织权限由 GitHub 核验）'});
    if (!owner) throw new Error('共享已取消。');
    const name = await input('GitHub 仓库名称',repo.name);
    if (!/^[\w.-]+$/.test(name)) throw new Error('GitHub 仓库名称无效。');
    const description = await input('仓库描述（可留空）','');
    const visibility = await vscode.window.showQuickPick(['私有（默认）','公开'],{title:'仓库可见性'});
    if (!visibility) throw new Error('共享已取消。');
    const remoteName = await input('新增远程名称',state.remotes.some(r => r.name === 'origin') ? 'github' : 'origin');
    if (!/^[\w.-]+$/.test(remoteName) || remoteName.startsWith('-') || state.remotes.some(r => r.name === remoteName)) throw new Error('远程名称无效或已占用，不会覆盖。');
    await confirm('在 GitHub 创建仓库并推送当前分支？',`${session.account.label}\n${owner}/${name} · ${visibility}\n分支：${state.headRef}\n远程：${remoteName}\n只推送已有提交，未提交文件不会上传。`);
    await dirty(); await this.ops.assertSnapshot(repo,state.snapshotId);
    if (options.signal?.aborted) throw new Error('共享已取消，尚未创建远端。');
    let created: GithubRepository | undefined;
    let stage = '创建远端仓库';
    try {
      created = await api.call<GithubRepository>(owner === user.login ? '/user/repos' : `/orgs/${encodeURIComponent(owner)}/repos`,'POST',{name,description,private:visibility.startsWith('私有'),auto_init:false});
      const url = `https://github.com/${owner}/${name}.git`;
      stage = '添加本地远程';
      await dirty(); await this.ops.assertSnapshot(repo,state.snapshotId);
      if (options.signal?.aborted) throw new Error('已取消。');
      await this.ops.git.runText(['remote','add',remoteName,url],repo.rootPath,options);
      stage = '推送当前分支';
      const prepared = await this.ops.state(repo);
      if (prepared.head !== state.head || prepared.headRef !== state.headRef) throw new Error('本地提交已变化。');
      await dirty(); await this.ops.assertSnapshot(repo,prepared.snapshotId);
      await this.credentials(session,(args,auth) => this.ops.git.runText([...args,'push','--set-upstream',remoteName,`${state.headRef}:${state.headRef}`],repo.rootPath,{...options,env:{...options.env,...auth.env}}),url);
      return `https://github.com/${owner}/${name}`;
    } catch {
      throw new Error(`GitHub 共享在“${stage}”失败。${created ? `远端已创建：https://github.com/${owner}/${name}；保留远端和本地状态，不自动删除或重建。` : '请检查账户权限、名称和网络；若请求超时，请先检查 GitHub 是否已创建仓库。'}`);
    }
  }
}
