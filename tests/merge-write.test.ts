import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import test, { type TestContext } from 'node:test';
import { GitCli, GitCliError } from '../src/git/cli';
import { GitRepositoryService } from '../src/git/repository';
import { runGit } from './helpers';

const filename = 'src/冲突 [x].txt';
async function fixture(t: TestContext, options: { eol?: string; bom?: boolean; finalNewline?: boolean; rebase?: boolean; addAdd?: boolean } = {}, service = new GitRepositoryService()) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'git-gui-plus-write-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  await fs.mkdir(path.join(root, 'src'));
  await runGit(['init', '-b', 'main'], root);
  await runGit(['config', '--local', 'user.name', 'Merge Tests'], root);
  await runGit(['config', '--local', 'user.email', 'tests@example.invalid'], root);
  await runGit(['config', '--local', 'core.autocrlf', 'false'], root);
  const format = (value: string) => (options.bom ? '\uFEFF' : '') + value.replace(/\n/g, options.eol ?? '\n') + (options.finalNewline === false ? '' : options.eol ?? '\n');
  const commit = async (content: string, subject: string) => {
    await fs.mkdir(path.join(root, 'src'), { recursive: true });
    await fs.writeFile(path.join(root, filename), format(content));
    await fs.writeFile(path.join(root, 'other.txt'), subject);
    await runGit(['add', '.'], root); await runGit(['commit', '-m', subject], root);
  };
  if (options.addAdd) {
    await fs.writeFile(path.join(root, 'other.txt'), 'base');
    await runGit(['add', '.'], root); await runGit(['commit', '-m', 'base'], root);
  } else await commit('start\nbase\nend', 'base');
  await runGit(['switch', '-c', 'left'], root); await commit('start\nleft\nend', 'left');
  await runGit(['switch', 'main'], root); await commit('start\nright\nend', 'right');
  await runGit(options.rebase ? ['rebase', 'left'] : ['merge', 'left'], root, [0, 1]);
  const [repository] = await service.discover([root]);
  const conflicts = await service.getConflicts(repository);
  const snapshot = await service.createMergeSnapshot(repository, conflicts, filename, 'session');
  const writer = (absolute: string, content: Uint8Array) => fs.writeFile(absolute, content);
  return { root, service, repository, snapshot, writer, format };
}

test('真实保存只暂存当前路径，保留其他冲突和 HEAD，不自动继续操作', async t => {
  const f = await fixture(t);
  const otherStages = await runGit(['ls-files', '--stage', '--', 'other.txt'], f.root);
  const head = await runGit(['rev-parse', 'HEAD'], f.root);
  const saved = await f.service.saveMergeResult(f.repository, f.snapshot, 'start\nmerged\nend\n', { isDirty: () => false, writeFile: f.writer });
  assert.equal(saved.status, 'applied');
  assert.equal(await fs.readFile(path.join(f.root, filename), 'utf8'), 'start\nmerged\nend\n');
  assert.equal(await runGit(['show', `:${filename}`], f.root), 'start\nmerged\nend\n');
  assert.equal(await runGit(['ls-files', '--stage', '--', 'other.txt'], f.root), otherStages);
  assert.equal(await runGit(['rev-parse', 'HEAD'], f.root), head);
  assert.equal((await f.service.getOperation(f.repository)).kind, 'merge');
});

test('CRLF、BOM、末尾无换行按结果与原文件元数据保持', async t => {
  const f = await fixture(t, { eol: '\r\n', bom: true, finalNewline: false });
  assert.equal(f.snapshot.bom, true); assert.equal(f.snapshot.eol, 'CRLF');
  const result = await f.service.saveMergeResult(f.repository, f.snapshot, 'start\nmerged\nend', { isDirty: () => false, writeFile: f.writer });
  assert.equal(result.status, 'applied');
  assert.equal(await fs.readFile(path.join(f.root, filename), 'utf8'), '\uFEFFstart\r\nmerged\r\nend');
});

test('Git Stage 已规范化为 LF 时，仍保持磁盘 CRLF 和 BOM', async t => {
  const f = await fixture(t);
  await runGit(['config', '--local', 'core.autocrlf', 'true'], f.root);
  const disk = (await fs.readFile(path.join(f.root, filename), 'utf8')).replace(/\n/g, '\r\n');
  await fs.writeFile(path.join(f.root, filename), '\uFEFF' + disk);
  const snapshot = await f.service.createMergeSnapshot(f.repository, await f.service.getConflicts(f.repository), filename, 'session');
  assert.equal(snapshot.left!.content.includes('\r'), false); assert.equal(snapshot.eol, 'CRLF'); assert.equal(snapshot.bom, true);
  const saved = await f.service.saveMergeResult(f.repository, snapshot, 'merged\n', { isDirty: () => false, writeFile: f.writer });
  assert.equal(saved.status, 'applied');
  assert.equal(await fs.readFile(path.join(f.root, filename), 'utf8'), '\uFEFFmerged\r\n');
  assert.equal(await runGit(['show', `:${filename}`], f.root), '\uFEFFmerged\n');
});

