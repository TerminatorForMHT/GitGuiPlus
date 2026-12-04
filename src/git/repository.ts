import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as nodePath from 'node:path';
import type {
  Branch,
  CommitSummary,
  CompareFile,
  CompareSnapshot,
  ConflictFile,
  DiffResult,
  GitOperation,
  IndexStage,
  MergeFileEntry,
  MergeSnapshot,
  Repository,
  TextVersion,
} from '../contracts';
import { GitCli, GitCliError } from './cli';
import {
  parseBranches,
  parseCommitLog,
  parseLsTree,
  parseNameStatus,
  parseRevListCounts,
  parseUnmergedIndex,
} from './parsers';

const MAX_DIFF_BYTES = 1024 * 1024;
const COMMIT_LOG_FORMAT = '%H%x00%h%x00%s%x00%an%x00%aI';

function stripLineEnding(value: string): string {
  if (value.endsWith('\r\n')) {
    return value.slice(0, -2);
  }
  if (value.endsWith('\n') || value.endsWith('\r')) {
    return value.slice(0, -1);
  }
  return value;
}

function stableDigest(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value), 'utf8').digest('hex');
}

function isExpectedGitFailure(error: unknown): boolean {
  return error instanceof GitCliError && error.exitCode !== null;
}

function literalPathspec(filePath: string): string {
  if (!filePath || filePath.includes('\0')) {
    throw new Error('Git 文件路径无效。');
  }
  return `:(literal)${filePath}`;
}

function assertObjectId(objectId: string, message: string): void {
  if (!/^[0-9a-fA-F]{40,64}$/.test(objectId)) {
    throw new Error(message);
  }
}

interface DecodedStage {
  version: TextVersion;
  bom: boolean;
}

class UnsupportedMergeContentError extends Error {}

function decodeStage(stage: IndexStage, data: Buffer): DecodedStage {
  if (data.includes(0)) {
    throw new UnsupportedMergeContentError('文件包含 NUL 字节，属于二进制内容，暂不支持在线合并。');
  }

  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    throw new UnsupportedMergeContentError('文件不是可无损解码的 UTF-8 文本，暂不支持在线合并。');
  }

  return {
    version: { objectId: stage.objectId, mode: stage.mode, content },
    bom: data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf,
  };
}

function detectEol(content: string): 'LF' | 'CRLF' | 'mixed' | 'none' {
  let lf = 0;
  let crlf = 0;
  let cr = 0;
  for (let index = 0; index < content.length; index += 1) {
    if (content[index] === '\r') {
      if (content[index + 1] === '\n') {
        crlf += 1;
        index += 1;
      } else {
        cr += 1;
      }
    } else if (content[index] === '\n') {
      lf += 1;
    }
  }
  const kinds = Number(lf > 0) + Number(crlf > 0) + Number(cr > 0);
  if (kinds === 0) {
    return 'none';
  }
  if (kinds > 1 || cr > 0) {
    return 'mixed';
  }
  return crlf > 0 ? 'CRLF' : 'LF';
}

function hasFinalNewline(content: string): boolean {
  return content.endsWith('\n') || content.endsWith('\r');
}

export class GitRepositoryService {
  private readonly git: GitCli;

  constructor(git?: GitCli) {
    this.git = git ?? new GitCli();
  }

  async discover(workspaceFolders: readonly string[]): Promise<Repository[]> {
    const roots = await Promise.all(workspaceFolders.map(async (folder) => {
      try {
        const output = await this.git.runText(['rev-parse', '--show-toplevel'], folder);
        const root = stripLineEnding(output);
        if (!root) {
          return null;
        }
        return nodePath.isAbsolute(root) ? nodePath.normalize(root) : nodePath.resolve(folder, root);
      } catch (error) {
        if (isExpectedGitFailure(error)) {
          return null;
        }
        throw error;
      }
    }));

    const repositories: Repository[] = [];
    const seen = new Set<string>();
    for (const rootPath of roots) {
      if (!rootPath) {
        continue;
      }
      const key = process.platform === 'win32' ? rootPath.toLowerCase() : rootPath;
      if (seen.has(key)) {
        continue;
      }
      seen.add(key);
      repositories.push(await this.repositoryFromRoot(rootPath, key));
    }
    return repositories;
  }

