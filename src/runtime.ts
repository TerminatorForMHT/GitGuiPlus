import * as vscode from 'vscode';
import { GitCli } from './git/cli';
import { promises as fs } from 'node:fs';
import { hostPath } from './workspace';

export class GitRuntime {
  private executable = 'git';
  private source = '宿主 PATH';
  private failure: Error | undefined;
  private validating: Promise<void> | undefined;
  readonly cli = new GitCli(() => {
    if (this.failure) throw this.failure;
    if (this.validating) throw new Error('Git 配置正在验证，请稍后重试。');
    return this.executable;
  });
  builtin: any;

  async refresh(): Promise<void> {
    if (this.validating) return this.validating;
    const task = this.resolve();
    this.validating = task;
    try { await task; } finally { if (this.validating === task) this.validating = undefined; }
  }
  private async resolve(): Promise<void> {
    this.failure = undefined;
    try {
      const extension = vscode.extensions?.getExtension<{getAPI(version:number):any}>('vscode.git');
      try { this.builtin = extension ? (await extension.activate()).getAPI(1) : undefined; }
      catch { this.builtin = undefined; }
      const configured = vscode.workspace.getConfiguration?.('git').get<string | string[]>('path');
      const candidates = typeof configured === 'string' ? [configured] : Array.isArray(configured) ? configured : [];
      if (this.builtin?.git?.path) { this.executable = this.builtin.git.path; this.source = '内置 Git API'; }
      else if (candidates.length) {
        this.source = 'git.path';
        let last: unknown;
        for (const executable of candidates) {
          this.executable = executable;
          try { await new GitCli(executable).runText(['--version'],process.cwd()); return; }
          catch (error) { last = error; }
        }
        throw last;
      } else { this.executable = 'git'; this.source = '宿主 PATH'; }
      await new GitCli(this.executable).runText(['--version'],process.cwd());
    } catch (error) {
      this.failure = error instanceof Error ? error : new Error('Git 运行环境验证失败。');
    }
  }
  async diagnostics(): Promise<string> {
    const executable = this.executable === 'git' ? 'git' : '[宿主 Git 可执行路径已脱敏]';
    const cwd = await Promise.all((vscode.workspace.workspaceFolders ?? []).map(async folder => {
      try { const directory = await fs.stat(hostPath(folder.uri)); return {scheme:folder.uri.scheme,status:directory.isDirectory() ? '目录检查通过' : '不是目录',code:directory.isDirectory() ? undefined : 'ENOTDIR'}; }
      catch (error) { return {scheme:folder.uri.scheme,status:'宿主资源或目录检查失败',code:(error as NodeJS.ErrnoException).code ?? 'UNSUPPORTED_RESOURCE'}; }
    }));
    return JSON.stringify({host:vscode.env?.remoteName ? '远端工作区宿主' : '本地工作区宿主',
      schemes:[...new Set(vscode.workspace.workspaceFolders?.map(f => f.uri.scheme) ?? [])],
      gitSource:this.source,executable,cwd,errorCode:(this.failure as NodeJS.ErrnoException)?.code,
      status:this.failure ? 'Git 启动验证失败，请参照错误码检查宿主配置。' : 'Git 启动验证通过'},null,2);
  }
}
