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
  constructor(readonly fsPath: string,readonly scheme = 'file',readonly authority = '') {}
  toString() { return `${this.scheme}://${this.authority}${encodeURI(this.fsPath)}`; }
  with(change:{scheme?:string;authority?:string;path?:string}) {return new TestUri(change.path ?? this.fsPath,change.scheme ?? this.scheme,change.authority ?? this.authority);}
  static parse(value:string) {const uri=new URL(value);return new TestUri(decodeURI(uri.pathname),uri.protocol.slice(0,-1),uri.host);}
}
class TestWorker extends EventEmitter {
  constructor(_filename: string, options: { workerData: { base: string | null; left: string; right: string } }, fail=false) {
    super();
    queueMicrotask(() => fail ? this.emit('error',new Error('Worker 计算失败')) : this.emit('message', { model: createMergeModel(options.workerData.base, options.workerData.left, options.workerData.right) }));
  }
  async terminate() { queueMicrotask(() => this.emit('exit', 0)); return 0; }
}

async function harness(remote=false) {
  const bundled = await build({ entryPoints: ['src/panels/mergePanel.ts'], bundle: true, write: false,
    format: 'cjs', platform: 'node', external: ['vscode'] });
  const repository: Repository = { id: 'repo', name: 'repo', rootPath: '/test/repo', headRef: 'refs/heads/main', headCommit: 'head', conflictCount: 2 };
  const rootUri=new TestUri(repository.rootPath,remote ? 'vscode-remote' : 'file',remote ? 'ssh-remote+test' : '');
  if(remote)repository.rootUri=rootUri.toString();
  const messages: any[] = [], commands: string[] = [], writes:TestUri[]=[];
  const state = { revision: 0, unsupported: false, snapshotFailure:false, workerFailure:false, serviceCalls: 0, writes: 0, modalCalls: 0,
    status: 'applied' as 'applied' | 'written-not-staged',
    navigate: '保留草稿' as string | undefined,
    confirm: async (): Promise<string | undefined> => '保存并暂存' };
  let receiver!: (message: unknown) => Promise<void>;
  let dispose!: () => void;
  let controller:any;
  const workspace = { isTrusted: true, workspaceFolders:[{uri:rootUri}],textDocuments: [] as Array<{ isDirty: boolean; uri: TestUri }>,
    getConfiguration: () => ({ get: () => true }),
    fs: { writeFile: async (uri: TestUri, _data: Uint8Array) => { state.writes++;writes.push(uri); } } };
  const panel = { title: '', reveal() {}, webview: { html: '', cspSource: 'vscode-webview:',
    asWebviewUri: (uri: TestUri) => uri, postMessage: async (message: unknown) => { messages.push(message); return true; },
    onDidReceiveMessage: (callback: typeof receiver) => { receiver = callback; } },
    onDidDispose: (callback: () => void) => { dispose = callback; } };
  const vscode = { workspace, Uri: { file: (file: string) => new TestUri(file),parse:TestUri.parse,
    joinPath: (uri: TestUri, ...segments: string[]) => uri.with({path:path.join(uri.fsPath,...segments)}) }, ViewColumn: { Active: 1 },
    env: {remoteName:remote?'ssh-remote':undefined,clipboard: { writeText: async () => {} } },
    commands: { executeCommand: async (name: string) => { commands.push(name); } },
    window: { createWebviewPanel: () => panel, showInformationMessage: async () => {},
      showWarningMessage: async (_message:string,_options:unknown,...buttons:string[]) => { if(buttons.includes('保留草稿')) return state.navigate; state.modalCalls++; return state.confirm(); } } };
  const service = {
    getConflicts: async () => [{ path: 'a.txt', supported: true }, { path: 'b.txt', supported: true }],
    createMergeSnapshot: async (_repository: Repository, _files: unknown, activeFile: string, sessionId: string): Promise<MergeSnapshot> => {
      if(state.snapshotFailure) throw new Error('快照读取失败');
      return {
      sessionId, snapshotId: `snapshot-${activeFile}-${state.revision}`, activeFile, repositoryName: 'repo',
      files: [{ path: 'a.txt', supported: true }, { path: 'b.txt', supported: true }], supported: !state.unsupported,
      operation: { kind: 'merge', label: 'Merge' }, head: 'head', eol: 'LF', bom: false, finalNewline: true,
      base: { objectId: 'base', mode: '100644', content: 'base\n' },
      left: state.unsupported ? null : { objectId: 'left', mode: '100644', content: 'left\n' },
      right: state.unsupported ? null : { objectId: 'right', mode: '100644', content: 'right\n' },
    };},
    saveMergeResult: async (_repository: Repository, snapshot: MergeSnapshot, result: string, options: MergeWriteOptions) => {
      state.serviceCalls++;
      if (options.isDirty()) throw new Error('dirty 文档');
      await options.writeFile(path.join(repository.rootPath, snapshot.activeFile), Buffer.from(result));
      return { status: state.status, message: '保存状态' };
    },
  };
  const module = { exports: {} as any };
  runInNewContext(bundled.outputFiles[0].text, { module, exports: module.exports, console, structuredClone,
    Buffer, TextDecoder, TextEncoder, process, URL, fetch, AbortSignal, AbortController,
    setTimeout, clearTimeout, require: (id: string) => id === 'vscode' ? vscode : id === 'node:worker_threads' ? { Worker: class extends TestWorker {
      constructor(filename:string,options:ConstructorParameters<typeof TestWorker>[1]) {super(filename,options,state.workerFailure);}
    } } : require(id) });
  const open = async () => {
    controller = module.exports.MergePanel.embedded({ extensionUri: new TestUri('/test/extension'), subscriptions: [] }, service, repository, 'a.txt', panel);
    receiver = controller.receive.bind(controller); dispose = controller.dispose.bind(controller);
    await receiver({ type: 'ready', kind: 'merge' });
  };
  const latestSnapshot = (): MergeSnapshot => messages.filter(message => message.type === 'mergeSnapshot').at(-1).payload;
  const send = (message: unknown) => receiver(message);
  const save = (snapshot = latestSnapshot(), resolvedBlockIds = ['block-0']) => send({ type: 'applyMergeResult',
    sessionId: snapshot.sessionId, snapshotId: snapshot.snapshotId, requestId: 'save', result: 'result\n', resolvedBlockIds });
  return { state, workspace, messages, commands, writes,rootUri,open,send,save,latestSnapshot,refresh:()=>controller.refreshExternalState(),close: () => dispose() };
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

test('切换冲突文件可以取消或放弃草稿，保存期间仍拒绝切换', async () => {
  const h=await harness();await h.open();const snapshot=h.latestSnapshot(),draft=new MergeDraft(snapshot.mergeModel!);draft.choose('block-0','right');
  await h.send({type:'retainMergeDraft',sessionId:snapshot.sessionId,snapshotId:snapshot.snapshotId,checkpoint:draft.checkpoint()});
  h.state.navigate=undefined;await h.send({type:'selectConflictFile',sessionId:snapshot.sessionId,path:'b.txt'});
  assert.equal(h.latestSnapshot().sessionId,snapshot.sessionId);assert.equal(h.messages.at(-1).type,'operationError');
  h.state.navigate='放弃草稿';await h.send({type:'selectConflictFile',sessionId:snapshot.sessionId,path:'b.txt'});
  await h.send({type:'selectConflictFile',sessionId:h.latestSnapshot().sessionId,path:'a.txt'});
  assert.equal(h.messages.at(-1).type,'mergeSnapshot');h.close();
});

test('远端 dirty 文档按资源身份匹配，保存写回保留 scheme 和 authority',async()=>{
  const h=await harness(true);await h.open();
  try {
    const uri=h.rootUri.with({path:'/test/repo/a.txt'});
    h.workspace.textDocuments=[{isDirty:true,uri}];await h.save();assert.equal(h.state.writes,0);
    h.workspace.textDocuments=[{isDirty:true,uri:uri.with({authority:'ssh-remote+other'})}];
    await h.save();assert.equal(h.state.writes,1);assert.equal(h.writes[0].scheme,'vscode-remote');assert.equal(h.writes[0].authority,uri.authority);
  } finally {h.close();}
});

test('外部仓库变化使保留草稿只读，旧会话和过期草稿不能保存',async()=>{
  const h=await harness();await h.open();
  try {
    const snapshot=h.latestSnapshot(),draft=new MergeDraft(snapshot.mergeModel!);draft.choose('block-0','left');
    await h.send({type:'retainMergeDraft',sessionId:snapshot.sessionId,snapshotId:snapshot.snapshotId,checkpoint:draft.checkpoint()});
    h.state.revision++;await h.refresh();assert.equal(h.messages.at(-1).type,'mergeDraftStale');assert.equal(h.messages.at(-1).result,'left\n');
    await h.save(snapshot);await h.save();assert.equal(h.state.writes,0);
    assert.match(h.messages.at(-1).message,/过期/);
    const current=h.latestSnapshot();await h.send({type:'discardMergeDraft',sessionId:current.sessionId,snapshotId:current.snapshotId});
    await h.send({type:'selectConflictFile',sessionId:current.sessionId,path:current.activeFile});await h.save();assert.equal(h.state.writes,1);
  } finally {h.close();}
});

for(const failure of ['snapshotFailure','workerFailure'] as const) test(`外部刷新 ${failure} 失败时只读保留草稿，重新打开不能解除失效`,async()=>{
  const h=await harness();await h.open();
  try {
    const original=h.latestSnapshot(),draft=new MergeDraft(original.mergeModel!);draft.choose('block-0','left');
    await h.send({type:'retainMergeDraft',sessionId:original.sessionId,snapshotId:original.snapshotId,checkpoint:draft.checkpoint()});
    h.state[failure]=true;await h.refresh();
    const current=h.latestSnapshot(),stale=h.messages.filter(m=>m.type==='mergeDraftStale').at(-1);
    assert.notEqual(current.sessionId,original.sessionId);assert.equal(stale.sessionId,current.sessionId);assert.equal(stale.result,'left\n');
    await h.save(original);await h.save(current);assert.equal(h.state.writes,0);
    const replacement=new MergeDraft(current.mergeModel!);replacement.choose('block-0','right');
    await h.send({type:'retainMergeDraft',sessionId:current.sessionId,snapshotId:current.snapshotId,checkpoint:replacement.checkpoint()});
    h.state[failure]=false;h.close();await h.open();assert.equal(h.messages.at(-1).type,'mergeDraftStale');assert.equal(h.messages.at(-1).result,'left\n');
    await h.save();assert.equal(h.state.writes,0);
    const fresh=h.latestSnapshot();await h.send({type:'discardMergeDraft',sessionId:fresh.sessionId,snapshotId:fresh.snapshotId});
    await h.send({type:'selectConflictFile',sessionId:fresh.sessionId,path:fresh.activeFile});await h.save();assert.equal(h.state.writes,1);
  } finally {h.close();}
});

test('面板在原生确认期间关闭会取消写入', async () => {
  const h = await harness(); await h.open();
  h.state.confirm = async () => { h.close(); return '保存并暂存'; };
  await h.save(); assert.equal(h.state.serviceCalls, 0); assert.equal(h.state.writes, 0);
});
