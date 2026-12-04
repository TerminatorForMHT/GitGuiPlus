import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { devNull } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const version = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')).version;
export const artifactDirectory = resolve(root, process.env.GGP_ARTIFACTS ?? `artifacts/${version}`);
export const demoFiles = ['src/settings.txt', '示例/中文 空格.txt', 'samples/bom-crlf.txt'];

export function gitEnvironment() {
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')));
  return { ...env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: devNull, GIT_CONFIG_SYSTEM: devNull,
    GIT_TERMINAL_PROMPT: '0', GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' };
}

export function git(cwd, args, expectedCode = 0) {
  try {
    const output = execFileSync('git', ['-c', 'user.name=Git GUI Plus Demo', '-c', 'user.email=demo@example.invalid',
      '-c', 'commit.gpgSign=false', '-c', 'tag.gpgSign=false', '-c', `core.hooksPath=${devNull}`,
      '-c', 'core.autocrlf=false', '-c', 'rerere.enabled=false', ...args],
    { cwd, env: gitEnvironment(), encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 });
    if (expectedCode !== 0) throw new Error('预期发生冲突，但 Git 操作成功了。');
    return output;
  } catch (error) {
    if (expectedCode !== 0 && error.status === expectedCode) return error.stdout;
    throw error;
  }
}

async function put(repo, path, content) {
  await mkdir(dirname(join(repo, path)), { recursive: true });
  await writeFile(join(repo, path), content);
}

async function init(repo) {
  await mkdir(repo);
  git(repo, ['init', '-b', 'main']);
}

function commit(repo, message) {
  git(repo, ['add', '--all']);
  git(repo, ['commit', '-m', message]);
}

function sample(side, bom = false) {
  const lines = ['标题：合并演示', `theme=${side}`, '稳定内容', '保留这一行', `来源：${side}`, '结束'];
  return (bom ? '\ufeff' : '') + lines.join(bom ? '\r\n' : '\n') + (bom ? '\r\n' : '\n');
}

// 只接受全新目录；重跑创建新目录，不清理、覆盖或中止任何现有仓库。
export async function createDemo(destination) {
  destination = resolve(destination);
  await mkdir(destination);
  const repositories = Object.fromEntries(['merge', 'rebase', 'add-add', 'compare'].map(name => [name, join(destination, name)]));
  const merge = repositories.merge;
  await init(merge);
  for (const path of demoFiles) await put(merge, path, sample('base', path.endsWith('crlf.txt')));
  commit(merge, '基础版本');
  git(merge, ['switch', '-c', 'incoming']);
  for (const path of demoFiles) await put(merge, path, sample('incoming', path.endsWith('crlf.txt')));
  commit(merge, '传入版本');
  git(merge, ['switch', 'main']);
  for (const path of demoFiles) await put(merge, path, sample('current', path.endsWith('crlf.txt')));
  commit(merge, '当前版本');
  git(merge, ['merge', '--no-edit', 'incoming'], 1);
  // 演示磁盘 BOM/CRLF 保留；不更改索引中的三个来源版本。
  const conflicted = await readFile(join(merge, demoFiles[2]), 'utf8');
  await put(merge, demoFiles[2], '\ufeff' + conflicted.replaceAll('\ufeff', '').replace(/\r?\n/g, '\r\n'));

  const rebase = repositories.rebase;
  await init(rebase);
  await put(rebase, demoFiles[0], sample('base'));
  commit(rebase, '基础版本');
  git(rebase, ['switch', '-c', 'topic']);
  await put(rebase, demoFiles[0], sample('replayed'));
  commit(rebase, '待重放提交');
  git(rebase, ['switch', 'main']);
  await put(rebase, demoFiles[0], sample('upstream'));
  commit(rebase, '上游提交');
  git(rebase, ['switch', 'topic']);
  git(rebase, ['rebase', 'main'], 1);

  const add = repositories['add-add'];
  await init(add);
  await put(add, 'anchor.txt', '独立新增文件示例\n');
  commit(add, '基础版本');
  git(add, ['switch', '-c', 'incoming']);
  await put(add, 'new.txt', 'incoming\n');
  commit(add, '传入新增');
  git(add, ['switch', 'main']);
  await put(add, 'new.txt', 'current\n');
  commit(add, '当前新增');
  git(add, ['merge', '--no-edit', 'incoming'], 1);

  const compare = repositories.compare;
  await init(compare);
  await put(compare, 'old.txt', '用于重命名识别的完整稳定内容\n');
  await put(compare, 'deleted.txt', '待删除\n');
  await put(compare, 'settings.txt', 'base\n');
  commit(compare, '基础版本');
  git(compare, ['switch', '-c', 'feature']);
  git(compare, ['mv', 'old.txt', 'renamed.txt']);
  git(compare, ['rm', 'deleted.txt']);
  await put(compare, '示例/新增.txt', 'feature\n');
  await put(compare, 'settings.txt', 'feature\n');
  await put(compare, 'binary.bin', Buffer.from([0, 1, 2, 3]));
  commit(compare, '目标分支：新增、删除、修改、重命名');
  git(compare, ['switch', 'main']);
  await put(compare, 'current-only.txt', 'current\n');
  commit(compare, '当前分支独有提交');

  const workspace = join(destination, 'git-gui-plus.code-workspace');
  await writeFile(workspace, JSON.stringify({
    folders: Object.keys(repositories).map(name => ({ path: name })),
    settings: { 'git.openRepositoryInParentFolders': 'never' },
  }, null, 2) + '\n');
  return { destination, repositories, workspace };
}

export async function newDemo() {
  await mkdir(join(root, '.demo'), { recursive: true });
  const session = await mkdtemp(join(root, '.demo', 'session-'));
  return createDemo(join(session, 'repositories'));
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const demo = await newDemo();
  console.log(`演示工作区：${demo.workspace}\n包含 Merge、Rebase、无 Base 的 add/add 和干净分支比较仓库。`);
}
