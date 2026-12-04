import assert from 'node:assert/strict';
import test from 'node:test';
import { Worker } from 'node:worker_threads';
import * as path from 'node:path';
import { createMergeModel, MergeDraft, isDraftCheckpoint } from '../src/domain/merge';

const base = 'start\nfirst\nmiddle\nsecond\nend\n';

test('独立单侧变更自动合并，相邻修改不错误地归为冲突', () => {
  const model = createMergeModel(base, base.replace('first', 'left'), base.replace('second', 'right'));
  assert.deepEqual(model.blocks.map(b => b.kind), ['left', 'right']);
  const draft = new MergeDraft(model);
  assert.equal(draft.content, base.replace('first', 'left').replace('second', 'right'));
  assert.equal(draft.pending.length, 0);
  const adjacent = createMergeModel('a\nb\n', 'A\nb\n', 'a\nB\n');
  assert.deepEqual(adjacent.blocks.map(b => b.kind), ['left', 'right']);
  assert.equal(new MergeDraft(adjacent).content, 'A\nB\n');
});

test('重叠修改、相同修改、Base 决策、双方顺序和空删除', () => {
  const model = createMergeModel('before\nbase\nafter\n', 'before\nleft\nafter\n', 'before\nright\nafter\n');
  const draft = new MergeDraft(model), id = model.blocks[0].id;
  assert.equal(draft.pending.length, 1);
  draft.choose(id, 'both'); assert.equal(draft.content, 'before\nleft\nright\nafter\n');
  draft.choose(id, 'base'); assert.equal(draft.content, 'before\nbase\nafter\n');
  draft.choose(id, 'pending'); assert.equal(draft.pending.length, 1);
  const identical = createMergeModel('a\n', '', '');
  assert.equal(identical.blocks[0].kind, 'identical');
  assert.equal(new MergeDraft(identical).content, '');
});

test('无 Base 与空 Base 区分，双方末尾换行不丢失', () => {
  const model = createMergeModel(null, 'left', 'right');
  const draft = new MergeDraft(model);
  assert.equal(model.blocks[0].base, null);
  assert.equal(draft.content, '');
  assert.throws(() => draft.choose('block-0', 'base'), /没有 Base/);
  draft.choose('block-0', 'both'); assert.equal(draft.content, 'left\nright');
  const empty = createMergeModel('', 'left', 'right');
  assert.equal(empty.blocks[0].base, '');
  new MergeDraft(empty).choose('block-0', 'base');
});

test('单侧批量应用与所有草稿动作共享撤销历史', () => {
  const model = createMergeModel(base, base.replace('first', 'left'), base.replace('second', 'right'));
  const draft = new MergeDraft(model, false);
  assert.equal(draft.content, base);
  draft.applyNonConflicting('left');
  const onlyLeft = draft.content;
  assert.equal(onlyLeft, base.replace('first', 'left'));
  draft.applyNonConflicting('right'); assert.equal(draft.pending.length, 0);
  draft.undo(); assert.equal(draft.content, onlyLeft);
  draft.undo(); assert.equal(draft.content, base);
  draft.redo(); assert.equal(draft.content, onlyLeft);
  draft.reset(); assert.equal(draft.content, base);
  draft.undo(); assert.equal(draft.content, onlyLeft);
  assert.equal(draft.canRedo, true);
  draft.chooseAll('right'); assert.equal(draft.canRedo, false);
});

test('批量无冲突操作不解决冲突，显式剩余策略是一笔事务', () => {
  const model = createMergeModel(base, base.replace('first', 'left').replace('second', 'LEFT'), base.replace('second', 'RIGHT'));
  const draft = new MergeDraft(model, false);
  draft.applyNonConflicting('all');
  assert.equal(draft.pending.length, 1);
  draft.chooseAll('both', true); assert.equal(draft.pending.length, 0);
  draft.undo(); assert.equal(draft.pending.length, 1);
});

test('整份手动编辑必须复核，撤销可恢复块模式，草稿可独立恢复', () => {
  const model = createMergeModel('base\n', 'left\n', 'right\n');
  const draft = new MergeDraft(model);
  draft.choose('block-0', 'left');
  draft.edit('manual\n'); assert.equal(draft.needsReview, true);
  assert.throws(() => draft.choose('block-0', 'right'), /手动/);
  draft.confirmManual(); assert.equal(draft.needsReview, false); assert.equal(draft.pending.length, 0);
  draft.undo(); assert.equal(draft.needsReview, true);
  draft.undo(); assert.equal(draft.content, 'left\n'); assert.equal(draft.manual, false);
  draft.redo(); assert.equal(draft.content, 'manual\n');
  const checkpoint = draft.checkpoint();
  assert.equal(isDraftCheckpoint(checkpoint, model), true);
  const restored = new MergeDraft(model, true, checkpoint);
  assert.equal(restored.content, 'manual\n'); restored.undo(); assert.equal(restored.content, 'left\n');
  assert.equal(draft.content, 'manual\n', '另一个草稿不能共用历史');
  assert.equal(isDraftCheckpoint({ state: {}, undo: [], redo: [] }, model), false);
  assert.equal(isDraftCheckpoint(null, model), false);
});

