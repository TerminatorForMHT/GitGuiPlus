import * as path from 'node:path';
import { createHash } from 'node:crypto';
import * as vscode from 'vscode';
import type { Repository } from './contracts';
import type { GitRepositoryService } from './git/repository';

export function hostPath(uri: vscode.Uri): string {
  if (uri.scheme !== 'file' && uri.scheme !== 'vscode-remote') throw new Error('当前资源为虚拟文件系统，不支持 Git CLI。');
  if (uri.scheme === 'vscode-remote') {
    const authorities = vscode.workspace.workspaceFolders?.filter(f => f.uri.scheme === 'vscode-remote').map(f => f.uri.authority) ?? [];
    if (!vscode.env?.remoteName || new Set(authorities).size !== 1 || !authorities.includes(uri.authority)) throw new Error('远端资源与当前扩展宿主不匹配，请在远端安装并运行扩展。');
  }
  if (!path.isAbsolute(uri.fsPath)) throw new Error('工作区资源没有有效宿主路径。');
  return uri.fsPath;
}

export function hostUri(absolutePath: string): vscode.Uri {
  if (!path.isAbsolute(absolutePath)) throw new Error('宿主路径必须是绝对路径。');
  const folder = vscode.workspace.workspaceFolders?.find(f => f.uri.scheme === 'vscode-remote');
  if (folder) { hostPath(folder.uri); return folder.uri.with({path:vscode.Uri.file(absolutePath).path}); }
  return vscode.Uri.file(absolutePath);
}

export function repositoryUri(repo: Repository): vscode.Uri {
  return repo.rootUri ? vscode.Uri.parse(repo.rootUri) : vscode.Uri.file(repo.rootPath);
}

export function resourceUri(repo: Repository, relative = ''): vscode.Uri {
  if (relative.includes('\0')) throw new Error('文件路径无效。');
  const target = path.resolve(repo.rootPath, relative), rel = path.relative(repo.rootPath, target);
  if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) throw new Error('文件不属于当前仓库。');
  return vscode.Uri.joinPath(repositoryUri(repo), ...rel.split(path.sep).filter(Boolean));
}

export function relativeResource(repo: Repository, uri: vscode.Uri): string | undefined {
  const root = repositoryUri(repo);
  if (uri.scheme !== root.scheme || (uri.authority ?? '') !== (root.authority ?? '')) return undefined;
  const relative = path.relative(repo.rootPath, uri.fsPath);
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative) ? undefined : relative.split(path.sep).join('/');
}

export async function discoverWorkspace(git: GitRepositoryService): Promise<Repository[]> {
  const folders = vscode.workspace.workspaceFolders ?? [];
  const paths = folders.map(f => hostPath(f.uri));
  const repositories = await git.discover(paths);
  return repositories.map(repo => {
    const folder = folders.find(f => {
      const relative = path.relative(repo.rootPath, f.uri.fsPath);
      return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
    });
    const root = folder?.uri.scheme === 'vscode-remote'
      ? folder.uri.with({path:vscode.Uri.file(repo.rootPath).path}) : vscode.Uri.file(repo.rootPath);
    return {...repo,rootUri:root.toString(),id:root.scheme === 'file' ? repo.id : createHash('sha256').update(`${root.scheme}:${root.authority ?? ''}:${repo.id}`).digest('hex')};
  });
}
