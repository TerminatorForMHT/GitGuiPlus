import * as esbuild from 'esbuild';
import { resolve } from 'node:path';

const watch = process.argv.includes('--watch');
const shared = {
  bundle: true,
  sourcemap: true,
  logLevel: 'info',
  target: ['es2023'],
  alias: {
    'monaco-editor': resolve('node_modules/monaco-editor'),
  },
};

const configs = [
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
for (const context of contexts) {
  await context.rebuild();
  if (watch) {
    await context.watch();
  } else {
    await context.dispose();
  }
}
