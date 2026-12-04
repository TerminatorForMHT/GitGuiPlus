import * as path from 'node:path';
import { GitCli } from './cli';

// 同一 commonGitDir 的所有工作树共用写入守卫，不宣称跨进程锁定。
export class GitCoordinator {
  private readonly active = new Set<string>();
  private readonly listeners = new Set<() => void>();
  onChange(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private emit(): void { for (const listener of this.listeners) listener(); }
  async run<T>(root: string, operation: () => Promise<T>, git = new GitCli()): Promise<T> {
    const common = (await git.runText(['rev-parse', '--git-common-dir'], root)).trimEnd();
    const key = path.resolve(root, common);
    if (this.active.has(key)) throw new Error('该仓库或共享工作树已有写操作，请稍后重试。');
    this.active.add(key);
    this.emit();
    try { return await operation(); } finally { this.active.delete(key); this.emit(); }
  }
  get busy(): boolean { return this.active.size > 0; }
}
export const gitCoordinator = new GitCoordinator();
