import * as esbuild from 'esbuild';
import { resolve, join } from 'node:path';
import { artifactDirectory } from './demo-repo.mjs';
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';

const watch = process.argv.includes('--watch');
const production = process.argv.includes('--production');
if (watch && production) throw new Error('生产构建不能使用 watch 模式。');
const shared = {
  bundle: true,
  sourcemap: !production,
  minify: production,
  metafile: true,
  legalComments: 'eof',
  logLevel: 'info',
  target: ['es2023'],
  alias: {
    'monaco-editor': resolve('node_modules/monaco-editor'),
  },
};

const configs = [
  {
    ...shared,
    entryPoints: ['src/github/credentialsHelper.ts'],
    outfile: 'dist/credentials-helper.js',
    platform: 'node',
    format: 'cjs',
  },
  {
    ...shared,
    entryPoints: ['src/domain/mergeWorker.ts'],
    outfile: 'dist/merge-worker.js',
    platform: 'node',
    format: 'cjs',
  },
  {
    ...shared,
    entryPoints: ['src/extension.ts'],
    outfile: 'dist/extension.js',
    external: ['vscode'],
    platform: 'node',
    format: 'cjs',
  },
  {
    ...shared,
    entryPoints: {
      merge: 'src/webviews/merge/main.ts',
      compare: 'src/webviews/compare/main.ts',
      gui: 'src/webviews/gui/main.ts',
    },
    outdir: 'media',
    platform: 'browser',
    format: 'iife',
    loader: {
      '.ttf': 'file',
      '.woff': 'file',
      '.woff2': 'file',
    },
    assetNames: 'assets/[name]-[hash]',
  },
  {
    ...shared,
    entryPoints: {
      'editor-worker': 'monaco-editor/esm/vs/editor/editor.worker.js',
    },
    outdir: 'media/workers',
    platform: 'browser',
    format: 'iife',
  },
];

const contexts = await Promise.all(configs.map(config => esbuild.context(config)));
const outputs = new Set();
const inputs = new Set();
for (const context of contexts) {
  const result = await context.rebuild();
  Object.keys(result.metafile.outputs).forEach(path => outputs.add(path));
  Object.keys(result.metafile.inputs).forEach(path => inputs.add(path));
  if (watch) {
    await context.watch();
  } else {
    await context.dispose();
  }
}

await mkdir('media', { recursive: true });
await copyFile('resources/git-gui-plus.svg', 'media/git-gui-plus.svg');
outputs.add('media/git-gui-plus.svg');

// 保留实际进入运行包的依赖许可证；不为项目本身选择许可证。
const noticePaths = ['LICENSE', 'ThirdPartyNotices.txt'];
const licenses = new Set();
const dependencies = new Set([...inputs].map(input => input.match(/^node_modules\/(?:@[^/]+\/)?[^/]+/)?.[0]).filter(Boolean));
for (const dependency of dependencies) {
  const manifest = JSON.parse(await readFile(`${dependency}/package.json`, 'utf8'));
  const destination = `media/licenses/${manifest.name.replaceAll('/', '__')}`;
  await mkdir(destination, { recursive: true });
  for (const notice of noticePaths) {
    try {
      await copyFile(`${dependency}/${notice}`, `${destination}/${notice}`);
      licenses.add(`${destination}/${notice}`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      if (notice === 'LICENSE') throw new Error(`缺少 ${manifest.name} 的许可证。`);
    }
  }
}
await mkdir(artifactDirectory, { recursive: true });
await writeFile(join(artifactDirectory, 'build-manifest.json'), JSON.stringify({
  production,
  outputs: [...outputs].filter(path => !path.endsWith('.map')).sort(),
  licenses: [...licenses].sort(),
}, null, 2) + '\n');
