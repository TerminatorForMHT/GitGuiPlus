import assert from 'node:assert/strict';
import test from 'node:test';
import type { Repository } from '../src/contracts';
import {
  parseBranches,
  parseCommitLog,
  parseNameStatus,
  parseRevListCounts,
  parseUnmergedIndex,
} from '../src/git';

function indexRecord(mode: string, objectId: string, stage: number, path: string): Buffer {
  return Buffer.concat([
    Buffer.from(`${mode} ${objectId} ${stage}\t`, 'ascii'),
    Buffer.from(path, 'utf8'),
    Buffer.from([0]),
  ]);
}

function nulTokens(tokens: string[]): Buffer {
  return Buffer.concat(tokens.map((token) => Buffer.concat([Buffer.from(token, 'utf8'), Buffer.from([0])])));
}

test('未合并索引按 NUL 路径聚合 Stage，并保留 Unicode 与空格', () => {
  const path = '目录/空间 文件😊.txt';
  const base = '1'.repeat(40);
  const left = '2'.repeat(40);
  const right = '3'.repeat(40);
  const data = Buffer.concat([
    indexRecord('100644', base, 1, path),
    indexRecord('100644', left, 2, path),
    indexRecord('100644', right, 3, path),
  ]);

  const conflicts = parseUnmergedIndex(data, 'repo');
  assert.equal(conflicts.length, 1);
  assert.equal(conflicts[0].path, path);
  assert.equal(conflicts[0].supported, true);
  assert.deepEqual(Object.keys(conflicts[0].stages).sort(), ['1', '2', '3']);
  assert.equal(conflicts[0].stages[1]?.objectId, base);
  assert.equal(conflicts[0].stages[2]?.objectId, left);
  assert.equal(conflicts[0].stages[3]?.objectId, right);
});

test('未合并索引区分 add/add、删除/修改、符号链接和子模块', () => {
  const base = '1'.repeat(40);
  const left = '2'.repeat(40);
  const right = '3'.repeat(40);
  const data = Buffer.concat([
    indexRecord('100644', left, 2, 'added file.txt'),
    indexRecord('100755', right, 3, 'added file.txt'),
    indexRecord('100644', base, 1, 'deleted.txt'),
    indexRecord('100644', left, 2, 'deleted.txt'),
    indexRecord('120000', base, 1, 'link'),
    indexRecord('120000', left, 2, 'link'),
    indexRecord('120000', right, 3, 'link'),
    indexRecord('160000', base, 1, 'module'),
    indexRecord('160000', left, 2, 'module'),
    indexRecord('160000', right, 3, 'module'),
  ]);

  const conflicts = parseUnmergedIndex(data, 'repo');
  assert.equal(conflicts.length, 4);
  assert.equal(conflicts[0].supported, true);
  assert.equal(conflicts[0].stages[1], undefined);
  assert.equal(conflicts[1].supported, false);
  assert.match(conflicts[1].reason ?? '', /删除\/修改/);
  assert.equal(conflicts[2].supported, false);
  assert.match(conflicts[2].reason ?? '', /符号链接/);
  assert.equal(conflicts[3].supported, false);
  assert.match(conflicts[3].reason ?? '', /子模块/);
});

test('name-status NUL 解析保留重命名新旧路径和其他状态', () => {
  const files = parseNameStatus(nulTokens([
    'R100', 'old name.txt', '新 目录/文件😊.txt',
    'M', 'space file.txt',
    'A', '新增.txt',
    'D', 'gone.txt',
  ]));

  assert.deepEqual(files, [
    { path: '新 目录/文件😊.txt', oldPath: 'old name.txt', status: 'R' },
    { path: 'space file.txt', status: 'M' },
    { path: '新增.txt', status: 'A' },
    { path: 'gone.txt', status: 'D' },
  ]);
});

test('分支解析过滤 symbolic remote HEAD 并标记当前本地分支', () => {
  const repository: Repository = {
    id: 'repo',
    name: 'repo',
    rootPath: '/unused',
    headRef: 'refs/heads/main',
    headCommit: '1'.repeat(40),
    conflictCount: 0,
  };
  const data = Buffer.from([
    `refs/heads/main\0${'1'.repeat(40)}\0*\0`,
    `refs/heads/topic\0${'2'.repeat(40)}\0\0`,
    `refs/remotes/origin/HEAD\0${'1'.repeat(40)}\0\0refs/remotes/origin/main`,
    `refs/remotes/origin/main\0${'1'.repeat(40)}\0\0`,
  ].join('\n') + '\n', 'utf8');

  const branches = parseBranches(data, repository);
  assert.deepEqual(branches.map((branch) => branch.name), ['main', 'topic', 'origin/main']);
  assert.equal(branches[0].current, true);
  assert.equal(branches[1].current, false);
  assert.equal(branches[2].kind, 'remote');
});

test('rev-list 计数和 NUL 字段提交日志可独立解析', () => {
  assert.deepEqual(parseRevListCounts('2\t3\n'), { ahead: 2, behind: 3 });
  const hash = 'a'.repeat(40);
  const log = Buffer.from(`${hash}\x00${hash.slice(0, 7)}\x00修复 Unicode 😊\x00Test Author\x002026-01-02T03:04:05+08:00\n`, 'utf8');
  assert.deepEqual(parseCommitLog(log, 'target'), [{
    hash,
    abbreviatedHash: hash.slice(0, 7),
    subject: '修复 Unicode 😊',
    author: 'Test Author',
    date: '2026-01-02T03:04:05+08:00',
    side: 'target',
  }]);
});