  private async repositoryFromRoot(rootPath: string, repositoryKey: string): Promise<Repository> {
    const id = createHash('sha256').update(repositoryKey, 'utf8').digest('hex');
    const repository: Repository = {
      id,
      name: nodePath.basename(rootPath) || rootPath,
      rootPath,
      headRef: null,
      headCommit: null,
      conflictCount: 0,
    };

    const [headRef, headCommit] = await Promise.all([
      this.readOptionalLine(['symbolic-ref', '--quiet', 'HEAD'], rootPath),
      this.readOptionalLine(['rev-parse', '--verify', 'HEAD'], rootPath),
    ]);
    repository.headRef = headRef;
    repository.headCommit = headCommit;
    const conflicts = await this.getConflicts(repository);
    repository.conflictCount = conflicts.length;
    return repository;
  }

  private async readOptionalLine(args: string[], cwd: string): Promise<string | null> {
    try {
      return stripLineEnding(await this.git.runText(args, cwd)) || null;
    } catch (error) {
      if (isExpectedGitFailure(error)) {
        return null;
      }
      throw error;
    }
  }

  async getBranches(repository: Repository): Promise<Branch[]> {
    const output = await this.git.runBuffer([
      'for-each-ref',
      '--format=%(refname)%00%(objectname)%00%(HEAD)%00%(symref)',
      'refs/heads',
      'refs/remotes',
    ], repository.rootPath);
    return parseBranches(output, repository);
  }

  async getConflicts(repository: Repository): Promise<ConflictFile[]> {
    const output = await this.git.runBuffer(['ls-files', '-u', '-z'], repository.rootPath);
    return parseUnmergedIndex(output, repository.id);
  }

  async getOperation(repository: Repository): Promise<GitOperation> {
    const [rebaseMerge, rebaseApply, merge, cherryPick] = await Promise.all([
      this.gitPathExists(repository, 'rebase-merge'),
      this.gitPathExists(repository, 'rebase-apply'),
      this.gitPathExists(repository, 'MERGE_HEAD'),
      this.gitPathExists(repository, 'CHERRY_PICK_HEAD'),
    ]);

    if (rebaseMerge || rebaseApply) {
      return { kind: 'rebase', label: 'Rebase' };
    }
    if (merge) {
      return { kind: 'merge', label: 'Merge' };
    }
    if (cherryPick) {
      return { kind: 'cherry-pick', label: 'Cherry-pick' };
    }
    return { kind: 'unknown', label: 'Unknown' };
  }

