import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import type { Repository } from '../contracts';
import type { GuiRepository, SavedEntry } from '../guiContracts';
import { GitOperations, digest } from './operations';
import { pathspec, safePath } from './statusParsers';
import type { GitRunOptions } from './cli';
const checkCancelled = (options: GitRunOptions) => {if (options.signal?.aborted) throw new Error('搁置操作已取消，备份保留，请检查各文件实际状态。');};
interface ShelfFile { path: string; bytes: string | null; mode: number; index: string; base: string; indexBytes?: string; bytesHash?: string }
interface ShelfRecord { version: 1; id: string; repositoryId: string; name: string; date: string; head: string | null; files: ShelfFile[]; patch: string; indexPatch: string }
export class ShelfService {
  constructor(private readonly storage: string, private readonly ops = new GitOperations()) {}
  private directory(repo: Repository): string {
    if (!/^[a-zA-Z0-9_-]+$/.test(repo.id)) throw new Error('仓库标识无效。');
    return path.join(this.storage,'shelves',repo.id);
  }
  private location(repo: Repository,id: string): string {
    if (!/^[a-f0-9-]{36}$/.test(id)) throw new Error('搁置标识无效。');
    return path.join(this.directory(repo),`${id}.json`);
  }
  async list(repo: Repository): Promise<SavedEntry[]> {
    const dir = this.directory(repo);
    const names = await fs.readdir(dir).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return []; throw e; });
    const rows = await Promise.all(names.filter(n => n.endsWith('.json')).map(async n => {
      const record = await this.read(repo,n.slice(0,-5));
      return { id: record.id, name: record.name, date: record.date, paths: record.files.map(f => f.path) };
    }));
    return rows.sort((a,b) => b.date.localeCompare(a.date));
  }
  private async read(repo: Repository,id: string): Promise<ShelfRecord> {
    const file = this.location(repo,id);
    if ((await fs.stat(file)).size > 96 * 1024 * 1024) throw new Error('搁置记录超过安全预算。');
    const r = JSON.parse(await fs.readFile(file,'utf8')) as ShelfRecord;
    if (r.version !== 1 || r.id !== id || r.repositoryId !== repo.id || !Array.isArray(r.files)) throw new Error('搁置记录无效。');
    for (const f of r.files) {
      safePath(f.path);
      if (!Number.isInteger(f.mode) || !(f.bytes === null || typeof f.bytes === 'string')
        || !/^(?:\d{6} [a-f0-9]{40,64} 0\t[^\0]+\0)?$/.test(f.index)
        || typeof f.base !== 'string') throw new Error('搁置文件记录损坏。');
      if (f.index && f.index.slice(f.index.indexOf('\t')+1,-1) !== f.path) throw new Error('搁置索引路径不一致。');
      if (f.indexBytes !== undefined && typeof f.indexBytes !== 'string') throw new Error('搁置索引字节无效。');
      if (f.bytesHash && digest(f.bytes === null ? '' : Buffer.from(f.bytes,'base64')) !== f.bytesHash) throw new Error('搁置文件字节校验失败。');
    }
    return r;
  }
  private async write(repo: Repository,r: ShelfRecord): Promise<void> {
    const dir = this.directory(repo);
    await fs.mkdir(dir,{recursive:true,mode:0o700});
    const target = this.location(repo,r.id), temp = `${target}.${randomUUID()}.tmp`;
    const content = JSON.stringify(r);
    const handle = await fs.open(temp,'wx',0o600);
    try { await handle.writeFile(content); await handle.sync(); } finally { await handle.close(); }
    await fs.rename(temp,target);
    if (digest(await fs.readFile(target)) !== digest(content)) throw new Error('搁置备份校验失败，未继续清除。');
  }
  private async treeEntry(root: string, head: string | null, name: string): Promise<string> {
    if (!head) return '';
    return this.ops.git.runText(['ls-tree','-z',head,'--',pathspec(name)],root);
  }
  async save(repo: Repository,state: GuiRepository,paths: string[],name: string,clear = true,options: GitRunOptions = {}): Promise<SavedEntry> {
    checkCancelled(options);
    if (state.operation !== 'unknown' || state.files.some(f => f.conflict)) throw new Error('进行中的 Git 操作不能搁置，请先完成或中止。');
    const selected = paths.length || clear ? this.ops.selected(state,paths) : [];
    await this.ops.assertSnapshot(repo,state.snapshotId);
    const files: ShelfFile[] = [];
    let size = 0;
    for (const p of selected) {
      const absolute = await this.ops.writable(repo.rootPath,p);
      const bytes = await fs.readFile(absolute).catch((e: NodeJS.ErrnoException) => { if (e.code === 'ENOENT') return null; throw e; });
      size += bytes?.length ?? 0;
      if (size > 32 * 1024 * 1024) throw new Error('选中文件超过 32 MiB 搁置预算，未清除任何内容。');
      const stat = await fs.stat(absolute).catch(() => null);
      const index = await this.ops.git.runText(['ls-files','--stage','-z','--',pathspec(p)],repo.rootPath);
      if (index && !/^100(?:644|755) [a-f0-9]{40,64} 0\t/.test(index)) throw new Error('搁置暂不支持子模块或特殊索引类型。');
      const indexBytes = index ? await this.ops.git.runBuffer(['cat-file','blob',index.split(' ')[1]],repo.rootPath) : undefined;
      size += indexBytes?.length ?? 0;
      if (size > 32 * 1024 * 1024) throw new Error('工作区与索引字节超过搁置预算，未清除任何内容。');
      files.push({path:p,bytes:bytes?.toString('base64') ?? null,mode:stat?.mode ?? 0o644,index,base:await this.treeEntry(repo.rootPath,state.head,p),indexBytes:indexBytes?.toString('base64'),bytesHash:digest(bytes ?? '')});
    }
    const diffArgs = ['diff','--binary','--full-index','--no-ext-diff','--no-textconv','--no-color'];
    const patch = state.head && selected.length ? await this.ops.git.runText([...diffArgs,state.head,'--',...selected.map(pathspec)],repo.rootPath) : '';
    const indexPatch = selected.length ? await this.ops.git.runText([...diffArgs,'--cached',...(state.head ? [state.head] : []),'--',...selected.map(pathspec)],repo.rootPath) : '';
    const r: ShelfRecord = {version:1,id:randomUUID(),repositoryId:repo.id,name:name.trim() || '未命名搁置',date:new Date().toISOString(),head:state.head,files,patch,indexPatch};
    await this.write(repo,r);
    await this.ops.assertSnapshot(repo,state.snapshotId);
    checkCancelled(options);
    if (clear) {
      const tracked = files.filter(f => f.base).map(f => f.path);
      if (tracked.length) await this.ops.git.runText(['restore','--staged','--worktree',`--source=${state.head}`,'--',...tracked.map(pathspec)],repo.rootPath,options);
      for (const f of files.filter(f => !f.base)) {
        checkCancelled(options);
        if (f.index) await this.ops.git.runText(['update-index','--force-remove','--',f.path],repo.rootPath);
        if (f.bytes !== null) {
          const absolute = await this.ops.writable(repo.rootPath,f.path);
          if (digest(await fs.readFile(absolute)) !== digest(Buffer.from(f.bytes,'base64'))) throw new Error('清除时文件发生变化，搁置已保留，请检查剩余文件。');
          await fs.unlink(absolute);
        }
      }
    }
    return {id:r.id,name:r.name,date:r.date,paths:selected};
  }
  async restore(repo: Repository,id: string,options: GitRunOptions = {}): Promise<void> {
    checkCancelled(options);
    const r = await this.read(repo,id), state = await this.ops.state(repo);
    if (state.operation !== 'unknown') throw new Error('当前有 Git 操作，不能恢复搁置。');
    for (const f of r.files) {
      await this.ops.writable(repo.rootPath,f.path);
      if (state.files.some(x => x.path === f.path || x.oldPath === f.path)
        || await this.treeEntry(repo.rootPath,state.head,f.path) !== f.base) throw new Error(`恢复冲突：${f.path} 已变化。搁置保留，请预览并手动处理。`);
      if (!f.base) {
        try { await fs.lstat(path.resolve(repo.rootPath,f.path)); throw new Error(`恢复目标已存在：${f.path}`); }
        catch (e) { if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e; }
      }
    }
    for (const f of r.files) if (f.index && f.indexBytes !== undefined) {
      const hash = (await this.ops.git.runText(['hash-object','-w','--stdin'],repo.rootPath,{input:Buffer.from(f.indexBytes,'base64')})).trimEnd();
      if (hash !== f.index.split(' ')[1]) throw new Error(`搁置索引字节损坏：${f.path}；未覆盖文件。`);
    }
    await this.ops.assertSnapshot(repo,state.snapshotId);
    for (const f of r.files) {
      checkCancelled(options);
      const absolute = await this.ops.writable(repo.rootPath,f.path);
      if (f.bytes !== null) { await fs.mkdir(path.dirname(absolute),{recursive:true}); await fs.writeFile(absolute,Buffer.from(f.bytes,'base64'),{mode:f.mode & 0o777}); await fs.chmod(absolute,f.mode & 0o777); }
      else await fs.unlink(absolute).catch((e: NodeJS.ErrnoException) => { if (e.code !== 'ENOENT') throw e; });
    }
    const index = r.files.map(f => f.index ? f.index.replace(/ 0\t/,'\t') : `0 ${'0'.repeat(state.head?.length ?? 40)}\t${f.path}\0`).join('');
    checkCancelled(options);
    await this.ops.git.runText(['update-index','-z','--index-info'],repo.rootPath,{...options,input:index});
    // 成功后也保留搁置，删除需用户另行确认。
  }
  async rename(repo: Repository,id: string,name: string): Promise<void> { const r = await this.read(repo,id); r.name = name.trim() || r.name; await this.write(repo,r); }
  async remove(repo: Repository,id: string): Promise<void> { await this.read(repo,id); await fs.unlink(this.location(repo,id)); }
  async preview(repo: Repository,id: string): Promise<string> {
    const r = await this.read(repo,id);
    return `搁置：${r.name}\n原 HEAD：${r.head ?? '无'}\n${r.files.map(f => f.path).join('\n')}\n\n${r.patch}\n\n--- 原暂存区 ---\n${r.indexPatch}`;
  }
}
