import { randomBytes } from 'node:crypto';
import type * as vscode from 'vscode';

interface WebviewAssets {
  script: vscode.Uri;
  style: vscode.Uri;
  editorWorkerUrl?: string;
}

export function renderWebviewHtml(webview: vscode.Webview, title: string, assets: WebviewAssets): string {
  const nonce = randomBytes(16).toString('base64');
  const configuration = assets.editorWorkerUrl
    ? `window.gitGuiPlus = ${JSON.stringify({ editorWorkerUrl: assets.editorWorkerUrl }).replace(/</g, '\\u003c')};`
    : '';
  return `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${webview.cspSource} data:; style-src ${webview.cspSource} 'unsafe-inline'; font-src ${webview.cspSource} data:; script-src 'nonce-${nonce}'; worker-src ${webview.cspSource} blob:; connect-src 'none';">
  <link rel="stylesheet" href="${assets.style.toString()}">
  <title>${escapeHtml(title)}</title>
</head>
<body>
  <div id="app"></div>
  <script nonce="${nonce}">${configuration}</script>
  <script nonce="${nonce}" src="${assets.script.toString()}"></script>
</body>
</html>`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, character => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[character] ?? character);
}