test('磁盘混合行尾、二进制或不可解码内容不会被文本草稿覆盖', async t => {
  const f = await fixture(t); let writes = 0;
  for (const bytes of [Buffer.from('a\r\nb\n'), Buffer.from('a\0b'), Buffer.from([0xff, 0xfe, 0x61])]) {
    await fs.writeFile(path.join(f.root, filename), bytes);
    const snapshot = await f.service.createMergeSnapshot(f.repository, await f.service.getConflicts(f.repository), filename, 'session');
    if (bytes.equals(Buffer.from('a\r\nb\n'))) assert.equal(snapshot.eol, 'mixed');
    else { assert.equal(snapshot.supported, false); assert.equal(snapshot.files.find(file => file.path === filename)!.supported, false); }
    await assert.rejects(f.service.saveMergeResult(f.repository, snapshot, 'merged\n', { isDirty: () => false, writeFile: async () => { writes++; } }));
  }
  assert.equal(writes, 0);
});

test('Rebase 与 add/add 无 Base 也能显式保存；不混淆左右来源', async t => {
  for (const options of [{ rebase: true }, { addAdd: true }]) {
    const f = await fixture(t, options);
    if ('rebase' in options) { assert.equal(f.snapshot.operation.kind, 'rebase'); assert.match(f.snapshot.left!.content, /left/); }
    else assert.equal(f.snapshot.base, null);
    const result = await f.service.saveMergeResult(f.repository, f.snapshot, 'explicit\n', { isDirty: () => false, writeFile: f.writer });
    assert.equal(result.status, 'applied');
  }
});

test('Dirty 文档、冲突标记、不可编码结果不执行写入', async t => {
  const f = await fixture(t); let writes = 0;
  const writeFile = async () => { writes++; };
  await assert.rejects(f.service.saveMergeResult(f.repository, f.snapshot, 'ok\n', { isDirty: () => true, writeFile }), /未保存/);
  for (const text of ['<<<<<<< HEAD\na\n=======\nb\n>>>>>>> branch\n', 'a\0b', '\ud800', 'a\rb']) {
    await assert.rejects(f.service.saveMergeResult(f.repository, f.snapshot, text, { isDirty: () => false, writeFile }));
  }
  assert.equal(writes, 0);
});

test('磁盘、其他索引和操作身份变更均拦截陈旧快照', async t => {
  for (const change of ['disk', 'index', 'operation', 'head'] as const) {
    const f = await fixture(t); let writes = 0;
    if (change === 'disk') await fs.writeFile(path.join(f.root, filename), 'external\n');
    if (change === 'index') { await fs.writeFile(path.join(f.root, 'new.txt'), 'new'); await runGit(['add', '--', 'new.txt'], f.root); }
    if (change === 'operation') await fs.writeFile(path.join(f.root, '.git/MERGE_HEAD'), `${f.snapshot.head}\n`);
    if (change === 'head') await runGit(['update-ref', 'HEAD', 'left'], f.root);
    await assert.rejects(f.service.saveMergeResult(f.repository, f.snapshot, 'result\n', { isDirty: () => false, writeFile: async () => { writes++; } }), /快照已过期/);
    assert.equal(writes, 0);
  }
});

test('符号链接父目录和硬链接目标不允许写入', async t => {
  const f = await fixture(t);
  const outside = path.join(f.root, 'outside'); await fs.mkdir(outside);
  await fs.rename(path.join(f.root, 'src'), path.join(outside, 'src'));
  await fs.symlink(path.join(outside, 'src'), path.join(f.root, 'src'), 'dir');
  await assert.rejects(f.service.saveMergeResult(f.repository, f.snapshot, 'unsafe\n', { isDirty: () => false, writeFile: f.writer }), /符号链接/);
  const hard = await fixture(t);
  await fs.link(path.join(hard.root, filename), path.join(hard.root, 'linked.txt'));
  await assert.rejects(hard.service.saveMergeResult(hard.repository, hard.snapshot, 'unsafe\n', { isDirty: () => false, writeFile: hard.writer }), /硬链接/);
});

