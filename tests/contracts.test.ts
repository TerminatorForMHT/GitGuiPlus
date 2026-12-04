import test from 'node:test';
import assert from 'node:assert/strict';
import { isWebviewToHostMessage } from '../src/contracts';

test('只接受已定义的合并文件选择消息', () => {
  assert.equal(isWebviewToHostMessage({
    type: 'selectConflictFile',
    sessionId: 'session-1',
    path: 'src/auth/session.ts',
  }), true);
  assert.equal(isWebviewToHostMessage({
    type: 'selectConflictFile',
    sessionId: 'session-1',
    path: 'src/auth/session.ts',
    args: ['reset', '--hard'],
  }), true, '额外字段不会成为 Git 命令，宿主只读取受校验字段');
  assert.equal(isWebviewToHostMessage({
    type: 'selectConflictFile',
    sessionId: 42,
    path: 'src/auth/session.ts',
  }), false);
});

test('Diff 请求要求完整快照身份和字符串路径', () => {
  assert.equal(isWebviewToHostMessage({
    type: 'requestDiff',
    sessionId: 'session-1',
    snapshotId: 'snapshot-1',
    requestId: 'request-1',
    path: 'src/new.ts',
    oldPath: 'src/old.ts',
  }), true);
  assert.equal(isWebviewToHostMessage({
    type: 'requestDiff',
    sessionId: 'session-1',
    snapshotId: 'snapshot-1',
    requestId: 'request-1',
    path: '/absolute/outside',
  }), true, '路径语法可以存在，但必须再由宿主快照成员校验拒绝越界路径');
  assert.equal(isWebviewToHostMessage({
    type: 'requestDiff',
    sessionId: 'session-1',
    snapshotId: 'snapshot-1',
    requestId: 'request-1',
    path: 'src/new.ts',
    oldPath: 9,
  }), false);
});

test('未知命令和非对象消息被拒绝', () => {
  assert.equal(isWebviewToHostMessage(null), false);
  assert.equal(isWebviewToHostMessage('git status'), false);
  assert.equal(isWebviewToHostMessage({ type: 'executeGit', args: ['status'] }), false);
  assert.equal(isWebviewToHostMessage({ type: 'ready', kind: 'unknown' }), false);
  assert.equal(isWebviewToHostMessage({ type: 'ready', kind: 'compare' }), true);
});