test('草稿恢复深拷贝输入，拒绝不一致的手动状态和错误块身份', () => {
  const model = createMergeModel('base\n', 'left\n', 'right\n');
  const original = new MergeDraft(model); original.choose('block-0', 'left');
  const checkpoint = original.checkpoint(), restored = new MergeDraft(model, true, checkpoint);
  checkpoint.state.decisions['block-0'] = 'right'; checkpoint.undo.length = 0;
  assert.equal(restored.content, 'left\n'); restored.undo(); assert.equal(restored.content, 'base\n');
  const valid = original.checkpoint();
  for (const state of [
    { ...valid.state, needsReview: true },
    { ...valid.state, decisions: { 'block-0': 'manual' } },
    { ...valid.state, manualText: 'text', needsReview: false },
    { ...valid.state, manualText: 'text', needsReview: true },
    { ...valid.state, decisions: { 'wrong-block': 'left' } },
  ]) assert.equal(isDraftCheckpoint({ ...valid, state }, model), false);
  assert.equal(isDraftCheckpoint({ ...valid, undo: [{ ...valid.state, needsReview: true }] }, model), false);
});

test('草稿历史受条数和文本容量约束，当前结果及最近一次撤销不丢失', () => {
  const model = createMergeModel('base\n', 'left\n', 'right\n');
  const draft = new MergeDraft(model);
  for (let i = 0; i < 140; i++) draft.choose('block-0', i % 2 ? 'right' : 'left');
  assert.equal(draft.checkpoint().undo.length, 100);
  for (let i = 0; i < 10; i++) { draft.edit('x'.repeat(600_000) + i); draft.confirmManual(); }
  const retained = draft.checkpoint().undo.reduce((sum, state) => sum + (state.manualText?.length ?? 0), 0);
  assert.ok(retained <= 2 * 1024 * 1024);
  const result = draft.content; draft.undo(); assert.equal(draft.content, result);
  assert.equal(draft.needsReview, true); draft.redo(); assert.equal(draft.needsReview, false);
  draft.edit('y'.repeat(3 * 1024 * 1024)); draft.confirmManual();
  assert.equal(draft.checkpoint().undo.length, 1); assert.equal(draft.canUndo, true);
});

test('确定性随机样本：任意整份采用左/右/Base必须重建原始内容', () => {
  let seed = 42;
  const random = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed; };
  for (let sample = 0; sample < 500; sample++) {
    const source = Array.from({ length: random() % 14 }, () => `${random() % 5}\n`);
    const mutate = () => {
      const target = [...source];
      for (let i = 0; i < 4; i++) target.splice(random() % (target.length + 1), random() % 3, ...Array.from({ length: random() % 3 }, () => `new-${random() % 3}\n`));
      if (random() % 2 && target.length) target[target.length - 1] = target.at(-1)!.trimEnd();
      return target.join('');
    };
    const left = mutate(), right = mutate(), original = source.join('');
    const draft = new MergeDraft(createMergeModel(original, left, right));
    draft.chooseAll('left'); assert.equal(draft.content, left, `左侧重建样本 ${sample}`);
    draft.chooseAll('right'); assert.equal(draft.content, right, `右侧重建样本 ${sample}`);
    draft.chooseAll('base'); assert.equal(draft.content, original, `Base重建样本 ${sample}`);
  }
});

test('复杂差异回退显式整份冲突；10k 行稀疏修改仍可计算', () => {
  const big = Array.from({ length: 10000 }, (_, i) => `line-${i}\n`).join('');
  const sparse = createMergeModel(big, big.replace('line-100\n', 'left\n'), big.replace('line-9900\n', 'right\n'));
  assert.equal(sparse.fallback, false);
  assert.equal(sparse.blocks.length, 2);
  const dense = createMergeModel(big, 'new\n'.repeat(10000), 'other\n'.repeat(10000));
  assert.equal(dense.fallback, true);
  assert.equal(dense.blocks[0].kind, 'conflict');
});

test('Node Worker 输出与同步领域模型一致', async () => {
  const input = { base: 'base\n', left: 'left\n', right: 'right\n' };
  const model = await new Promise((resolve, reject) => {
    const worker = new Worker(path.join(__dirname, '../src/domain/mergeWorker.js'), { workerData: input });
    worker.once('message', value => { void worker.terminate(); resolve(value.model); });
    worker.once('error', reject);
  });
  assert.deepEqual(model, createMergeModel(input.base, input.left, input.right));
});