test('Git 过滤器和混合行尾路径明确拒绝写回', async t => {
  const f = await fixture(t);
  await fs.writeFile(path.join(f.root, '.gitattributes'), '*.txt filter=custom\n');
  await assert.rejects(f.service.saveMergeResult(f.repository, f.snapshot, 'unsafe\n', { isDirty: () => false, writeFile: f.writer }), /过滤器/);
  await assert.rejects(f.service.saveMergeResult(f.repository, { ...f.snapshot, eol: 'mixed' }, 'unsafe\n', { isDirty: () => false, writeFile: f.writer }), /混合行尾/);
});

test('暂存失败和写入异常保留明确状态，不自动回滚或重复写盘', async t => {
  class FailingAdd extends GitCli {
    override async runText(args: string[], cwd: string): Promise<string> {
      if (args[0] === 'add') throw new GitCliError('git add', 1);
      return super.runText(args, cwd);
    }
  }
  const f = await fixture(t, {}, new GitRepositoryService(new FailingAdd()));
  const result = await f.service.saveMergeResult(f.repository, f.snapshot, 'merged\n', { isDirty: () => false, writeFile: f.writer });
  assert.equal(result.status, 'written-not-staged');
  assert.equal(await fs.readFile(path.join(f.root, filename), 'utf8'), 'merged\n');
  assert.equal((await f.service.getConflicts(f.repository)).some(c => c.path === filename), true);
  const failed = await fixture(t);
  const writeFailed = await failed.service.saveMergeResult(failed.repository, failed.snapshot, 'merged\n', { isDirty: () => false, writeFile: async () => { throw new Error('disk full'); } });
  assert.equal(writeFailed.status, 'written-not-staged');
});

test('暂存期间 HEAD、操作或其他索引变化，不误报保存成功', async t => {
  class ConcurrentAdd extends GitCli {
    constructor(private readonly change: 'head' | 'operation' | 'index') { super(); }
    override async runText(args: string[], cwd: string): Promise<string> {
      const result = await super.runText(args, cwd);
      if (args[0] === 'add') {
        if (this.change === 'head') await super.runText(['update-ref', 'HEAD', 'left'], cwd);
        if (this.change === 'operation') await fs.writeFile(path.join(cwd, '.git/MERGE_HEAD'), await super.runText(['rev-parse', 'HEAD'], cwd));
        if (this.change === 'index') {
          // 文件名含 Tab 且以当前路径结尾，也不能误认为当前文件。
          const other = `other\t${filename}`;
          await fs.mkdir(path.dirname(path.join(cwd, other)), { recursive: true });
          await fs.writeFile(path.join(cwd, other), 'external');
          await super.runText(['add', '--', other], cwd);
        }
      }
      return result;
    }
  }
  for (const change of ['head', 'operation', 'index'] as const) {
    const f = await fixture(t, {}, new GitRepositoryService(new ConcurrentAdd(change)));
    const result = await f.service.saveMergeResult(f.repository, f.snapshot, 'merged\n', { isDirty: () => false, writeFile: f.writer });
    assert.equal(result.status, 'written-not-staged', change);
    assert.equal(await fs.readFile(path.join(f.root, filename), 'utf8'), 'merged\n');
  }
});

test('写回期间操作改变，停止暂存；同一仓库并发写请求被拒绝', async t => {
  const f = await fixture(t);
  const result = await f.service.saveMergeResult(f.repository, f.snapshot, 'merged\n', { isDirty: () => false, writeFile: async (absolute, bytes) => {
    await f.writer(absolute, bytes);
    await fs.writeFile(path.join(f.root, '.git/MERGE_HEAD'), `${f.snapshot.head}\n`);
  } });
  assert.equal(result.status, 'written-not-staged');
  assert.equal((await f.service.getConflicts(f.repository)).some(c => c.path === filename), true);
  const concurrent = await fixture(t);
  let release!: () => void, entered!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  const writing = new Promise<void>(resolve => { entered = resolve; });
  const first = concurrent.service.saveMergeResult(concurrent.repository, concurrent.snapshot, 'ok\n', { isDirty: () => false, writeFile: async (absolute, bytes) => { entered(); await wait; await concurrent.writer(absolute, bytes); } });
  await writing;
  try {await assert.rejects(concurrent.service.saveMergeResult(concurrent.repository, concurrent.snapshot, 'other\n', { isDirty: () => false, writeFile: concurrent.writer }), /已有写操作/);}
  finally {release();}
  assert.equal((await first).status, 'applied');
});
