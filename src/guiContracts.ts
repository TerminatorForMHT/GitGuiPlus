export const guiActions = [
  'refresh', 'checkout', 'checkoutRebase', 'createBranch', 'renameBranch', 'deleteBranch', 'tracking',
  'compare', 'worktreeDiff', 'favorite', 'stage', 'unstage', 'diff', 'discard', 'commit', 'commitPush',
  'fetch', 'pullMerge', 'pullRebase', 'push', 'merge', 'rebase', 'continue', 'abort',
  'createTag', 'deleteTag', 'pushTag', 'deleteRemoteTag', 'reset', 'remotes', 'clone', 'revision', 'history', 'selectionHistory', 'blame',
  'currentRevision', 'fileRevisionDiff', 'fileRefDiff', 'shelfSave', 'shelfRestore', 'shelfRename', 'shelfDelete', 'shelfPreview',
  'stashSave', 'stashApply', 'stashPop', 'stashDrop', 'stashPreview',
  'githubAccounts', 'githubClone', 'githubShare',
] as const;
export type GuiAction = typeof guiActions[number];
export interface GuiRequest {
  type: 'guiRequest'; version: 1; sessionId: string; requestId: string;
  action: GuiAction; repositoryId?: string; snapshotId?: string; ref?: string; paths?: string[];
  message?: string; amend?: boolean; mode?: 'selected' | 'staged'; entryId?: string;
}
export interface GuiFile { path: string; oldPath?: string; index: string; worktree: string; untracked: boolean; conflict: boolean }
export interface GuiRef { ref: string; name: string; objectId: string; kind: 'local' | 'remote' | 'tag'; current: boolean; upstream: string; occupied: boolean }
export interface GuiRemote { name: string; fetchUrl: string; pushUrl: string }
export interface SavedEntry { id: string; name: string; date: string; paths?: string[] }
export interface GuiRepository {
  id: string; name: string; head: string | null; headRef: string | null; snapshotId: string;
  refs: GuiRef[]; files: GuiFile[]; remotes: GuiRemote[]; ahead: number; behind: number;
  operation: 'merge' | 'rebase' | 'cherry-pick' | 'unknown'; shelves: SavedEntry[]; stashes: SavedEntry[];
  favorites: string[]; recent: string[];
}
export interface GuiState { sessionId: string; repositories: GuiRepository[]; busy: boolean }
export function isGuiRequest(value: unknown): value is GuiRequest {
  if (!value || typeof value !== 'object') return false;
  const v = value as Record<string, unknown>;
  const keys = ['type','version','sessionId','requestId','action','repositoryId','snapshotId','ref','paths','message','amend','mode','entryId'];
  if (Object.keys(v).some(k => !keys.includes(k)) || v.type !== 'guiRequest' || v.version !== 1
    || !guiActions.includes(v.action as GuiAction)) return false;
  for (const k of ['sessionId','requestId']) if (typeof v[k] !== 'string' || !v[k] || (v[k] as string).length > 128) return false;
  for (const k of ['repositoryId','snapshotId','ref','entryId']) if (v[k] !== undefined
    && (typeof v[k] !== 'string' || !(v[k] as string).length || (v[k] as string).length > 4096 || (v[k] as string).includes('\0'))) return false;
  if (v.paths !== undefined && (!Array.isArray(v.paths) || v.paths.length > 10000
    || v.paths.some(p => typeof p !== 'string' || !p || p.length > 4096 || p.includes('\0')))) return false;
  if (v.message !== undefined && (typeof v.message !== 'string' || v.message.length > 65536 || v.message.includes('\0'))) return false;
  return (v.amend === undefined || typeof v.amend === 'boolean')
    && (v.mode === undefined || v.mode === 'selected' || v.mode === 'staged');
}
