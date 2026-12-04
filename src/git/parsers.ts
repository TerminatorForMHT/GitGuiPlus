import type {
  Branch,
  ChangeStatus,
  CommitSummary,
  CompareFile,
  ConflictFile,
  IndexStage,
  Repository,
  StageNumber,
} from '../contracts';

const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function decodeUtf8(data: Buffer, description: string): string {
  try {
    return utf8Decoder.decode(data);
  } catch {
    throw new Error(`Git 输出包含无法无损解码的${description}。`);
  }
}

function conflictSupport(stages: Partial<Record<StageNumber, IndexStage>>): {
  supported: boolean;
  reason?: string;
} {
  const presentStages = [stages[1], stages[2], stages[3]].filter(
    (stage): stage is IndexStage => stage !== undefined,
  );

  if (presentStages.some((stage) => stage.mode === '120000')) {
    return { supported: false, reason: '符号链接冲突暂不支持。' };
  }
  if (presentStages.some((stage) => stage.mode === '160000')) {
    return { supported: false, reason: '子模块冲突暂不支持。' };
  }
  if (!stages[2] || !stages[3]) {
    return { supported: false, reason: '单侧删除/修改冲突暂不支持，请使用系统 Git 工具处理。' };
  }
  if (presentStages.some((stage) => stage.mode !== '100644' && stage.mode !== '100755')) {
    return { supported: false, reason: '该索引文件类型暂不支持在线合并。' };
  }
  return { supported: true };
}

export function parseUnmergedIndex(data: Buffer, repositoryId: string): ConflictFile[] {
  const byPath = new Map<string, ConflictFile>();
  let offset = 0;

  while (offset < data.length) {
    const nul = data.indexOf(0, offset);
    if (nul < 0) {
      throw new Error('Git 未合并索引输出缺少 NUL 记录终止符。');
    }
    const record = data.subarray(offset, nul);
    offset = nul + 1;
    if (record.length === 0) {
      continue;
    }

    const tab = record.indexOf(9);
    if (tab < 0) {
      throw new Error('Git 未合并索引记录格式无效。');
    }
    const metadata = record.subarray(0, tab).toString('ascii');
    const match = /^(\d{6}) ([0-9a-fA-F]{40,64}) ([123])$/.exec(metadata);
    if (!match) {
      throw new Error('Git 未合并索引记录格式无效。');
    }

    const filePath = decodeUtf8(record.subarray(tab + 1), '冲突路径');
    const stageNumber = Number(match[3]) as StageNumber;
    const stage: IndexStage = {
      stage: stageNumber,
      mode: match[1],
      objectId: match[2],
    };

    let conflict = byPath.get(filePath);
    if (!conflict) {
      conflict = { repositoryId, path: filePath, stages: {}, supported: true };
      byPath.set(filePath, conflict);
    }
    conflict.stages[stageNumber] = stage;
  }

  return Array.from(byPath.values(), (conflict) => {
    const support = conflictSupport(conflict.stages);
    return {
      ...conflict,
      supported: support.supported,
      ...(support.reason ? { reason: support.reason } : {}),
    };
  });
}

function compareStatus(status: string): ChangeStatus {
  const kind = status[0];
  if (kind === 'A' || kind === 'D' || kind === 'M' || kind === 'R' || kind === 'T' || kind === 'U') {
    return kind;
  }
  throw new Error('Git 差异包含当前版本不支持的状态类型。');
}

export function parseNameStatus(data: Buffer): CompareFile[] {
  const files: CompareFile[] = [];
  let offset = 0;

  function nextToken(): Buffer {
    if (offset >= data.length) {
      throw new Error('Git name-status 输出记录不完整。');
    }
    const nul = data.indexOf(0, offset);
    if (nul < 0) {
      throw new Error('Git name-status 输出缺少 NUL 记录终止符。');
    }
    const token = data.subarray(offset, nul);
    offset = nul + 1;
    return token;
  }

  while (offset < data.length) {
    const status = nextToken().toString('ascii');
    if (!status) {
      continue;
    }
    const kind = compareStatus(status);
    if (kind === 'R') {
      const oldPath = decodeUtf8(nextToken(), '原文件路径');
      const filePath = decodeUtf8(nextToken(), '文件路径');
      files.push({ path: filePath, oldPath, status: 'R' });
    } else {
      const filePath = decodeUtf8(nextToken(), '文件路径');
      files.push({ path: filePath, status: kind });
    }
  }

  return files;
}

export function parseBranches(data: Buffer, repository: Repository): Branch[] {
  const text = decodeUtf8(data, '分支信息');
  const branches: Branch[] = [];

  for (const rawLine of text.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line) {
      continue;
    }
    const fields = line.split('\0');
    if (fields.length !== 4) {
      throw new Error('Git 分支输出记录格式无效。');
    }
    const [ref, objectId, head, symbolicTarget] = fields;
    if (symbolicTarget) {
      continue;
    }

    const localPrefix = 'refs/heads/';
    const remotePrefix = 'refs/remotes/';
    const local = ref.startsWith(localPrefix);
    const remote = ref.startsWith(remotePrefix);
    if (!local && !remote) {
      continue;
    }
    const name = ref.slice(local ? localPrefix.length : remotePrefix.length);
    branches.push({
      repositoryId: repository.id,
      ref,
      name,
      objectId,
      kind: local ? 'local' : 'remote',
      current: head === '*' || (local && (repository.headRef === ref || repository.headRef === name)),
    });
  }

  return branches;
}

export function parseRevListCounts(text: string): { ahead: number; behind: number } {
  const match = /^\s*(\d+)\s+(\d+)\s*$/.exec(text);
  if (!match) {
    throw new Error('Git rev-list 计数输出格式无效。');
  }
  return { ahead: Number(match[1]), behind: Number(match[2]) };
}

export function parseCommitLog(data: Buffer, side: 'current' | 'target'): CommitSummary[] {
  const text = decodeUtf8(data, '提交日志');
  const commits: CommitSummary[] = [];

  for (const rawLine of text.split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    if (!line) {
      continue;
    }
    const fields = line.split('\0');
    if (fields.length !== 5) {
      throw new Error('Git 提交日志输出记录格式无效。');
    }
    const [hash, abbreviatedHash, subject, author, date] = fields;
    commits.push({ hash, abbreviatedHash, subject, author, date, side });
  }

  return commits;
}

export interface LsTreeEntry {
  objectId: string;
  type: string;
}

export function parseLsTree(data: Buffer, expectedPath: string): LsTreeEntry | null {
  let offset = 0;
  while (offset < data.length) {
    const nul = data.indexOf(0, offset);
    if (nul < 0) {
      throw new Error('Git ls-tree 输出缺少 NUL 记录终止符。');
    }
    const record = data.subarray(offset, nul);
    offset = nul + 1;
    if (record.length === 0) {
      continue;
    }
    const tab = record.indexOf(9);
    if (tab < 0) {
      throw new Error('Git ls-tree 输出记录格式无效。');
    }
    const metadata = record.subarray(0, tab).toString('ascii');
    const match = /^\d{6} (\S+) ([0-9a-fA-F]{40,64})$/.exec(metadata);
    if (!match) {
      throw new Error('Git ls-tree 输出记录格式无效。');
    }
    const filePath = decodeUtf8(record.subarray(tab + 1), '文件路径');
    if (filePath === expectedPath) {
      return { type: match[1], objectId: match[2] };
    }
  }
  return null;
}
