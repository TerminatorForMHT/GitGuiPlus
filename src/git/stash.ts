import type { SavedEntry, GuiRepository } from '../guiContracts';
import { GitOperations } from './operations';
import { pathspec } from './statusParsers';
import type { GitRunOptions } from './cli';
export class StashService {
  constructor(private readonly ops = new GitOperations()) {}
  async list(root: string): Promise<SavedEntry[]> {
    const text = await this.ops.git.runText(['stash','list','--format=%H%x00%gs%x00%aI'],root);
    return text.trimEnd().split('\n').filter(Boolean).map(row => {
      const [id,name,date] = row.split('\0');
      if (!/^[a-f0-9]{40,64}$/.test(id) || !name || !date) throw new Error('Stash 列表格式无效。');
      return {id,name,date};
    });
  }
  async save(root: string,state: GuiRepository,paths: string[],name: string,untracked: boolean,options: GitRunOptions = {}): Promise<void> {
    if (!state.head || state.operation !== 'unknown' || state.files.some(f => f.conflict)) throw new Error('当前仓库状态不能保存 stash。');
    const selected = this.ops.selected(state,paths);
    if (!untracked && state.files.some(f => f.untracked && selected.includes(f.path))) throw new Error('所选包含未跟踪文件，请开启包含未跟踪。');
    for (const p of selected) await this.ops.writable(root,p);
    await this.ops.git.runText(['stash','push',...(untracked ? ['--include-untracked'] : []),'--message',name,'--',...selected.map(pathspec)],root,options);
  }
  async apply(root: string,id: string,pop: boolean,index: boolean,options: GitRunOptions = {}): Promise<void> {
    await this.find(root,id);
    await this.ops.git.runText(['stash','apply',...(index ? ['--index'] : []),id],root,options);
    if (pop) await this.drop(root,id,options);
  }
  private async find(root: string,id: string): Promise<string> {
    if (!/^[a-f0-9]{40,64}$/.test(id)) throw new Error('Stash 标识无效。');
    const list = await this.list(root), matches = list.map((r,i) => r.id === id ? i : -1).filter(i => i >= 0);
    if (matches.length !== 1) throw new Error('Stash 已变化或身份不唯一，请刷新。');
    return `stash@{${matches[0]}}`;
  }
  async drop(root: string,id: string,options: GitRunOptions = {}): Promise<void> {
    const ref = await this.find(root,id);
    if (await this.ops.resolve(root,ref) !== id) throw new Error('Stash 列表发生变化，未删除。');
    await this.ops.git.runText(['stash','drop',ref],root,options);
  }
  async preview(root: string,id: string): Promise<string> {
    await this.find(root,id);
    return this.ops.git.runText(['stash','show','--include-untracked','--patch','--no-color',id],root,{maxBytes:4*1024*1024});
  }
}
