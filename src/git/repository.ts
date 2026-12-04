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

export interface MergeWriteOptions {
  isDirty: () => boolean;
  writeFile: (path: string, content: Uint8Array) => Promise<void>;
}

export interface MergeWriteResult {
  status: 'applied' | 'written-not-staged';
  message: string;
}

export class GitRepositoryService {
  private readonly git: GitCli;
  private readonly writes = new Map<string, Promise<unknown>>();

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

    const [operation, head, workingTree, operationIdentity, indexIdentity] = await Promise.all([
      this.getOperation(repository),
      this.readOptionalLine(['rev-parse', '--verify', 'HEAD'], repository.rootPath),
      this.hashWorkingTreeFile(repository.rootPath, activePath),
      this.operationIdentity(repository),
      this.git.runBuffer(['ls-files', '--stage', '-z'], repository.rootPath),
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

    // Git Stage 可能已规范化行尾；写回元数据以当前磁盘文件为准。
    if (workingTree.metadata) {
      ({ bom, eol, finalNewline } = workingTree.metadata);
    } else if (workingTree.reason && supported) {
      supported = false; reason = workingTree.reason;
      const activeEntry = files.find(file => file.path === activePath);
      if (activeEntry) { activeEntry.supported = false; activeEntry.reason = reason; }
    }

    const snapshotId = stableDigest({
      repositoryId: repository.id,
      operation: operation.kind,
      operationIdentity,
      indexIdentity: createHash('sha256').update(indexIdentity).digest('hex'),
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

  private async operationIdentity(repository: Repository): Promise<string> {
    const names = ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'REBASE_HEAD', 'ORIG_HEAD',
      'rebase-merge/head-name', 'rebase-merge/onto', 'rebase-merge/orig-head', 'rebase-merge/msgnum',
      'rebase-apply/head-name', 'rebase-apply/onto', 'rebase-apply/orig-head', 'rebase-apply/next'];
    const values = await Promise.all(names.map(async name => {
      const output = stripLineEnding(await this.git.runText(['rev-parse', '--git-path', name], repository.rootPath));
      try { return [name, (await fs.readFile(nodePath.resolve(repository.rootPath, output))).toString('hex')]; }
      catch (error) {
        if (['ENOENT', 'ENOTDIR'].includes((error as NodeJS.ErrnoException).code ?? '')) return [name, null];
        throw error;
      }
    }));
    return stableDigest(values);
  }

  private async safeWritePath(repository: Repository, path: string): Promise<string> {
    literalPathspec(path);
    if (nodePath.isAbsolute(path) || path.split(/[\\/]/).some(p => p === '..' || p === '.git')) {
      throw new Error('写入路径必须位于仓库普通文件中。');
    }
    const absolute = nodePath.resolve(repository.rootPath, path);
    const relative = nodePath.relative(repository.rootPath, absolute);
    if (!relative || relative.startsWith(`..${nodePath.sep}`) || relative === '..' || nodePath.isAbsolute(relative)) {
      throw new Error('写入路径超出仓库范围。');
    }
    const parts = relative.split(nodePath.sep);
    let current = repository.rootPath;
    for (let i = 0; i < parts.length; i++) {
      current = nodePath.join(current, parts[i]);
      const stat = await fs.lstat(current);
      if (stat.isSymbolicLink() || (i === parts.length - 1 ? !stat.isFile() || stat.nlink > 1 : !stat.isDirectory())) {
        throw new Error('不允许写入符号链接、硬链接或非普通文件。');
      }
    }
    return absolute;
  }

  async saveMergeResult(
    repository: Repository, snapshot: MergeSnapshot, result: string, options: MergeWriteOptions,
  ): Promise<MergeWriteResult> {
    if (this.writes.has(repository.rootPath)) throw new Error('该仓库已有写操作，请稍后重试。');
    const operation = this.performMergeWrite(repository, snapshot, result, options);
    this.writes.set(repository.rootPath, operation);
    try { return await operation; } finally { this.writes.delete(repository.rootPath); }
  }

  private async performMergeWrite(
    repository: Repository, snapshot: MergeSnapshot, result: string, options: MergeWriteOptions,
  ): Promise<MergeWriteResult> {
    if (!snapshot.supported || !snapshot.left || !snapshot.right || snapshot.eol === 'mixed') {
      throw new Error('该文件或混合行尾暂不支持安全写回。');
    }
    if (result.includes('\0') || result.includes('\r') || /^(?:<{7,}|>{7,}|\|{7,})(?:[ \t].*)?$|^={7,}$/m.test(result)) {
      throw new Error('结果包含冲突标记、NUL 或未规范化行尾，请复核。');
    }
    if (Buffer.byteLength(result) > 4 * 1024 * 1024 || Buffer.from(result).toString('utf8') !== result) {
      throw new Error('结果过大或无法无损编码为 UTF-8。');
    }
    const absolutePath = await this.safeWritePath(repository, snapshot.activeFile);
    const attrs = await this.git.runBuffer(['check-attr', '-z', 'filter', 'working-tree-encoding', '--', snapshot.activeFile], repository.rootPath);
    const fields = attrs.toString('utf8').split('\0');
    for (let i = 2; i < fields.length; i += 3) {
      if (!['unspecified', 'unset'].includes(fields[i])) throw new Error('该路径有自定义编码或过滤器，暂不支持插件写回。');
    }
    const conflicts = await this.getConflicts(repository);
    const operationBefore = await this.operationIdentity(repository);
    const indexBefore = await this.git.runBuffer(['ls-files', '--stage', '-z'], repository.rootPath);
    const current = await this.createMergeSnapshot(repository, conflicts, snapshot.activeFile, snapshot.sessionId);
    if (current.snapshotId !== snapshot.snapshotId) throw new Error('快照已过期：HEAD、索引、操作或磁盘已变化。请保留草稿并重新加载。');
    if (options.isDirty()) throw new Error('当前文件有未保存的编辑器修改，请先保存或放弃后重新加载。');
    const content = (snapshot.bom ? '\uFEFF' : '') + (snapshot.eol === 'CRLF' ? result.replace(/\n/g, '\r\n') : result);
    const bytes = Buffer.from(content, 'utf8');
    try {
      await options.writeFile(absolutePath, bytes);
    } catch {
      return { status: 'written-not-staged', message: '写入失败或结果不完整，未继续暂存。请检查磁盘内容；当前草稿保留，不自动重写或回滚。' };
    }
    try {
      const [operationAfter, indexAfter, headAfter] = await Promise.all([
        this.operationIdentity(repository),
        this.git.runBuffer(['ls-files', '--stage', '-z'], repository.rootPath),
        this.readOptionalLine(['rev-parse', '--verify', 'HEAD'], repository.rootPath),
      ]);
      if (operationAfter !== operationBefore || !indexAfter.equals(indexBefore) || headAfter !== snapshot.head) {
        throw new Error('写入后 Git 状态发生变化。');
      }
      if (options.isDirty() || !(await fs.readFile(absolutePath)).equals(bytes)) {
        throw new Error('写回后检测到外部修改，未继续暂存。');
      }
      const expected = stripLineEnding(await this.git.runText(['hash-object', `--path=${snapshot.activeFile}`, '--', snapshot.activeFile], repository.rootPath));
      await this.git.runText(['add', '--', literalPathspec(snapshot.activeFile)], repository.rootPath);
      const [stages, finalIndex, operationFinal, headFinal] = await Promise.all([
        this.git.runBuffer(['ls-files', '--stage', '-z', '--', literalPathspec(snapshot.activeFile)], repository.rootPath),
        this.git.runBuffer(['ls-files', '--stage', '-z'], repository.rootPath),
        this.operationIdentity(repository),
        this.readOptionalLine(['rev-parse', '--verify', 'HEAD'], repository.rootPath),
      ]);
      const otherEntries = (index: Buffer) => index.toString('utf8').split('\0')
        .filter(entry => entry && entry.slice(entry.indexOf('\t') + 1) !== snapshot.activeFile).join('\0');
      if (options.isDirty() || !(await fs.readFile(absolutePath)).equals(bytes)
        || headFinal !== snapshot.head || operationFinal !== operationBefore
        || otherEntries(finalIndex) !== otherEntries(indexBefore)
        || !stages.toString('utf8').startsWith(`${snapshot.left.mode} ${expected} 0\t`)
        || (await this.getConflicts(repository)).some(f => f.path === snapshot.activeFile)) {
        throw new Error('写回后状态发生变化，请检查工作区和暂存区。');
      }
      return { status: 'applied', message: '当前文件已写入并暂存；未提交，也未继续 Git 操作。' };
    } catch {
      return { status: 'written-not-staged', message: '文件已写入，但暂存未完成或状态校验失败。请到 SCM 检查磁盘与索引；不会自动重写或回滚。' };
    }
  }

  private async hashWorkingTreeFile(
    rootPath: string,
    filePath: string,
  ): Promise<{ status: 'present' | 'missing'; hash: string; metadata?: Pick<MergeSnapshot, 'eol' | 'bom' | 'finalNewline'>; reason?: string }> {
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
      const hash = createHash('sha256').update(data).digest('hex');
      try {
        const content = new TextDecoder('utf-8', { fatal: true }).decode(data);
        if (data.includes(0)) throw new Error('二进制内容');
        return { status: 'present', hash, metadata: { eol: detectEol(content),
          bom: data.length >= 3 && data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf,
          finalNewline: hasFinalNewline(content) } };
      } catch {
        return { status: 'present', hash, reason: '磁盘文件不是可无损读取的 UTF-8 文本，请使用原生工具处理。' };
      }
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
