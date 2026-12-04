import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import test from 'node:test';
import { listFiles, PackageManager } from '@vscode/vsce';
import { createDemo, demoFiles, git, gitEnvironment, root, artifactDirectory } from './demo-repo.mjs';
import { includedDocuments, requiredRuntime, readVsix, validatePackage, validateGuiContribution, zipPath } from './verify-vsix.mjs';

async function testDirectory() {
  await mkdir(join(root, '.demo'), { recursive: true });
  return mkdtemp(join(root, '.demo', 'tooling-'));
}

const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
function packageFixture() {
  const expected = new Set([...includedDocuments, ...requiredRuntime, 'media/assets/codicon.ttf']);
  const files = new Map([...expected].map(name => [zipPath(name), Buffer.from('本地资源')]));
  files.set('extension/package.json', Buffer.from(JSON.stringify(manifest)));
  files.set('extension.vsixmanifest', Buffer.from(`<Identity Id="${manifest.name}" Publisher="${manifest.publisher}" Version="${manifest.version}" />`));
  files.set('extension/media/git-gui-plus.svg', Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>'));
  files.set('[Content_Types].xml', Buffer.from('<Types/>'));
  files.set('extension/media/merge.css', Buffer.from('a { src: url("assets/codicon.ttf"); }'));
  return { files, expected };
}

test('演示生成拒绝现有目录，并保留其中的文件', async () => {
  const directory = await testDirectory();
  await writeFile(join(directory, 'keep.txt'), '必须保留');
  await assert.rejects(() => createDemo(directory), { code: 'EEXIST' });
  assert.equal(await readFile(join(directory, 'keep.txt'), 'utf8'), '必须保留');
});

test('演示包含隔离 Merge/Rebase/add-add、Unicode、BOM/CRLF 和干净比较仓库', async () => {
  const demo = await createDemo(join(await testDirectory(), 'repositories'));
  const paths = git(demo.repositories.merge, ['diff', '--name-only', '--diff-filter=U', '-z']).split('\0').filter(Boolean).sort();
  assert.deepEqual(paths, [...demoFiles].sort());
  assert(git(demo.repositories.rebase, ['rev-parse', '--git-path', 'rebase-merge']).trim());
  const stages = git(demo.repositories['add-add'], ['ls-files', '-u']);
  assert(!stages.includes(' 1\t'));
  assert(stages.includes(' 2\t') && stages.includes(' 3\t'));
  const bytes = await readFile(join(demo.repositories.merge, demoFiles[2]));
  assert(bytes.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf])));
  assert(!bytes.toString('utf8').replaceAll('\r\n', '').includes('\n'));
  assert.equal(git(demo.repositories.compare, ['status', '--porcelain']), '');
  assert.equal(git(demo.repositories.compare, ['rev-list', '--left-right', '--count', 'main...feature']).trim(), '1\t1');
  const config = await readFile(join(demo.repositories.merge, '.git/config'), 'utf8');
  assert(!config.includes('demo@example.invalid'));
  assert.equal(JSON.parse(await readFile(demo.workspace, 'utf8')).folders.length, 4);
});

test('演示环境不继承外部 Git 仓库和配置注入', () => {
  const names = ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_INDEX_FILE', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'];
  const previous = names.map(name => process.env[name]);
  try {
    names.forEach(name => { process.env[name] = '外部仓库'; });
    const env = gitEnvironment();
    names.forEach(name => assert.equal(env[name], undefined));
    assert.equal(env.GIT_CONFIG_NOSYSTEM, '1');
  } finally {
    names.forEach((name, index) => {
      if (previous[index] === undefined) delete process.env[name];
      else process.env[name] = previous[index];
    });
  }
});

test('实际 vsce 白名单与构建资源一致，旧 source map 不进入安装包', async () => {
  const build = JSON.parse(await readFile(join(artifactDirectory, 'build-manifest.json'), 'utf8'));
  const expected = new Set([...includedDocuments, ...build.outputs, ...build.licenses]);
  const files = await listFiles({ cwd: root, packageManager: PackageManager.None });
  assert.deepEqual(new Set(files), expected);
  assert(files.every(path => !path.endsWith('.map')));
});

test('GUI 清单有独立活动栏和常驻操作，旧的仅 SCM 入口不再合格', () => {
  validateGuiContribution(manifest);
  const old = structuredClone(manifest);
  delete old.contributes.viewsContainers;
  assert.throws(() => validateGuiContribution(old));
  const hidden = structuredClone(manifest);
  hidden.contributes.views.gitGuiPlus[0].visibility = 'hidden';
  assert.throws(() => validateGuiContribution(hidden));
  const uiHost = structuredClone(manifest); uiHost.extensionKind = ['ui'];
  assert.throws(() => validateGuiContribution(uiHost));
  const duplicate = structuredClone(manifest); duplicate.contributes.views.gitGuiPlus.push({id:'gitGuiPlus.repositories',visibility:'visible'});
  assert.throws(() => validateGuiContribution(duplicate));
});

test('安装包验证接受完整运行资源和本地字体', () => {
  const { files, expected } = packageFixture();
  validatePackage(files, expected, manifest);
});

test('安装包验证拒绝缺少 Worker、字体、版本不匹配和开发环境泄漏', () => {
  for (const missing of ['extension/dist/merge-worker.js', 'extension/dist/credentials-helper.js', 'extension/media/gui.js', 'extension/media/gui.css', 'extension/media/assets/codicon.ttf', 'extension/media/git-gui-plus.svg']) {
    const { files, expected } = packageFixture();
    files.delete(missing);
    assert.throws(() => validatePackage(files, expected, manifest));
  }
  for (const path of ['extension/.tools/node', 'extension/.demo/repo/.git/config', 'extension/src/source.ts', 'extension/media/merge.js.map']) {
    const { files, expected } = packageFixture();
    files.set(path, Buffer.from('不应分发'));
    assert.throws(() => validatePackage(files, expected, manifest));
  }
  const { files, expected } = packageFixture();
  assert.throws(() => validatePackage(files, expected, { ...manifest, version: '9.9.9' }));
});

test('ZIP 校验拒绝非 ZIP 内容，不解压或执行内容', async () => {
  const path = join(await testDirectory(), 'invalid.vsix');
  await writeFile(path, '不是 ZIP');
  await assert.rejects(() => readVsix(path));
});