  private async gitPathExists(repository: Repository, name: string): Promise<boolean> {
    const output = stripLineEnding(await this.git.runText(
      ['rev-parse', '--git-path', name],
      repository.rootPath,
    ));
    if (!output) {
      return false;
    }
    const absolutePath = nodePath.isAbsolute(output)
      ? nodePath.normalize(output)
      : nodePath.resolve(repository.rootPath, output);
    try {
      await fs.stat(absolutePath);
      return true;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return false;
      }
      throw error;
    }
  }

  async createMergeSnapshot(
    repository: Repository,
    conflicts: ConflictFile[],
    activePath: string,
    sessionId: string,
  ): Promise<MergeSnapshot> {
    const activeConflict = conflicts.find((conflict) => conflict.path === activePath);
    if (!activeConflict) {
      throw new Error('活动文件不在当前冲突列表中。');
    }

    const files: MergeFileEntry[] = conflicts.map((conflict) => ({
      path: conflict.path,
      supported: conflict.supported,
      ...(conflict.reason ? { reason: conflict.reason } : {}),
    }));
    let supported = activeConflict.supported;
    let reason = activeConflict.reason ?? (supported ? undefined : '该冲突类型暂不支持在线合并。');

    const [operation, head, workingTree] = await Promise.all([
      this.getOperation(repository),
      this.readOptionalLine(['rev-parse', '--verify', 'HEAD'], repository.rootPath),
      this.hashWorkingTreeFile(repository.rootPath, activePath),
    ]);

    let base: TextVersion | null = null;
    let left: TextVersion | null = null;
    let right: TextVersion | null = null;
    let bom = false;
    let eol: 'LF' | 'CRLF' | 'mixed' | 'none' = 'none';
    let finalNewline = false;

    if (supported) {
      try {
        const decoded = await Promise.all([
          activeConflict.stages[1],
          activeConflict.stages[2],
          activeConflict.stages[3],
        ].map(async (stage) => {
          if (!stage) {
            return null;
          }
          const data = await this.git.runBuffer(['cat-file', 'blob', stage.objectId], repository.rootPath);
          return decodeStage(stage, data);
        }));
        const [baseStage, leftStage, rightStage] = decoded;
        base = baseStage?.version ?? null;
        left = leftStage?.version ?? null;
        right = rightStage?.version ?? null;
        const preferred = leftStage ?? rightStage ?? baseStage;
        if (preferred) {
          bom = preferred.bom;
          eol = detectEol(preferred.version.content);
          finalNewline = hasFinalNewline(preferred.version.content);
        }
      } catch (error) {
        if (!(error instanceof UnsupportedMergeContentError)) {
          throw error;
        }
        supported = false;
        reason = error.message;
        const activeEntry = files.find((file) => file.path === activePath);
        if (activeEntry) {
          activeEntry.supported = false;
          activeEntry.reason = reason;
        }
      }
    }

    const snapshotId = stableDigest({
      repositoryId: repository.id,
      operation: operation.kind,
      head,
      activePath,
      stages: [activeConflict.stages[1], activeConflict.stages[2], activeConflict.stages[3]],
      workingTree,
    });

    return {
      sessionId,
      snapshotId,
      repositoryName: repository.name,
      operation,
      files,
      activeFile: activePath,
      head,
      supported,
      ...(reason ? { reason } : {}),
      base,
      left,
      right,
      eol,
      bom,
      finalNewline,
    };
  }

  private async hashWorkingTreeFile(
    rootPath: string,
    filePath: string,
  ): Promise<{ status: 'present' | 'missing'; hash: string }> {
    literalPathspec(filePath);
    if (nodePath.isAbsolute(filePath)) {
      throw new Error('工作区文件路径必须是仓库相对路径。');
    }
    const absolutePath = nodePath.resolve(rootPath, filePath);
    const relative = nodePath.relative(rootPath, absolutePath);
    if (relative === '..' || relative.startsWith(`..${nodePath.sep}`) || nodePath.isAbsolute(relative)) {
      throw new Error('工作区文件路径超出仓库范围。');
    }

    try {
      const data = await fs.readFile(absolutePath);
      return { status: 'present', hash: createHash('sha256').update(data).digest('hex') };
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        return { status: 'missing', hash: stableDigest({ status: 'missing', path: filePath }) };
      }
      throw error;
    }
  }

  async createCompareSnapshot(
    repository: Repository,
    target: Branch,
    sessionId: string,
  ): Promise<CompareSnapshot> {
    try {
      const inside = stripLineEnding(await this.git.runText(
        ['rev-parse', '--is-inside-work-tree'],
        repository.rootPath,
      ));
      if (inside !== 'true') {
        throw new Error('not a work tree');
      }
    } catch {
      throw new Error('目标路径不是 Git 工作仓库，无法创建比较快照。');
    }

    let currentObjectId: string | null;
    try {
      currentObjectId = stripLineEnding(await this.git.runText(
        ['rev-parse', '--verify', 'HEAD^{commit}'],
        repository.rootPath,
      ));
    } catch (error) {
      if (isExpectedGitFailure(error)) {
        throw new Error('当前仓库尚无 HEAD 提交，无法创建比较快照。');
      }
      throw error;
    }
    if (!currentObjectId) {
      throw new Error('当前仓库尚无 HEAD 提交，无法创建比较快照。');
    }

    assertObjectId(target.objectId, '目标分支没有有效的提交对象。');
    let targetObjectId: string;
    try {
      targetObjectId = stripLineEnding(await this.git.runText(
        ['rev-parse', '--verify', `${target.objectId}^{commit}`],
        repository.rootPath,
      ));
    } catch (error) {
      if (isExpectedGitFailure(error)) {
        throw new Error('目标分支不存在或没有有效提交，无法创建比较快照。');
      }
      throw error;
    }

    const currentRange = `${targetObjectId}..${currentObjectId}`;
    const targetRange = `${currentObjectId}..${targetObjectId}`;
    const [countsOutput, filesOutput, currentLog, targetLog] = await Promise.all([
      this.git.runText([
        'rev-list',
        '--left-right',
        '--count',
        `${currentObjectId}...${targetObjectId}`,
        '--',
      ], repository.rootPath),
      this.git.runBuffer([
        'diff',
        '--name-status',
        '-z',
        '-M',
        '--no-color',
        '--no-ext-diff',
        '--no-textconv',
        currentObjectId,
        targetObjectId,
        '--',
      ], repository.rootPath),
      this.readCompareCommits(repository.rootPath, currentRange),
      this.readCompareCommits(repository.rootPath, targetRange),
    ]);

    const counts = parseRevListCounts(countsOutput);
    const files = parseNameStatus(filesOutput);
    const commits: CommitSummary[] = [
      ...parseCommitLog(currentLog, 'current'),
      ...parseCommitLog(targetLog, 'target'),
    ];
    const currentLabel = repository.headRef?.startsWith('refs/heads/')
      ? repository.headRef.slice('refs/heads/'.length)
      : repository.headRef ?? 'HEAD';

    return {
      sessionId,
      snapshotId: stableDigest({
        repositoryId: repository.id,
        current: currentObjectId,
        target: targetObjectId,
      }),
      repositoryName: repository.name,
      current: { label: currentLabel, objectId: currentObjectId },
      target: { label: target.name, objectId: targetObjectId },
      ahead: counts.ahead,
      behind: counts.behind,
      files,
      commits,
    };
  }

  private readCompareCommits(rootPath: string, range: string): Promise<Buffer> {
    return this.git.runBuffer([
      'log',
      '--max-count=200',
      '--no-show-signature',
      `--format=${COMMIT_LOG_FORMAT}`,
      range,
      '--',
    ], rootPath);
  }

  async getFileDiff(
    repository: Repository,
    snapshot: CompareSnapshot,
    path: string,
    oldPath?: string,
  ): Promise<DiffResult> {
    const file: CompareFile | undefined = snapshot.files.find((candidate) => candidate.path === path);
    if (!file) {
      throw new Error('请求的文件不在当前比较快照中。');
    }
    if (file.oldPath !== oldPath) {
      throw new Error('重命名文件的 oldPath 与当前比较快照不匹配。');
    }
    assertObjectId(snapshot.current.objectId, '比较快照的当前提交无效。');
    assertObjectId(snapshot.target.objectId, '比较快照的目标提交无效。');

    const paths = file.status === 'R'
      ? [literalPathspec(oldPath as string), literalPathspec(path)]
      : [literalPathspec(path)];
    const output = await this.git.runBuffer([
      'diff',
      snapshot.current.objectId,
      snapshot.target.objectId,
      '-M',
      '--unified=3',
      '--no-color',
      '--no-ext-diff',
      '--no-textconv',
      '--',
      ...paths,
    ], repository.rootPath);

    const text = output.toString('utf8');
    const binary = output.includes(0) || /(?:^|\n)Binary files /.test(text);
    const truncated = output.length > MAX_DIFF_BYTES;
    const patch = truncated ? output.subarray(0, MAX_DIFF_BYTES).toString('utf8') : text;
    return {
      path,
      ...(oldPath !== undefined ? { oldPath } : {}),
      patch,
      binary,
      truncated,
    };
  }

  async readFileAtCommit(repository: Repository, commit: string, path: string): Promise<Buffer | null> {
    if (!commit || commit.startsWith('-') || commit.includes('\0')) {
      throw new Error('提交标识无效。');
    }
    const output = await this.git.runBuffer([
      'ls-tree',
      '-z',
      '--full-tree',
      commit,
      '--',
      literalPathspec(path),
    ], repository.rootPath);
    const entry = parseLsTree(output, path);
    if (!entry || entry.type !== 'blob') {
      return null;
    }
    return this.git.runBuffer(['cat-file', 'blob', entry.objectId], repository.rootPath);
  }
}
