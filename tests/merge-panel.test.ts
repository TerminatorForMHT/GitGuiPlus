import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import * as path from 'node:path';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import type { MergeSnapshot, Repository } from '../src/contracts';
import { createMergeModel, MergeDraft } from '../src/domain/merge';
import type { MergeWriteOptions } from '../src/git/repository';

// 测试真实面板控制器；VS Code API 与计算 Worker 使用替身，磁盘安全另由 Git 集成测试验证。
class TestUri {
  constructor(readonly fsPath: string) {}
  toString() { return `file://${this.fsPath}`; }
}
class TestWorker extends EventEmitter {
  constructor(_filename: string, options: { workerData: { base: string | null; left: string; right: string } }) {
    super();
    queueMicrotask(() => this.emit('message', { model: createMergeModel(options.workerData.base, options.workerData.left, options.workerData.right) }));
  }
  async terminate() { queueMicrotask(() => this.emit('exit', 0)); return 0; }
}

async function harness() {
  const bundled = await build({ entryPoints: ['src/panels/mergePanel.ts'], bundle: true, write: false,
    format: 'cjs', platform: 'node', external: ['vscode'] });
  const repository: Repository = { id: 'repo', name: 'repo', rootPath: '/test/repo', headRef: 'refs/heads/main', headCommit: 'head', conflictCount: 2 };
  const messages: any[] = [], commands: string[] = [];
  const state = { revision: 0, unsupported: false, serviceCalls: 0, writes: 0, modalCalls: 0,
    status: 'applied' as 'applied' | 'written-not-staged',
    confirm: async (): Promise<string | undefined> => '保存并暂存' };
  let receiver!: (message: unknown) => Promise<void>;
  let dispose!: () => void;
  const workspace = { isTrusted: true, textDocuments: [] as Array<{ isDirty: boolean; uri: TestUri }>,
    getConfiguration: () => ({ get: () => true }),
    fs: { writeFile: async (_uri: TestUri, _data: Uint8Array) => { state.writes++; } } };
  const panel = { title: '', reveal() {}, webview: { html: '', cspSource: 'vscode-webview:',
    asWebviewUri: (uri: TestUri) => uri, postMessage: async (message: unknown) => { messages.push(message); return true; },
    onDidReceiveMessage: (callback: typeof receiver) => { receiver = callback; } },
    onDidDispose: (callback: () => void) => { dispose = callback; } };
  const vscode = { workspace, Uri: { file: (file: string) => new TestUri(file),
    joinPath: (uri: TestUri, ...segments: string[]) => new TestUri(path.join(uri.fsPath, ...segments)) }, ViewColumn: { Active: 1 },
    env: { clipboard: { writeText: async () => {} } },
    commands: { executeCommand: async (name: string) => { commands.push(name); } },
    window: { createWebviewPanel: () => panel, showInformationMessage: async () => {},
      showWarningMessage: async () => { state.modalCalls++; return state.confirm(); } } };
  const service = {
    getConflicts: async () => [{ path: 'a.txt', supported: true }, { path: 'b.txt', supported: true }],
    createMergeSnapshot: async (_repository: Repository, _files: unknown, activeFile: string, sessionId: string): Promise<MergeSnapshot> => ({
      sessionId, snapshotId: `snapshot-${activeFile}-${state.revision}`, activeFile, repositoryName: 'repo',
      files: [{ path: 'a.txt', supported: true }, { path: 'b.txt', supported: true }], supported: !state.unsupported,
      operation: { kind: 'merge', label: 'Merge' }, head: 'head', eol: 'LF', bom: false, finalNewline: true,
      base: { objectId: 'base', mode: '100644', content: 'base\n' },
      left: state.unsupported ? null : { objectId: 'left', mode: '100644', content: 'left\n' },
      right: state.unsupported ? null : { objectId: 'right', mode: '100644', content: 'right\n' },
    }),
    saveMergeResult: async (_repository: Repository, snapshot: MergeSnapshot, result: string, options: MergeWriteOptions) => {
      state.serviceCalls++;
      if (options.isDirty()) throw new Error('dirty 文档');
      await options.writeFile(path.join(repository.rootPath, snapshot.activeFile), Buffer.from(result));
      return { status: state.status, message: '保存状态' };
    },
  };
  const module = { exports: {} as any };
  runInNewContext(bundled.outputFiles[0].text, { module, exports: module.exports, console, structuredClone,
    setTimeout, clearTimeout, require: (id: string) => id === 'vscode' ? vscode : id === 'node:worker_threads' ? { Worker: TestWorker } : require(id) });
  const open = async () => {
    await module.exports.MergePanel.createOrShow({ extensionUri: new TestUri('/test/extension'), subscriptions: [] }, service, repository, 'a.txt');
    await receiver({ type: 'ready', kind: 'merge' });
  };
  const latestSnapshot = (): MergeSnapshot => messages.filter(message => message.type === 'mergeSnapshot').at(-1).payload;
  const send = (message: unknown) => receiver(message);
  const save = (snapshot = latestSnapshot(), resolvedBlockIds = ['block-0']) => send({ type: 'applyMergeResult',
    sessionId: snapshot.sessionId, snapshotId: snapshot.snapshotId, requestId: 'save', result: 'result\n', resolvedBlockIds });
  return { state, workspace, messages, commands, open, send, save, latestSnapshot, close: () => dispose() };
}

