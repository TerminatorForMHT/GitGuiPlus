import test from 'node:test';
import assert from 'node:assert/strict';
import type * as vscode from 'vscode';
import { renderWebviewHtml } from '../src/panels/webviewHtml';

const uri = (value: string): vscode.Uri => ({ toString: () => value }) as vscode.Uri;

test('Webview HTML 使用本地资源和受限 CSP', () => {
  const html = renderWebviewHtml(
    { cspSource: 'vscode-webview:' } as vscode.Webview,
    '合并 <测试>',
    {
      script: uri('vscode-webview:media/merge.js'),
      style: uri('vscode-webview:media/merge.css'),
      editorWorkerUrl: 'vscode-webview:media/workers/editor-worker.js',
    },
  );
  assert.match(html, /default-src 'none'/);
  assert.match(html, /script-src 'nonce-[A-Za-z0-9+/=]+'/);
  assert.match(html, /font-src vscode-webview: data:/, 'Monaco codicon 使用内联字体');
  assert.doesNotMatch(html, /unsafe-eval/);
  assert.doesNotMatch(html, /https:\/\//);
  assert.match(html, /合并 &lt;测试&gt;/);
  assert.match(html, /media\/workers\/editor-worker\.js/);
});

test('内联启动配置不能闭合 script 标签', () => {
  const html = renderWebviewHtml(
    { cspSource: 'vscode-webview:' } as vscode.Webview,
    '合并',
    {
      script: uri('vscode-webview:media/merge.js'),
      style: uri('vscode-webview:media/merge.css'),
      editorWorkerUrl: 'vscode-webview:worker.js</script><script>alert(1)</script>',
    },
  );
  assert.doesNotMatch(html, /worker\.js<\/script><script>alert/);
  assert.match(html, /\\u003c\/script/);
});
