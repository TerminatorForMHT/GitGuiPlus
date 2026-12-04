import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import test from 'node:test';
import type { Repository } from '../src/contracts';
import { GitRepositoryService } from '../src/git';
import { runGit } from './helpers';

const baseContent = 'start\nshared\nend\n';
const leftContent = 'start\nleft\nend\n';
const rightContent = 'start\nright\nend\n';

async function writeAndCommit(root: string, content: string, subject: string): Promise<void> {
  await fs.writeFile(path.join(root, 'conflict.txt'), content, 'utf8');
  await runGit(['add', '--', 'conflict.txt'], root);
  await runGit(['commit', '-m', subject], root);
}

test('真实 Git 仓库冲突、快照、分支比较与文件内容读取', async (t) => {
  const container = await fs.mkdtemp(path.join(tmpdir(), 'git-gui-plus-测试 '));
  const root = path.join(container, 'repo');
  const plain = path.join(container, 'plain');
  await fs.mkdir(root);
  await fs.mkdir(plain);
  t.after(async () => {
    await fs.rm(container, { recursive: true, force: true });
  });

  await runGit(['init', '-b', 'main'], root);
  await runGit(['config', '--local', 'user.name', 'Git GUI Plus Tests'], root);
  await runGit(['config', '--local', 'user.email', 'git-gui-plus@example.invalid'], root);
  await runGit(['config', '--local', 'core.autocrlf', 'false'], root);
  await writeAndCommit(root, baseContent, 'base');

  await runGit(['switch', '-c', 'left'], root);
  await writeAndCommit(root, leftContent, 'left change');
  await runGit(['switch', 'main'], root);
  await runGit(['switch', '-c', 'right'], root);
  await writeAndCommit(root, rightContent, 'right change');
  await runGit(['merge', 'left'], root, [0, 1]);

  const service = new GitRepositoryService();
  const repositories = await service.discover([root, root, plain]);
  assert.equal(repositories.length, 1);
  const repository = repositories[0];
  assert.equal(repository.headRef, 'refs/heads/right');
  assert.ok(repository.headCommit);
  assert.equal(repository.conflictCount, 1);

  const conflicts = await service.getConflicts(repository);
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].path, 'conflict.txt');
  assert.equal(conflicts[0].supported, true);
  assert.ok(conflicts[0].stages[1]);
  assert.ok(conflicts[0].stages[2]);
  assert.ok(conflicts[0].stages[3]);

  const merge = await service.createMergeSnapshot(repository, conflicts, 'conflict.txt', 'merge-session');
  assert.equal(merge.supported, true);
  assert.equal(merge.operation.kind, 'merge');
  assert.equal(merge.base?.content, baseContent);
  assert.equal(merge.left?.content, rightContent);
  assert.equal(merge.right?.content, leftContent);
  assert.equal(merge.head, repository.headCommit);
  assert.equal(merge.eol, 'LF');
  assert.equal(merge.bom, false);
  assert.equal(merge.finalNewline, true);
  assert.deepEqual(merge.files, [{ path: 'conflict.txt', supported: true }]);
  assert.equal('rootPath' in merge, false);

  const repeated = await service.createMergeSnapshot(repository, conflicts, 'conflict.txt', 'another-session');
  assert.equal(repeated.snapshotId, merge.snapshotId);
  await assert.rejects(
    service.createMergeSnapshot(repository, conflicts, 'not-in-conflicts.txt', 'merge-session'),
    /不在当前冲突列表/,
  );

  const branches = await service.getBranches(repository);
  assert.deepEqual(branches.map((branch) => branch.name).sort(), ['left', 'main', 'right']);
  assert.equal(branches.find((branch) => branch.name === 'right')?.current, true);
  assert.equal(branches.filter((branch) => branch.current).length, 1);
  const target = branches.find((branch) => branch.name === 'left');
  assert.ok(target);

  const compare = await service.createCompareSnapshot(repository, target, 'compare-session');
  assert.equal(compare.current.objectId, repository.headCommit);
  assert.equal(compare.target.objectId, target.objectId);
  assert.equal(compare.ahead, 1);
  assert.equal(compare.behind, 1);
  assert.deepEqual(compare.files, [{ path: 'conflict.txt', status: 'M' }]);
  assert.equal(compare.commits.length, 2);
  assert.equal(compare.commits.find((commit) => commit.side === 'current')?.subject, 'right change');
  assert.equal(compare.commits.find((commit) => commit.side === 'target')?.subject, 'left change');

  const diff = await service.getFileDiff(repository, compare, 'conflict.txt');
  assert.equal(diff.binary, false);
  assert.equal(diff.truncated, false);
  assert.match(diff.patch, /diff --git /);
  assert.match(diff.patch, /@@/);
  assert.match(diff.patch, /^-right$/m);
  assert.match(diff.patch, /^\+left$/m);
  await assert.rejects(
    service.getFileDiff(repository, compare, 'conflict.txt', 'unexpected.txt'),
    /oldPath/,
  );

  const currentContent = await service.readFileAtCommit(repository, compare.current.objectId, 'conflict.txt');
  assert.ok(currentContent);
  assert.equal(currentContent.toString('utf8'), rightContent);
  assert.equal(await service.readFileAtCommit(repository, compare.current.objectId, 'missing.txt'), null);

  const plainRepository: Repository = {
    id: 'plain',
    name: 'plain',
    rootPath: plain,
    headRef: null,
    headCommit: null,
    conflictCount: 0,
  };
  await assert.rejects(
    service.createCompareSnapshot(plainRepository, target, 'invalid'),
    /不是 Git 工作仓库/,
  );
});
