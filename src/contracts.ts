import type { MergeModel } from './domain/merge';
export * from './guiContracts';

export type StageNumber = 1 | 2 | 3;

export interface IndexStage {
  stage: StageNumber;
  mode: string;
  objectId: string;
}

export interface Repository {
  id: string;
  name: string;
  rootPath: string;
  rootUri?: string;
  headRef: string | null;
  headCommit: string | null;
  conflictCount: number;
}

export interface Branch {
  repositoryId: string;
  ref: string;
  name: string;
  objectId: string;
  kind: 'local' | 'remote';
  current: boolean;
}

export type GitOperationKind = 'merge' | 'rebase' | 'cherry-pick' | 'unknown';

export interface GitOperation {
  kind: GitOperationKind;
  label: string;
}

export interface ConflictFile {
  repositoryId: string;
  path: string;
  stages: Partial<Record<StageNumber, IndexStage>>;
  supported: boolean;
  reason?: string;
}

export interface TextVersion {
  objectId: string;
  mode: string;
  content: string;
}

export interface MergeFileEntry {
  path: string;
  supported: boolean;
  reason?: string;
}

export interface MergeSnapshot {
  sessionId: string;
  snapshotId: string;
  repositoryName: string;
  operation: GitOperation;
  files: MergeFileEntry[];
  activeFile: string;
  head: string | null;
  supported: boolean;
  reason?: string;
  base: TextVersion | null;
  left: TextVersion | null;
  right: TextVersion | null;
  eol: 'LF' | 'CRLF' | 'mixed' | 'none';
  bom: boolean;
  finalNewline: boolean;
  mergeModel?: MergeModel;
  autoApply?: boolean;
}

export interface CompareRef {
  label: string;
  objectId: string;
}

export type ChangeStatus = 'A' | 'D' | 'M' | 'R' | 'T' | 'U';

export interface CompareFile {
  path: string;
  oldPath?: string;
  status: ChangeStatus;
}

export interface CommitSummary {
  hash: string;
  abbreviatedHash: string;
  subject: string;
  author: string;
  date: string;
  side: 'current' | 'target';
}

export interface CompareSnapshot {
  sessionId: string;
  snapshotId: string;
  repositoryName: string;
  current: CompareRef;
  target: CompareRef;
  ahead: number;
  behind: number;
  files: CompareFile[];
  commits: CommitSummary[];
}

export interface DiffResult {
  path: string;
  oldPath?: string;
  patch: string;
  binary: boolean;
  truncated: boolean;
}

export type HostToWebviewMessage =
  | { type: 'mergeSnapshot'; payload: MergeSnapshot }
  | { type: 'compareSnapshot'; payload: CompareSnapshot }
  | { type: 'diffResult'; requestId: string; payload: DiffResult }
  | { type: 'fullDiffResult'; requestId: string; sessionId: string; snapshotId: string; path: string; oldPath?: string; before: string; after: string; title: string }
  | { type: 'mergeSaved'; sessionId: string; requestId: string; status: 'applied' | 'written-not-staged'; message: string }
  | { type: 'mergeDraftRestored'; sessionId: string; checkpoint: unknown }
  | { type: 'mergeDraftStale'; sessionId: string; result: string; warning?: string }
  | { type: 'mergeSaveCancelled'; sessionId: string; requestId: string }
  | { type: 'operationError'; requestId?: string; message: string };

export type WebviewToHostMessage =
  | { type: 'ready'; kind: 'merge' | 'compare' }
  | { type: 'selectConflictFile'; sessionId: string; path: string }
  | { type: 'retainMergeDraft'; sessionId: string; snapshotId: string; checkpoint: unknown }
  | { type: 'discardMergeDraft'; sessionId: string; snapshotId: string }
  | { type: 'copyMergeResult'; sessionId: string; result: string }
  | { type: 'showMergeScm'; sessionId: string }
  | { type: 'applyMergeResult'; sessionId: string; snapshotId: string; requestId: string; result: string; resolvedBlockIds: string[] }
  | {
      type: 'requestDiff' | 'openFullDiff';
      sessionId: string;
      snapshotId: string;
      path: string;
      oldPath?: string;
      requestId: string;
    };

export function isWebviewToHostMessage(value: unknown): value is WebviewToHostMessage {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const message = value as Record<string, unknown>;
  if (message.type === 'ready') {
    return message.kind === 'merge' || message.kind === 'compare';
  }
  if (message.type === 'selectConflictFile') {
    return typeof message.sessionId === 'string' && typeof message.path === 'string';
  }
  if (message.type === 'showMergeScm') return typeof message.sessionId === 'string';
  if (message.type === 'copyMergeResult') return typeof message.sessionId === 'string'
    && typeof message.result === 'string' && message.result.length <= 4 * 1024 * 1024;
  if (message.type === 'discardMergeDraft') return typeof message.sessionId === 'string' && typeof message.snapshotId === 'string';
  if (message.type === 'retainMergeDraft') {
    return typeof message.sessionId === 'string' && typeof message.snapshotId === 'string'
      && !!message.checkpoint && typeof message.checkpoint === 'object';
  }
  if (message.type === 'applyMergeResult') {
    return typeof message.sessionId === 'string' && typeof message.snapshotId === 'string'
      && typeof message.requestId === 'string' && message.requestId.length > 0
      && typeof message.result === 'string' && message.result.length <= 4 * 1024 * 1024
      && Array.isArray(message.resolvedBlockIds) && message.resolvedBlockIds.length <= 10000
      && message.resolvedBlockIds.every(id => typeof id === 'string');
  }
  if (message.type === 'requestDiff' || message.type === 'openFullDiff') {
    return (
      typeof message.sessionId === 'string' &&
      typeof message.snapshotId === 'string' &&
      typeof message.path === 'string' &&
      typeof message.requestId === 'string' &&
      (message.oldPath === undefined || typeof message.oldPath === 'string')
    );
  }
  return false;
}
