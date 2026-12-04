import { GitOperations } from './operations';
import { parseNameStatus } from './parsers';
import { pathspec, safePath } from './statusParsers';
export interface HistoryCommit { hash: string; subject: string; author: string; date: string }
export class GitHistory {
  constructor(private readonly ops = new GitOperations()) {}
  async list(root: string,ref = 'HEAD',file?: string,offset = 0): Promise<HistoryCommit[]> {
    if (!Number.isInteger(offset) || offset < 0 || offset > 100000) throw new Error('分页参数无效。');
    const hash = await this.ops.resolve(root,ref);
    const output = await this.ops.git.runText(['log',hash,'--max-count=50',`--skip=${offset}`,
      '--format=%H%x00%s%x00%an%x00%aI',...(file ? ['--follow','--',pathspec(file)] : [])],root);
    return output.trimEnd().split('\n').filter(Boolean).map(row => {
      const [hash,subject,author,date] = row.split('\0');
      return {hash,subject,author,date};
    });
  }
  async files(root:string,ref:string) {
    const hash=await this.ops.resolve(root,ref);
    return parseNameStatus(await this.ops.git.runBuffer(['show','--format=','--name-status','-z','--find-renames','--diff-merges=first-parent','--no-ext-diff','--no-textconv',hash],root));
  }
  async detail(root: string,ref: string,file?: string): Promise<string> {
    const hash = await this.ops.resolve(root,ref);
    return this.ops.git.runText(['show','--format=fuller','--no-ext-diff','--no-textconv','--no-color',hash,
      ...(file ? ['--',pathspec(file)] : [])],root,{maxBytes:4*1024*1024});
  }
  async blame(root: string,file: string): Promise<string> {
    return this.ops.git.runText(['blame','--line-porcelain','--',safePath(file)],root,{maxBytes:4*1024*1024});
  }
  async selection(root: string,file: string,start: number,end: number): Promise<string> {
    if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < start) throw new Error('选区行号无效。');
    const tracked = await this.ops.git.runText(['ls-files','--error-unmatch','--',pathspec(file)],root);
    if (!tracked) throw new Error('选区历史只支持已跟踪文件。');
    return this.ops.git.runText(['log','--no-color','--max-count=50',`-L${start},${end}:${safePath(file)}`],root,{maxBytes:4*1024*1024});
  }
}
