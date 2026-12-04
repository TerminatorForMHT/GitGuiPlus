import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import { createMergeModel, MergeDraft } from '../src/domain/merge';

// DOM/Monaco 替身验证控制器和消息闭环；不替代 VS Code 窗口中的视觉验收。
class NodeElement {
  children: NodeElement[] = [];
  textContent = '';
  className = '';
  title = '';
  disabled = false;
  value = '';
  open = false;
  hidden = false;
  focusCount = 0;
  oncancel?: (event: any) => unknown;
  attrs = new Map<string, string>();
  listeners = new Map<string, Array<(event: any) => unknown>>();
  onclick?: () => unknown;
  classList = { contains: (name: string) => this.className.split(' ').includes(name),
    remove: (_name: string) => {}, toggle: (_name: string, _active?: boolean) => {}, add: (name: string) => { this.className += ` ${name}`; } };
  constructor(readonly tag: string) {}
  append(...nodes: NodeElement[]) { this.children.push(...nodes); }
  replaceChildren(...nodes: NodeElement[]) { this.children = nodes; }
  setAttribute(name: string, value: string) { this.attrs.set(name, value); }
  addEventListener(type: string, callback: (event: any) => unknown) {
    const list = this.listeners.get(type) ?? []; list.push(callback); this.listeners.set(type, list);
  }
  querySelectorAll(tag: string): NodeElement[] {
    return this.children.flatMap(child => [...(child.tag === tag ? [child] : []), ...child.querySelectorAll(tag)]);
  }
  focus() { this.focusCount++; }
  showModal() { this.open = true; }
  close() { this.open = false; }
  async click() {
    if (this.disabled) throw new Error(`按钮禁用：${this.textContent}`);
    await this.onclick?.();
    for (const callback of this.listeners.get('click') ?? []) await callback({ target: this });
  }
}
class InputElement extends NodeElement {}
class SelectElement extends NodeElement {}
class Model {
  constructor(public value: string) {}
  listeners: Array<() => void> = [];
  setEOL() { this.value = this.value.replace(/\r\n/g, '\n'); }
  getValue() { return this.value; }
  setValue(text: string) { this.value = text; this.listeners.forEach(callback => callback()); }
  getLineCount() { return this.value.split('\n').length; }
  dispose() {}
}
class Editor {
  constructor(public options: any) {}
  getValue() { return this.options.model.getValue(); }
  onDidChangeModelContent(callback: () => void) { this.options.model.listeners.push(callback); return { dispose() {} }; }
  onDidScrollChange() { return { dispose() {} }; }
  updateOptions(options: unknown) { Object.assign(this.options, options); }
  getScrollTop() { return 0; }
  setScrollTop() {}
  revealLineInCenter() {}
  deltaDecorations() { return []; }
  changeViewZones(callback: (accessor: any) => void) { callback({ removeZone() {}, addZone() { return 'zone'; } }); }
  dispose() {}
}

