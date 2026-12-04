import { randomUUID } from 'node:crypto';
import * as vscode from 'vscode';

export class SnapshotDocuments implements vscode.TextDocumentContentProvider, vscode.Disposable {
  static readonly scheme = 'git-gui-plus';

  private readonly documents = new Map<string, string>();

  static register(context: vscode.ExtensionContext): SnapshotDocuments {
    const provider = new SnapshotDocuments();
    context.subscriptions.push(
      provider,
      vscode.workspace.registerTextDocumentContentProvider(SnapshotDocuments.scheme, provider),
    );
    return provider;
  }

  put(path: string, contents: Buffer | string | null): vscode.Uri {
    const safeName = path.split(/[\\/]/).at(-1)?.replace(/[^\w.\-]/g, '_') || 'snapshot.txt';
    const uri = vscode.Uri.from({
      scheme: SnapshotDocuments.scheme,
      path: `/${randomUUID()}/${safeName}`,
    });
    this.documents.set(uri.toString(), decodeText(contents));
    return uri;
  }

  provideTextDocumentContent(uri: vscode.Uri): string {
    const contents = this.documents.get(uri.toString());
    if (contents === undefined) {
      throw new Error('只读快照不存在或已失效。');
    }
    return contents;
  }

  dispose(): void {
    this.documents.clear();
  }
}

export function decodeText(contents: Buffer | string | null): string {
  if (contents === null) return '';
  if (typeof contents === 'string') {
    return contents;
  }
  if (contents.includes(0)) {
    throw new Error('二进制文件不支持文本 Diff。');
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(contents);
  } catch {
    throw new Error('文件不是可无损解码的 UTF-8 文本。');
  }
}
