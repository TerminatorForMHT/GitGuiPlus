import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { basename, join, posix, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import yauzl from 'yauzl';
import { root, artifactDirectory } from './demo-repo.mjs';

export const requiredRuntime = [
  'dist/extension.js', 'dist/merge-worker.js', 'dist/credentials-helper.js', 'media/gui.js', 'media/gui.css', 'media/merge.js', 'media/compare.js',
  'media/merge.css', 'media/compare.css', 'media/workers/editor-worker.js', 'media/git-gui-plus.svg',
  'media/licenses/monaco-editor/LICENSE', 'media/licenses/monaco-editor/ThirdPartyNotices.txt',
];
export const includedDocuments = ['package.json', 'README.md', 'docs/prototype-design.md',
  'docs/implementation-plan.md', 'docs/design.html'];

// vsce 将 README.md 规范化为 extension/readme.md，正文保持不变。
export const zipPath = name => `extension/${name === 'README.md' ? 'readme.md' : name}`;

export async function expectedPackageFiles() {
  const build = JSON.parse(await readFile(join(artifactDirectory, 'build-manifest.json'), 'utf8'));
  assert.equal(build.production, true, '必须先运行生产构建。');
  return new Set([...includedDocuments, ...build.outputs, ...build.licenses]);
}

export function validateGuiContribution(manifest) {
  const container = manifest.contributes?.viewsContainers?.activitybar?.find(item => item.id === 'gitGuiPlus');
  assert(container, '缺少独立 Git GUI Plus 活动栏入口。');
  assert.equal(container.icon, 'media/git-gui-plus.svg');
  const views = manifest.contributes.views.gitGuiPlus;
  assert.deepEqual(manifest.extensionKind, ['workspace'], 'Git 后端必须运行于工作区宿主。');
  assert.equal(views?.length, 1, '只允许单一轻量工作台入口。');
  assert(views?.some(view => view.id === 'gitGuiPlus.workbench' && view.visibility === 'visible'), '缺少可见工作台入口。');
  for (const id of ['open','openWorkbench','openCommit','checkout','stage','history','shelfSave','stashSave','githubAccounts','githubClone','githubShare']) {
    assert(manifest.contributes.commands.some(command => command.command === `gitGuiPlus.${id}`), `缺少图形功能命令：${id}`);
  }
  assert.equal(manifest.contributes.menus['gitGuiPlus.githubMenu']?.length, 3, 'GitHub 菜单仅允许账户、克隆、共享三项。');
}

export function validatePackage(files, expected, manifest) {
  for (const path of requiredRuntime) assert(files.has(`extension/${path}`), `安装包缺少 ${path}`);
  for (const path of expected) assert(files.has(zipPath(path)), `安装包缺少构建文件 ${path}`);
  assert(files.has('extension.vsixmanifest'), '缺少 VSIX 清单。');
  assert(files.has('[Content_Types].xml'), '缺少 ZIP 内容类型声明。');
  for (const [path, content] of files) {
    assert(!path.includes('\\') && !path.startsWith('/') && !path.split('/').includes('..'), `非法 ZIP 路径：${path}`);
    if (path.endsWith('/')) continue;
    if (path === 'extension.vsixmanifest' || path === '[Content_Types].xml') continue;
    const source = path === 'extension/readme.md' ? 'README.md' : path.slice(10);
    assert(path.startsWith('extension/') && expected.has(source), `不允许打入安装包：${path}`);
    assert(content.length > 0, `空资源：${path}`);
    assert(!/\.(map|ts|vsix)$/.test(path), `不允许打入开发文件：${path}`);
  }
  const packaged = JSON.parse(files.get('extension/package.json').toString('utf8'));
  assert.equal(packaged.name, manifest.name);
  assert.equal(packaged.publisher, manifest.publisher);
  assert.equal(packaged.version, manifest.version);
  assert.equal(packaged.main, './dist/extension.js');
  assert.equal(packaged.engines.vscode, manifest.engines.vscode);
  validateGuiContribution(packaged);
  assert.deepEqual(packaged.contributes, manifest.contributes, 'GUI 入口声明与当前清单不一致。');
  assert(files.get('extension/media/git-gui-plus.svg').toString('utf8').includes('<svg'), '侧栏图标不是有效 SVG 资源。');
  const vsixManifest = files.get('extension.vsixmanifest').toString('utf8');
  for (const [key, value] of Object.entries({ Id: manifest.name, Publisher: manifest.publisher, Version: manifest.version })) {
    assert(vsixManifest.includes(`${key}="${value}"`), `VSIX 身份不匹配：${key}`);
  }
  for (const name of ['merge', 'compare', 'gui']) {
    const css = files.get(`extension/media/${name}.css`).toString('utf8');
    for (const match of css.matchAll(/url\(\s*["']?([^"')\s]+)["']?\s*\)/g)) {
      if (match[1].startsWith('data:')) continue;
      assert(!/^[a-z]+:/i.test(match[1]), 'Webview 资源不能来自远端。');
      const path = posix.normalize(posix.join('extension/media', decodeURIComponent(match[1])));
      assert(files.has(path), `CSS 资源缺失：${path}`);
    }
  }
}

export function readVsix(path) {
  return new Promise((resolveZip, reject) => {
    yauzl.open(path, { lazyEntries: true, validateEntrySizes: true }, (error, zip) => {
      if (error) return reject(error);
      const files = new Map();
      let total = 0;
      const fail = error => { zip.close(); reject(error); };
      zip.on('error', fail);
      zip.on('end', () => resolveZip(files));
      zip.on('entry', entry => {
        try {
          assert(files.size < 1000, 'ZIP 文件数超过预算。');
          assert(!files.has(entry.fileName), `ZIP 中存在重复资源：${entry.fileName}`);
          assert(!entry.fileName.includes('\\') && !entry.fileName.startsWith('/')
            && !entry.fileName.split('/').includes('..'), 'ZIP 路径越界。');
          const type = (entry.externalFileAttributes >>> 16) & 0xf000;
          assert(type === 0 || type === 0x8000 || type === 0x4000, 'ZIP 不允许符号链接或特殊文件。');
          total += entry.uncompressedSize;
          assert(entry.uncompressedSize <= 64 * 1024 * 1024 && total <= 128 * 1024 * 1024, 'ZIP 内容超出预算。');
          if (entry.fileName.endsWith('/')) {
            files.set(entry.fileName, Buffer.alloc(0));
            zip.readEntry();
            return;
          }
          zip.openReadStream(entry, (error, stream) => {
            if (error) return fail(error);
            const chunks = [];
            stream.on('data', chunk => chunks.push(chunk));
            stream.on('error', fail);
            stream.on('end', () => {
              files.set(entry.fileName, Buffer.concat(chunks));
              zip.readEntry();
            });
          });
        } catch (error) { fail(error); }
      });
      zip.readEntry();
    });
  });
}

export async function verifyVsix(path) {
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  path ??= join(artifactDirectory, `${manifest.name}-${manifest.version}.vsix`);
  path = resolve(path);
  const expected = await expectedPackageFiles();
  const files = await readVsix(path);
  validatePackage(files, expected, manifest);
  for (const name of expected) {
    assert(files.get(zipPath(name)).equals(await readFile(join(root, name))), `资源与当前构建不同：${name}`);
  }
  const bytes = await readFile(path);
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  await writeFile(`${path}.sha256`, `${sha256}  ${basename(path)}\n`);
  const report = { file: basename(path), version: manifest.version, size: bytes.length, sha256, files: [...files.keys()].sort() };
  await writeFile(`${path}.report.json`, JSON.stringify(report, null, 2) + '\n');
  console.log(`VSIX 校验通过：${path}\n${bytes.length} 字节，${files.size} 项资源\nSHA256：${sha256}`);
  return report;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await verifyVsix(process.argv[2]);