async function createHarness() {
  const bundled = await build({ entryPoints: ['src/webviews/merge/main.ts'], bundle: true, write: false,
    format: 'iife', platform: 'browser', loader: { '.css': 'empty' }, plugins: [{ name: 'monaco-test-double', setup(builder) {
      builder.onResolve({ filter: /^monaco-editor\// }, args => args.path.endsWith('.css') ? { path: args.path, namespace: 'empty-css' } : { path: args.path, namespace: 'test-monaco' });
      builder.onLoad({ filter: /.*/, namespace: 'empty-css' }, () => ({ contents: '', loader: 'js' }));
      builder.onLoad({ filter: /.*/, namespace: 'test-monaco' }, () => ({ contents: 'module.exports = globalThis.testMonaco;', loader: 'js' }));
    } }] });
  const app = new NodeElement('div'), body = new NodeElement('body');
  const windowListeners = new Map<string, (event: any) => void>();
  const messages: any[] = [], editors: Editor[] = [];
  const documentListeners = new Map<string, (event: any) => void>();
  const document = { body, activeElement: null as NodeElement | null, getElementById: () => app,
    addEventListener: (type: string, callback: any) => documentListeners.set(type, callback),
    createElement: (tag: string) => tag === 'input' ? new InputElement(tag) : tag === 'select' ? new SelectElement(tag) : new NodeElement(tag) };
  runInNewContext(bundled.outputFiles[0].text, {
    structuredClone, console, Date, document,
    window: { gitGuiPlus: { editorWorkerUrl: 'worker.js' }, addEventListener: (type: string, callback: any) => windowListeners.set(type, callback) },
    HTMLInputElement: InputElement, HTMLSelectElement: SelectElement,
    acquireVsCodeApi: () => ({ postMessage: (message: unknown) => messages.push(message) }),
    testMonaco: { languages: { getLanguages: () => [] }, Range: class {},
      editor: { EndOfLineSequence: { LF: 0 }, setTheme() {}, createModel: (text: string) => new Model(text),
        create: (_host: unknown, options: any) => { const editor = new Editor(options); editors.push(editor); return editor; } } },
  });
  assert.equal(messages[0].type, 'ready');
  const send = (message: unknown) => windowListeners.get('message')!({ data: message });
  const button = (label: string) => {
    const result = app.querySelectorAll('button').find(node => node.textContent === label);
    assert.ok(result, `缺少按钮：${label}`); return result;
  };
  return { app, document, messages, editors, send, button, documentListeners,
    dialog: app.querySelectorAll('dialog')[0], currentEditors: () => editors.slice(-3) };
}

const tick = () => new Promise<void>(resolve => setImmediate(resolve));
function snapshotFixture(sessionId = 'session', activeFile = 'test.ts', base = 'base\n', left = 'left\n', right = 'right\n') {
  return { sessionId, snapshotId: `snapshot-${sessionId}`, activeFile, repositoryName: 'repo',
    files: [{ path: activeFile, supported: true }, { path: 'other.ts', supported: true }], operation: { kind: 'merge', label: 'Merge' }, head: 'head', supported: true,
    base: { content: base }, left: { content: left }, right: { content: right }, eol: 'LF', bom: false,
    finalNewline: true, mergeModel: createMergeModel(base, left, right) };
}

test('合并 Webview 初始化、决策、手动复核、草稿恢复和保存状态闭环', async () => {
  const { send, button, editors, messages } = await createHarness();
  const model = createMergeModel('base\n', 'left\n', 'right\n');
  const snapshot = { sessionId: 'session', snapshotId: 'snapshot', activeFile: 'test.ts', repositoryName: 'repo',
    files: [{ path: 'test.ts', supported: true }], operation: { kind: 'merge', label: 'Merge' }, head: 'head', supported: true,
    base: { content: 'base\n' }, left: { content: 'left\n' }, right: { content: 'right\n' }, eol: 'LF', bom: false, finalNewline: true, mergeModel: model };
  send({ type: 'mergeSnapshot', payload: snapshot });
  assert.equal(editors.length, 3);
  assert.equal(editors[0].options.readOnly, true); assert.equal(editors[1].options.readOnly, false);
  assert.equal(button('保存结果并暂存').disabled, true);
  await button('采用左侧').click();
  assert.equal(editors[1].getValue(), 'left\n'); assert.equal(button('保存结果并暂存').disabled, false);
  await button('撤销').click(); assert.equal(editors[1].getValue(), 'base\n');
  await button('重做').click(); assert.equal(editors[1].getValue(), 'left\n');
  editors[1].options.model.setValue('manual\n');
  assert.equal(button('保存结果并暂存').disabled, true); assert.equal(button('采用右侧').disabled, true);
  await button('确认整份手动结果').click(); assert.equal(button('保存结果并暂存').disabled, false);
  const restored = new MergeDraft(model); restored.choose('block-0', 'right');
  send({ type: 'mergeDraftRestored', sessionId: 'session', checkpoint: restored.checkpoint() });
  assert.equal(editors[1].getValue(), 'right\n');
  await button('保存结果并暂存').click();
  const save = messages.at(-1);
  assert.equal(save.type, 'applyMergeResult'); assert.equal(save.result, 'right\n');
  assert.deepEqual([...save.resolvedBlockIds], ['block-0']); assert.equal(editors[1].options.readOnly, true);
  send({ type: 'mergeSaveCancelled', sessionId: 'session', requestId: save.requestId });
  assert.equal(button('保存结果并暂存').disabled, false);
  await button('保存结果并暂存').click();
  send({ type: 'mergeSaved', sessionId: 'session', requestId: messages.at(-1).requestId, status: 'written-not-staged', message: '暂存失败，检查 SCM' });
  assert.equal(editors[1].options.readOnly, true); assert.equal(button('保存结果并暂存').disabled, true);
  assert.equal(button('复制结果').disabled, false);
});

test('剩余块策略先预览，取消与 Esc 不改变草稿，确认后可整笔撤销', async () => {
  const h = await createHarness();
  h.send({ type: 'mergeSnapshot', payload: snapshotFixture('session', 'test.ts', 'a\nmiddle\nb\n', 'A\nmiddle\nB\n', 'X\nmiddle\nY\n') });
  await h.button('采用左侧').click();
  const before = h.currentEditors()[1].getValue(), count = h.messages.length;
  let pending = h.button('剩余采用右侧').click(); await tick();
  assert.equal(h.dialog.open, true);
  assert.equal(h.dialog.querySelectorAll('pre')[0].textContent, 'A\nmiddle\nY\n');
  assert.equal(h.messages.length, count, '预览不产生写入或保留消息');
  await h.button('取消').click(); await pending;
  assert.equal(h.currentEditors()[1].getValue(), before);
  pending = h.button('剩余采用右侧').click(); await tick();
  let prevented = false;
  h.dialog.oncancel!({ preventDefault: () => { prevented = true; } }); await pending;
  assert.equal(prevented, true); assert.equal(h.dialog.open, false);
  assert.equal(h.currentEditors()[1].getValue(), before);
  pending = h.button('剩余采用右侧').click(); await tick();
  await h.button('确认草稿操作').click(); await pending;
  assert.equal(h.currentEditors()[1].getValue(), 'A\nmiddle\nY\n');
  assert.equal(h.button('保存结果并暂存').disabled, false);
  await h.button('撤销').click(); assert.equal(h.currentEditors()[1].getValue(), before);
  assert.equal(h.messages.some(message => message.type === 'applyMergeResult'), false);
});

test('确认对话框恢复焦点，切换快照时关闭旧对话框且不影响新文件', async () => {
  const h = await createHarness(); h.send({ type: 'mergeSnapshot', payload: snapshotFixture() });
  await h.button('采用左侧').click();
  const reset = h.button('重置草稿'); h.document.activeElement = reset;
  let pending = reset.click(); await tick();
  await h.button('取消').click(); await pending;
  assert.equal(reset.focusCount, 1); assert.equal(h.currentEditors()[1].getValue(), 'left\n');
  pending = reset.click(); await tick();
  await h.button('确认草稿操作').click(); await pending;
  assert.equal(h.currentEditors()[1].getValue(), 'base\n');
  pending = h.button('整份采用右侧').click(); await tick();
  h.send({ type: 'mergeSnapshot', payload: snapshotFixture('new-session', 'other.ts') }); await pending;
  assert.equal(h.dialog.open, false); assert.equal(h.currentEditors()[1].getValue(), 'base\n');
  assert.equal(h.button('保存结果并暂存').disabled, true);
});

test('过期草稿只读保留、可复制，重新加载显式放弃；来源不可预览时也不丢失', async () => {
  for (const supported of [true, false]) {
    const h = await createHarness();
    const payload = snapshotFixture();
    h.send({ type: 'mergeSnapshot', payload: supported ? payload : { ...payload, supported: false, mergeModel: undefined, left: null, right: null } });
    assert.equal(h.messages.length, 1, '初次渲染不能覆盖宿主缓存');
    h.send({ type: 'mergeDraftStale', sessionId: 'session', result: 'old draft without newline' });
    assert.equal(h.currentEditors()[1].getValue(), 'old draft without newline');
    assert.equal(h.currentEditors()[1].options.readOnly, true);
    assert.equal(h.button('采用左侧').disabled, true); assert.equal(h.button('保存结果并暂存').disabled, true);
    assert.equal(h.app.querySelectorAll('section').find(node => node.className === 'editor-area')!.hidden, false);
    await h.button('复制结果').click(); assert.equal(h.messages.at(-1).result, 'old draft without newline');
    const pending = h.button('重新加载').click(); await tick();
    await h.button('确认草稿操作').click(); await pending;
    const discard = h.messages.findIndex(message => message.type === 'discardMergeDraft');
    const select = h.messages.findIndex(message => message.type === 'selectConflictFile');
    assert.ok(discard > 0 && select > discard);
    assert.equal(h.messages[discard].snapshotId, payload.snapshotId);
    assert.equal(h.messages.at(-1).path, 'test.ts');
    assert.equal(h.messages.some(message => message.checkpoint?.state.manualText === 'old draft without newline'), false);
    assert.equal(h.button('重新加载').disabled, true);
  }
});

test('切换文件保留原草稿，旧恢复和保存响应不能修改新会话，输入框保留原生撤销', async () => {
  const h = await createHarness(); const original = snapshotFixture();
  h.send({ type: 'mergeSnapshot', payload: original }); await h.button('采用右侧').click();
  const retained = h.messages.at(-1);
  const other = h.app.querySelectorAll('button').find(node => node.title === 'other.ts')!;
  await other.click();
  assert.equal(h.messages.at(-2).type, 'retainMergeDraft');
  assert.equal(h.messages.at(-1).type, 'selectConflictFile');
  assert.equal(h.currentEditors()[1].options.readOnly, true);
  h.send({ type: 'mergeSnapshot', payload: snapshotFixture('next', 'other.ts') });
  h.send({ type: 'mergeDraftRestored', sessionId: 'session', checkpoint: retained.checkpoint });
  assert.equal(h.currentEditors()[1].getValue(), 'base\n');
  const input = h.app.querySelectorAll('input')[0];
  let prevented = false;
  h.documentListeners.get('keydown')!({ target: input, code: 'KeyZ', ctrlKey: true, preventDefault: () => { prevented = true; } });
  assert.equal(prevented, false);
  await h.button('采用左侧').click(); await h.button('保存结果并暂存').click();
  const save = h.messages.at(-1);
  h.send({ type: 'mergeSaveCancelled', sessionId: 'session', requestId: save.requestId });
  h.send({ type: 'mergeSaveCancelled', sessionId: 'next', requestId: 'old-save' });
  assert.equal(h.button('保存结果并暂存').disabled, true);
  h.send({ type: 'mergeSaveCancelled', sessionId: 'next', requestId: save.requestId });
  assert.equal(h.button('保存结果并暂存').disabled, false);
});
