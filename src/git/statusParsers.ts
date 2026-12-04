import type { GuiFile, GuiRef } from '../guiContracts';
const decoder = new TextDecoder('utf-8', { fatal: true });
export function parseStatus(data: Buffer): GuiFile[] {
  if (data.length && data[data.length - 1] !== 0) throw new Error('Git 状态输出缺少终止符。');
  const records = decoder.decode(data).split('\0');
  const files: GuiFile[] = [];
  for (let i = 0; i < records.length; i++) {
    const row = records[i];
    if (!row) continue;
    if (row.length < 4 || row[2] !== ' ') throw new Error('Git 状态记录无效。');
    const index = row[0], worktree = row[1], code = row.slice(0, 2);
    const file: GuiFile = { path: row.slice(3), index, worktree, untracked: code === '??',
      conflict: ['DD','AU','UD','UA','DU','AA','UU'].includes(code) };
    if (index === 'R' || index === 'C' || worktree === 'R' || worktree === 'C') {
      const old = records[++i];
      if (!old) throw new Error('重命名路径不完整。');
      file.oldPath = old;
    }
    files.push(file);
  }
  return files;
}
export function parseRefs(data: Buffer, occupied: Set<string>): GuiRef[] {
  return decoder.decode(data).split('\n').filter(Boolean).flatMap(row => {
    const [ref, objectId, head, symref, upstream] = row.replace(/\r$/, '').split('\0');
    if (!ref || !/^[a-f0-9]{40,64}$/i.test(objectId) || upstream === undefined) throw new Error('Git 引用输出无效。');
    if (symref) return [];
    const kind = ref.startsWith('refs/heads/') ? 'local' : ref.startsWith('refs/remotes/') ? 'remote' : 'tag';
    return [{ ref, objectId, kind, name: ref.replace(/^refs\/(heads|remotes|tags)\//, ''),
      current: head === '*', upstream, occupied: occupied.has(ref) && head !== '*' }];
  });
}
export function safePath(value: string): string {
  if (!value || value.includes('\0') || value.startsWith('/') || /^[A-Za-z]:/.test(value)
    || value.split(/[\\/]/).some(p => p === '..' || p.toLowerCase() === '.git')) throw new Error('路径必须位于仓库内且不能指向 Git 元数据。');
  return value;
}
export const pathspec = (value: string): string => `:(literal)${safePath(value)}`;
export function safeRemoteUrl(value: string): string {
  if (!value || /[\x00-\x20]/.test(value) || value.startsWith('-')) throw new Error('远程地址无效。');
  if (/^https?:\/\//i.test(value)) {
    const url = new URL(value);
    if (url.username || url.password) throw new Error('远程 URL 不得包含账户或凭据。');
    if (url.protocol !== 'https:') throw new Error('HTTP 远程必须使用 HTTPS。');
  } else if (!/^(?:ssh:\/\/|git@|\/|[A-Za-z]:[\\/]|\.\.?\/)/.test(value)) {
    throw new Error('仅支持 HTTPS、SSH 或明确的本地仓库路径。');
  }
  return value;
}
export function redactUrl(value: string): string {
  return value.replace(/(https?:\/\/)[^/@\s]+@/gi, '$1[凭据]@');
}