test('宿主校验保存身份、全部块与信任，取消和确认后撤销信任均不写盘', async () => {
  const h = await harness(); await h.open();
  const snapshot = h.latestSnapshot();
  await h.save(snapshot, []); await h.save(snapshot, ['block-0', 'block-0']); await h.save(snapshot, ['unknown']);
  await h.save({ ...snapshot, sessionId: 'old-session' }); await h.save({ ...snapshot, snapshotId: 'old-snapshot' });
  assert.equal(h.state.modalCalls, 0); assert.equal(h.state.serviceCalls, 0);
  h.workspace.isTrusted = false; await h.save(); assert.equal(h.state.modalCalls, 0);
  h.workspace.isTrusted = true; h.state.confirm = async () => undefined; await h.save();
  assert.equal(h.messages.at(-1).type, 'mergeSaveCancelled'); assert.equal(h.state.serviceCalls, 0);
  h.state.confirm = async () => { h.workspace.isTrusted = false; return '保存并暂存'; }; await h.save();
  assert.equal(h.state.serviceCalls, 0); assert.equal(h.state.writes, 0);
  h.close();
});

test('宿主传递 dirty 检查；保存只在原生确认后执行，保存期间不能切换文件', async () => {
  const h = await harness(); await h.open();
  h.workspace.textDocuments = [{ isDirty: true, uri: new TestUri('/test/repo/a.txt') }]; await h.save();
  assert.equal(h.state.writes, 0); assert.equal(h.messages.at(-1).type, 'operationError');
  h.workspace.textDocuments = [];
  let confirm!: (value: string) => void;
  h.state.confirm = () => new Promise(resolve => { confirm = resolve; });
  const snapshot = h.latestSnapshot(), pending = h.save();
  await h.send({ type: 'selectConflictFile', sessionId: snapshot.sessionId, path: 'b.txt' });
  assert.equal(h.latestSnapshot().sessionId, snapshot.sessionId); assert.equal(h.state.writes, 0);
  confirm('保存并暂存'); await pending;
  assert.equal(h.state.writes, 1); assert.equal(h.messages.at(-1).type, 'mergeSaved');
  assert.equal(h.commands.at(-1), 'gitGuiPlus.refresh');
  await h.save(); assert.equal(h.state.writes, 1, '同一文件不能再次隐式写回');
  h.close();
});

test('宿主按文件恢复草稿和历史，过期及不可预览的新快照保留旧结果，显式放弃清理缓存', async () => {
  const h = await harness(); await h.open();
  const snapshot = h.latestSnapshot(), draft = new MergeDraft(snapshot.mergeModel!);
  draft.choose('block-0', 'left');
  await h.send({ type: 'retainMergeDraft', sessionId: snapshot.sessionId, snapshotId: snapshot.snapshotId, checkpoint: draft.checkpoint() });
  await h.send({ type: 'selectConflictFile', sessionId: snapshot.sessionId, path: 'b.txt' });
  assert.equal(h.messages.at(-1).type, 'mergeSnapshot');
  await h.send({ type: 'selectConflictFile', sessionId: h.latestSnapshot().sessionId, path: 'a.txt' });
  assert.equal(h.messages.at(-1).type, 'mergeDraftRestored');
  const restored = new MergeDraft(h.latestSnapshot().mergeModel!, true, h.messages.at(-1).checkpoint);
  assert.equal(restored.content, 'left\n'); restored.undo(); assert.equal(restored.content, 'base\n');
  h.state.revision++; h.state.unsupported = true;
  await h.send({ type: 'selectConflictFile', sessionId: h.latestSnapshot().sessionId, path: 'a.txt' });
  assert.equal(h.latestSnapshot().supported, false);
  assert.equal(h.messages.at(-1).type, 'mergeDraftStale'); assert.equal(h.messages.at(-1).result, 'left\n');
  await h.send({ type: 'discardMergeDraft', sessionId: h.latestSnapshot().sessionId, snapshotId: 'wrong' });
  assert.equal(h.messages.at(-1).type, 'operationError');
  await h.send({ type: 'discardMergeDraft', sessionId: h.latestSnapshot().sessionId, snapshotId: h.latestSnapshot().snapshotId });
  h.close(); await h.open(); assert.equal(h.messages.at(-1).type, 'mergeSnapshot'); h.close();
});

test('写入异常状态在关闭重开后仍只读保留，即使快照未变化也不能作为普通草稿恢复', async () => {
  const h = await harness(); await h.open(); h.state.status = 'written-not-staged';
  await h.save(); assert.equal(h.messages.at(-1).status, 'written-not-staged');
  h.close(); await h.open();
  const recovery = h.messages.at(-1);
  assert.equal(recovery.type, 'mergeDraftStale'); assert.equal(recovery.result, 'result\n');
  assert.match(recovery.warning, /上次写入或暂存未完成/);
  assert.equal(h.state.writes, 1); h.close();
});

test('面板在原生确认期间关闭会取消写入', async () => {
  const h = await harness(); await h.open();
  h.state.confirm = async () => { h.close(); return '保存并暂存'; };
  await h.save(); assert.equal(h.state.serviceCalls, 0); assert.equal(h.state.writes, 0);
});
