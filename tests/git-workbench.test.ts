import assert from 'node:assert/strict';
import test from 'node:test';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { GitCli, type GitRunOptions } from '../src/git/cli';
import { GitOperations } from '../src/git/operations';
import { GitRepositoryService } from '../src/git/repository';
import { ShelfService } from '../src/git/shelf';
import { StashService } from '../src/git/stash';
import { GitCoordinator } from '../src/git/coordinator';
import { parseStatus, safePath, safeRemoteUrl } from '../src/git/statusParsers';
import { isGuiRequest, guiActions } from '../src/guiContracts';
import { GitHistory } from '../src/git/history';
class TestCli extends GitCli {
  override runBuffer(args: string[],cwd: string,options: GitRunOptions = {}): Promise<Buffer> {
    return super.runBuffer(args,cwd,{...options,env:{GIT_AUTHOR_NAME:'GUI 测试',GIT_AUTHOR_EMAIL:'gui@example.invalid',
      GIT_COMMITTER_NAME:'GUI 测试',GIT_COMMITTER_EMAIL:'gui@example.invalid',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_EDITOR:'true',...options.env}});
  }
}
async function fixture(initial = true) {
  await fs.mkdir('.demo',{recursive:true});
  const dir = await fs.mkdtemp(path.resolve('.demo','workbench-'));
  const root = path.join(dir,'repo'); await fs.mkdir(root);
  const git = new TestCli(), ops = new GitOperations(git);
  await git.runText(['init','--initial-branch=main'],root);
  if (initial) {
    await fs.writeFile(path.join(root,'a.txt'),'base\n');await fs.writeFile(path.join(root,'b.txt'),'base\n');
    await git.runText(['add','--','a.txt','b.txt'],root);await git.runText(['commit','-m','初始'],root);
  }
  const repo = (await new GitRepositoryService(git).discover([root]))[0];
  return {dir,root,git,ops,repo,shelf:new ShelfService(path.join(dir,'storage'),ops),stash:new StashService(ops)};
}
test('协议拒绝未知动作、路径数量超限、伪造附加字段和 NUL',() => {
  const req = {type:'guiRequest',version:1,sessionId:'s',requestId:'r',action:'stage',paths:['a']};
  assert(isGuiRequest(req));
  assert(!isGuiRequest({...req,action:'shell'}));assert(!isGuiRequest({...req,command:'git reset'}));
  assert(!isGuiRequest({...req,paths:['a\0b']}));assert(!isGuiRequest({...req,paths:Array(10001).fill('a')}));
  assert.equal(guiActions.filter(x => x.startsWith('github')).length,3);
  for (const p of ['../x','.git/config','/tmp/x','C:\\x']) assert.throws(() => safePath(p));
  assert.throws(() => safeRemoteUrl('https://user:password@github.com/owner/repo'));
  assert.throws(() => safeRemoteUrl('ext::command'));assert.equal(safeRemoteUrl('git@github.com:owner/repo.git'),'git@github.com:owner/repo.git');
});
test('NUL 状态解析保留重命名、空格、换行和 Unicode',() => {
  const rows = parseStatus(Buffer.from('R  新 名.txt\0旧 名.txt\0?? 换\n行.txt\0UU 冲突.txt\0'));
  assert.equal(rows[0].oldPath,'旧 名.txt');assert.equal(rows[1].path,'换\n行.txt');assert(rows[2].conflict);
  assert.throws(() => parseStatus(Buffer.from(' M incomplete')));
});
test('选定整文件提交不夹带未选暂存，特殊路径精确暂存',async () => {
  const h = await fixture();
  await fs.writeFile(path.join(h.root,'a.txt'),'selected\n');await fs.writeFile(path.join(h.root,'b.txt'),'staged other\n');
  await h.ops.stage(h.root,['b.txt']);
  const unusual = ':(glob)* 中文.txt';await fs.writeFile(path.join(h.root,unusual),'new\n');
  const state = await h.ops.state(h.repo);
  await h.ops.commit(h.repo,state,['a.txt',unusual],'整文件提交','selected',false);
  const files = await h.git.runText(['show','--format=','--name-only','HEAD'],h.root);
  assert(files.includes('a.txt'));assert(!files.includes('b.txt'));
  assert.equal(await h.git.runText(['show','HEAD:b.txt'],h.root),'base\n');
  assert.equal(await h.git.runText(['show',':b.txt'],h.root),'staged other\n');
  assert.equal(await h.git.runText(['show',`HEAD:${unusual}`],h.root),'new\n');
});
test('暂存模式保留部分暂存，amend 信息模式不夹带暂存',async () => {
  const h = await fixture();
  await fs.writeFile(path.join(h.root,'a.txt'),'index\n');await h.ops.stage(h.root,['a.txt']);
  await fs.writeFile(path.join(h.root,'a.txt'),'working\n');
  await h.ops.commit(h.repo,await h.ops.state(h.repo),[],'暂存提交','staged',false);
  assert.equal(await h.git.runText(['show','HEAD:a.txt'],h.root),'index\n');
  assert.equal(await fs.readFile(path.join(h.root,'a.txt'),'utf8'),'working\n');
  await h.ops.stage(h.root,['a.txt']);
  await h.ops.commit(h.repo,await h.ops.state(h.repo),[],'修正信息','selected',true);
  assert.equal(await h.git.runText(['show','HEAD:a.txt'],h.root),'index\n');
  assert.equal(await h.git.runText(['show',':a.txt'],h.root),'working\n');
});
test('初始提交、陈旧快照、链接和 hook 失败',async () => {
  const h = await fixture(false);await fs.writeFile(path.join(h.root,'new.txt'),'initial\n');
  await h.ops.commit(h.repo,await h.ops.state(h.repo),['new.txt'],'初始提交','selected',false);
  const state = await h.ops.state(h.repo);await fs.writeFile(path.join(h.root,'new.txt'),'external\n');
  await assert.rejects(() => h.ops.assertSnapshot(h.repo,state.snapshotId),/快照/);
  await fs.symlink('new.txt',path.join(h.root,'link'));await assert.rejects(() => h.ops.stage(h.root,['link']),/链接/);
  await fs.writeFile(path.join(h.root,'.git','hooks','pre-commit'),'#!/bin/sh\nexit 1\n',{mode:0o755});
  await fs.writeFile(path.join(h.root,'fresh.txt'),'fresh\n');
  const before = await h.git.runBuffer(['ls-files','--stage','-z'],h.root);
  // 使用新快照执行失败提交，并验证 intent-to-add 被安全清理。
  await assert.rejects(() => h.ops.state(h.repo).then(s => h.ops.commit(h.repo,s,['fresh.txt'],'失败','selected',false)));
  assert((await h.git.runBuffer(['ls-files','--stage','-z'],h.root)).equals(before));
});
test('Shelf 原字节、部分暂存、未跟踪和未选暂存跨实例恢复',async () => {
  const h = await fixture();
  await fs.writeFile(path.join(h.root,'a.txt'),'index\r\n');await h.ops.stage(h.root,['a.txt']);
  const original = Buffer.from([0,255,10,0,42]);await fs.writeFile(path.join(h.root,'a.txt'),original);
  await fs.writeFile(path.join(h.root,'b.txt'),'other staged\n');await h.ops.stage(h.root,['b.txt']);
  await fs.writeFile(path.join(h.root,'new.bin'),original);
  const index = await h.git.runText(['show',':a.txt'],h.root);
  const entry = await h.shelf.save(h.repo,await h.ops.state(h.repo),['a.txt','new.bin'],'我的搁置');
  assert.equal(await h.git.runText(['show',':b.txt'],h.root),'other staged\n');
  assert.equal(await fs.readFile(path.join(h.root,'a.txt'),'utf8'),'base\n');
  await assert.rejects(() => fs.stat(path.join(h.root,'new.bin')),{code:'ENOENT'});
  const reopened = new ShelfService(path.join(h.dir,'storage'),h.ops);
  assert.equal((await reopened.list(h.repo))[0].name,'我的搁置');
  await reopened.restore(h.repo,entry.id);
  assert((await fs.readFile(path.join(h.root,'a.txt'))).equals(original));
  assert((await fs.readFile(path.join(h.root,'new.bin'))).equals(original));
  assert.equal(await h.git.runText(['show',':a.txt'],h.root),index);
  assert.equal(await h.git.runText(['show',':b.txt'],h.root),'other staged\n');
  assert.equal((await reopened.list(h.repo)).length,1);
  await assert.rejects(() => reopened.restore(h.repo,entry.id),/冲突|存在/);
});
test('Stash 精确路径保存、恢复分界、pop 失败保留条目',async () => {
  const h = await fixture();
  await fs.writeFile(path.join(h.root,'a.txt'),'staged\n');await h.ops.stage(h.root,['a.txt']);
  await fs.writeFile(path.join(h.root,'a.txt'),'working\n');
  await fs.writeFile(path.join(h.root,'b.txt'),'unselected\n');
  await h.stash.save(h.root,await h.ops.state(h.repo),['a.txt'],'stash 测试',false);
  assert.equal(await fs.readFile(path.join(h.root,'b.txt'),'utf8'),'unselected\n');
  const entry = (await h.stash.list(h.root))[0];
  await h.stash.apply(h.root,entry.id,false,true);
  assert.equal(await h.git.runText(['show',':a.txt'],h.root),'staged\n');
  assert.equal(await fs.readFile(path.join(h.root,'a.txt'),'utf8'),'working\n');
  await assert.rejects(() => h.stash.apply(h.root,entry.id,true,true));
  assert.equal((await h.stash.list(h.root)).length,1);
});
test('公共 Git 目录守卫拒绝并发写入，worktree 分支占用正确',async () => {
  const h = await fixture();
  await h.git.runText(['branch','other'],h.root);const before=await h.ops.state(h.repo);
  const worktree = path.join(h.dir,'linked');await h.git.runText(['worktree','add',worktree,'other'],h.root);
  assert((await h.ops.state(h.repo)).refs.find(r => r.name === 'other')?.occupied);
  await assert.rejects(()=>h.ops.assertSnapshot(h.repo,before.snapshotId),/快照/);
  const lock = new GitCoordinator();let release!:()=>void;
  const running = lock.run(h.root,() => new Promise<void>(r => {release = r;}),h.git);
  while (!lock.busy) await new Promise(r => setTimeout(r,5));
  await assert.rejects(() => lock.run(worktree,async () => {},h.git),/已有写操作/);release();await running;
  assert(!lock.busy);
});
test('真实 bare 远程 push/pull 和分页历史',async () => {
  const h = await fixture();const bare = path.join(h.dir,'remote.git');await h.git.runText(['init','--bare',bare],h.dir);
  await h.git.runText(['remote','add','origin',bare],h.root);
  await h.ops.push(h.root,await h.ops.state(h.repo),'origin','main');
  await h.ops.pull(h.root,await h.ops.state(h.repo),false);
  assert((await h.ops.state(h.repo)).refs.some(r => r.name === 'origin/main'));
  const rows = await new GitHistory(h.ops).list(h.root);assert.equal(rows[0].subject,'初始');
  assert((await new GitHistory(h.ops).blame(h.root,'a.txt')).includes('GUI 测试'));
});
test('真实 bare 拉入更新合并/变基方向正确，所选远程分支不改变 upstream',async()=>{
  for(const rebase of [false,true]) for(const explicit of [false,true]) {
    const h=await fixture(),bare=path.join(h.dir,'remote.git'),peer=path.join(h.dir,'peer');
    await h.git.runText(['init','--bare','--initial-branch=main',bare],h.dir);await h.git.runText(['remote','add','origin',bare],h.root);
    await h.ops.push(h.root,await h.ops.state(h.repo),'origin','main');await h.git.runText(['clone','--',bare,peer],h.dir);
    if(explicit)await h.git.runText(['checkout','-b','topic'],peer);
    await fs.writeFile(path.join(peer,'b.txt'),'remote\n');await h.git.runText(['commit','-am','remote'],peer);
    await h.git.runText(['push','origin',explicit?'topic':'main'],peer);await h.git.runText(['fetch','origin'],h.root);
    await fs.writeFile(path.join(h.root,'a.txt'),'local\n');await h.git.runText(['commit','-am','local'],h.root);
    const state=await h.ops.state(h.repo),target=explicit?h.ops.ref(state,'refs/remotes/origin/topic'):undefined;
    await h.ops.pull(h.root,state,rebase,target);
    const after=await h.ops.state(h.repo);assert.equal(after.headRef,'refs/heads/main');assert.equal(after.refs.find((r:any)=>r.current)?.upstream,'refs/remotes/origin/main');
    assert.equal(await fs.readFile(path.join(h.root,'a.txt'),'utf8'),'local\n');assert.equal(await fs.readFile(path.join(h.root,'b.txt'),'utf8'),'remote\n');
    await h.git.runText(['merge-base','--is-ancestor',await h.ops.resolve(peer,'HEAD'),'HEAD'],h.root);
    const parents=(await h.git.runText(['rev-list','--parents','-n','1','HEAD'],h.root)).trim().split(' ');
    assert.equal(parents.length,rebase?2:3);
  }
});

test('整文件提交包含重命名两端和删除，未选暂存保持不变',async()=>{
  const h=await fixture();await h.git.runText(['mv','a.txt','重 命名.txt'],h.root);await fs.unlink(path.join(h.root,'b.txt'));
  await fs.writeFile(path.join(h.root,'other.txt'),'other\n');await h.ops.stage(h.root,['other.txt']);
  await h.ops.commit(h.repo,await h.ops.state(h.repo),['重 命名.txt','b.txt'],'重命名与删除','selected',false);
  const names=(await h.git.runText(['ls-tree','--name-only','-z','HEAD'],h.root)).split('\0');
  assert(names.includes('重 命名.txt'));assert(!names.includes('a.txt'));assert(!names.includes('b.txt'));assert(!names.includes('other.txt'));
  assert.equal(await h.git.runText(['show',':other.txt'],h.root),'other\n');
});
test('无索引的 unborn hook 失败安全恢复准备前状态',async()=>{
  const h=await fixture(false);await fs.writeFile(path.join(h.root,'new.txt'),'new\n');
  await fs.writeFile(path.join(h.root,'.git/hooks/pre-commit'),'#!/bin/sh\nexit 1\n',{mode:0o755});
  await assert.rejects(()=>h.ops.state(h.repo).then(s=>h.ops.commit(h.repo,s,['new.txt'],'失败','selected',false)));
  assert.equal((await h.git.runBuffer(['ls-files','--stage','-z'],h.root)).length,0);
  assert.equal(await fs.readFile(path.join(h.root,'new.txt'),'utf8'),'new\n');
});
test('Shelf 重命名、删除、执行位和损坏备份不覆盖工作树',async()=>{
  const h=await fixture();await h.git.runText(['mv','a.txt','renamed.txt'],h.root);await fs.chmod(path.join(h.root,'renamed.txt'),0o755);
  await fs.unlink(path.join(h.root,'b.txt'));
  const entry=await h.shelf.save(h.repo,await h.ops.state(h.repo),['renamed.txt','b.txt'],'rename/delete');
  await h.shelf.rename(h.repo,entry.id,'新名称');assert.equal((await h.shelf.list(h.repo))[0].name,'新名称');
  await h.shelf.restore(h.repo,entry.id);assert.equal((await fs.stat(path.join(h.root,'renamed.txt'))).mode&0o777,0o755);
  await assert.rejects(()=>fs.stat(path.join(h.root,'b.txt')),{code:'ENOENT'});
  assert((await h.git.runText(['status','--porcelain'],h.root)).includes('renamed.txt'));
  await h.shelf.remove(h.repo,entry.id);assert.equal((await h.shelf.list(h.repo)).length,0);
  const next=await h.shelf.save(h.repo,await h.ops.state(h.repo),['renamed.txt','b.txt'],'corrupt');
  const manifest=path.join(h.dir,'storage','shelves',h.repo.id,`${next.id}.json`),record=JSON.parse(await fs.readFile(manifest,'utf8'));
  record.files.find((f:any)=>f.bytes!==null).bytes=Buffer.from('tampered').toString('base64');await fs.writeFile(manifest,JSON.stringify(record));
  await assert.rejects(()=>h.shelf.restore(h.repo,next.id),/校验/);assert.equal(await fs.readFile(path.join(h.root,'a.txt'),'utf8'),'base\n');
});
test('分支签出、新建、重命名和安全删除；标签 detached',async()=>{
  const h=await fixture();await h.git.runText(['branch','topic/test'],h.root);
  await h.ops.checkout(h.root,h.ops.ref(await h.ops.state(h.repo),'refs/heads/topic/test'));
  assert.equal((await h.ops.state(h.repo)).headRef,'refs/heads/topic/test');
  await h.git.runText(['branch','-m','topic/test','renamed'],h.root);await h.ops.checkout(h.root,h.ops.ref(await h.ops.state(h.repo),'refs/heads/main'));
  await h.git.runText(['branch','-d','renamed'],h.root);assert(!(await h.ops.state(h.repo)).refs.some(r=>r.name==='renamed'));
  await h.git.runText(['tag','v1'],h.root);await h.ops.checkout(h.root,h.ops.ref(await h.ops.state(h.repo),'refs/tags/v1'));
  assert.equal((await h.ops.state(h.repo)).headRef,null);
});
test('真实 merge/rebase 冲突 continue 与 abort 不使用重置兜底',async()=>{
  for(const operation of ['merge','rebase']) {
    const h=await fixture();await h.git.runText(['checkout','-b','topic'],h.root);await fs.writeFile(path.join(h.root,'a.txt'),'topic\n');await h.git.runText(['commit','-am','topic'],h.root);
    await h.git.runText(['checkout','main'],h.root);await fs.writeFile(path.join(h.root,'a.txt'),'main\n');await h.git.runText(['commit','-am','main'],h.root);
    const original=await h.ops.resolve(h.root,'HEAD');await assert.rejects(()=>h.git.runText([operation,'topic'],h.root));
    assert.equal((await h.ops.state(h.repo)).operation,operation);assert((await h.ops.state(h.repo)).files.some(f=>f.conflict));
    await h.git.runText([operation,'--abort'],h.root);assert.equal(await h.ops.resolve(h.root,'HEAD'),original);
    await assert.rejects(()=>h.git.runText([operation,'topic'],h.root));await fs.writeFile(path.join(h.root,'a.txt'),'resolved\n');await h.ops.stage(h.root,['a.txt']);
    await h.git.runText([operation,'--continue'],h.root);assert.equal((await h.ops.state(h.repo)).operation,'unknown');
    assert.equal(await fs.readFile(path.join(h.root,'a.txt'),'utf8'),'resolved\n');
  }
});
test('远程单标签推送/删除只作用于指定 ref，远程追踪签出不覆盖名称',async()=>{
  const h=await fixture(),bare=path.join(h.dir,'remote.git');await h.git.runText(['init','--bare',bare],h.dir);await h.git.runText(['remote','add','origin',bare],h.root);
  await h.ops.push(h.root,await h.ops.state(h.repo),'origin','main');await h.git.runText(['tag','-a','v1','-m','附注'],h.root);await h.git.runText(['tag','v2'],h.root);
  let s=await h.ops.state(h.repo);await h.ops.pushTag(h.root,s,'origin',h.ops.ref(s,'refs/tags/v1'),false);
  assert((await h.git.runText(['show-ref','--tags'],bare)).includes('refs/tags/v1'));assert(!(await h.git.runText(['show-ref','--tags'],bare)).includes('refs/tags/v2'));
  await h.ops.pushTag(h.root,s,'origin',h.ops.ref(s,'refs/tags/v1'),true);assert.equal(await h.ops.optional(bare,['show-ref','--tags']),null);
  assert((await h.ops.state(h.repo)).refs.some(r=>r.name==='v1'));
  s=await h.ops.state(h.repo);await assert.rejects(()=>h.ops.checkout(h.root,h.ops.ref(s,'refs/remotes/origin/main'),'main'));
  await h.ops.checkout(h.root,h.ops.ref(s,'refs/remotes/origin/main'),'tracking');assert.equal((await h.ops.state(h.repo)).refs.find(r=>r.current)?.upstream,'refs/remotes/origin/main');
});
test('hard reset 预检阻止覆盖未跟踪与忽略文件，备份后恢复分界',async()=>{
  const h=await fixture();await h.git.runText(['checkout','-b','target'],h.root);await fs.writeFile(path.join(h.root,'future.txt'),'tracked\n');await h.ops.stage(h.root,['future.txt']);await h.git.runText(['commit','-m','target'],h.root);
  const target=await h.ops.resolve(h.root,'HEAD');await h.git.runText(['checkout','main'],h.root);await fs.writeFile(path.join(h.root,'future.txt'),'untracked\n');
  await assert.rejects(()=>h.ops.state(h.repo).then(s=>h.ops.checkHardReset(h.root,s,target)),/覆盖未跟踪/);
  await fs.writeFile(path.join(h.root,'.gitignore'),'ignored\n');await fs.writeFile(path.join(h.root,'ignored'),'keep\n');
  await assert.rejects(()=>h.ops.state(h.repo).then(s=>h.ops.checkHardReset(h.root,s,target)),/忽略文件/);
  const restored=await fixture(),before=await restored.ops.resolve(restored.root,'HEAD');
  await fs.writeFile(path.join(restored.root,'a.txt'),'current head\n');
  await restored.ops.commit(restored.repo,await restored.ops.state(restored.repo),['a.txt'],'当前提交','selected',false);
  const originalHead=await restored.ops.resolve(restored.root,'HEAD');
  await fs.writeFile(path.join(restored.root,'a.txt'),'original index\n');await restored.ops.stage(restored.root,['a.txt']);
  await fs.writeFile(path.join(restored.root,'a.txt'),'original working\n');
  const originalIndex=await restored.git.runBuffer(['ls-files','--stage','-z'],restored.root),state=await restored.ops.state(restored.repo);
  await restored.ops.checkHardReset(restored.root,state,before);
  const backup=await restored.shelf.save(restored.repo,state,['a.txt'],'Reset 前备份',false);
  await restored.git.runText(['reset','--hard',before],restored.root);
  assert.equal(await fs.readFile(path.join(restored.root,'a.txt'),'utf8'),'base\n');
  await restored.git.runText(['reset','--hard',originalHead],restored.root);
  await new ShelfService(path.join(restored.dir,'storage'),restored.ops).restore(restored.repo,backup.id);
  assert((await restored.git.runBuffer(['ls-files','--stage','-z'],restored.root)).equals(originalIndex));
  assert.equal(await fs.readFile(path.join(restored.root,'a.txt'),'utf8'),'original working\n');
});

test('Shelf 存储失败不清除，取消恢复保留备份与原状态',async()=>{
  const h=await fixture();await fs.writeFile(path.join(h.root,'a.txt'),'index\n');await h.ops.stage(h.root,['a.txt']);
  await fs.writeFile(path.join(h.root,'a.txt'),'working\n');
  const original=await h.git.runBuffer(['ls-files','--stage','-z'],h.root),blocked=path.join(h.dir,'blocked');await fs.writeFile(blocked,'不能作为目录');
  const state=await h.ops.state(h.repo);
  await assert.rejects(()=>new ShelfService(blocked,h.ops).save(h.repo,state,['a.txt'],'失败'),{code:'ENOTDIR'});
  // 失败备份不改变工作区和索引；取消恢复也不消耗已保存条目。
  assert((await h.git.runBuffer(['ls-files','--stage','-z'],h.root)).equals(original));
  assert.equal(await fs.readFile(path.join(h.root,'a.txt'),'utf8'),'working\n');
  const entry=await h.shelf.save(h.repo,state,['a.txt'],'可恢复');
  const cancel=new AbortController();cancel.abort();await assert.rejects(()=>h.shelf.restore(h.repo,entry.id,{signal:cancel.signal}),/取消/);
  assert.equal(await fs.readFile(path.join(h.root,'a.txt'),'utf8'),'base\n');assert.equal((await h.shelf.list(h.repo)).length,1);
});

test('Stash 序号漂移后仍按 objectId 定位，未知身份不删除其他条目',async()=>{
  const h=await fixture();await fs.writeFile(path.join(h.root,'a.txt'),'first\n');await h.stash.save(h.root,await h.ops.state(h.repo),['a.txt'],'first',false);
  const first=(await h.stash.list(h.root))[0];await fs.writeFile(path.join(h.root,'b.txt'),'second\n');await h.stash.save(h.root,await h.ops.state(h.repo),['b.txt'],'second',false);
  const second=(await h.stash.list(h.root))[0];await h.stash.drop(h.root,first.id);
  assert.equal((await h.stash.list(h.root))[0].id,second.id);
  await assert.rejects(()=>h.stash.drop(h.root,first.id),/变化|存在/);assert.equal((await h.stash.list(h.root)).length,1);
  await h.stash.apply(h.root,second.id,true,true);assert.equal((await h.stash.list(h.root)).length,0);
  assert.equal(await fs.readFile(path.join(h.root,'b.txt'),'utf8'),'second\n');
});
test('提交签名失败不绕过 signing，不产生提交或夹带未选暂存',async()=>{
  const h=await fixture();await fs.writeFile(path.join(h.root,'a.txt'),'selected\n');
  await fs.writeFile(path.join(h.root,'b.txt'),'unselected\n');await h.ops.stage(h.root,['b.txt']);
  const before=await h.ops.state(h.repo),index=await h.git.runBuffer(['ls-files','--stage','-z'],h.root);
  await assert.rejects(()=>h.ops.commit(h.repo,before,['a.txt'],'签名失败','selected',false,{env:{
    GIT_CONFIG_COUNT:'2',GIT_CONFIG_KEY_0:'commit.gpgsign',GIT_CONFIG_VALUE_0:'true',
    GIT_CONFIG_KEY_1:'gpg.program',GIT_CONFIG_VALUE_1:path.join(h.dir,'missing-gpg')}}));
  assert.equal(await h.ops.resolve(h.root,'HEAD'),before.head);
  assert((await h.git.runBuffer(['ls-files','--stage','-z'],h.root)).equals(index));
  assert.equal(await fs.readFile(path.join(h.root,'a.txt'),'utf8'),'selected\n');
});

test('Git CLI 输出预算及取消返回脱敏结果',async()=>{
  const cli=new GitCli(process.execPath);
  await assert.rejects(()=>cli.runBuffer(['-e','process.stdout.write("x".repeat(2048))'],process.cwd(),{maxBytes:1024}),/预算/);
  const abort=new AbortController();const running=cli.runBuffer(['-e','setTimeout(()=>{},30000)'],process.cwd(),{signal:abort.signal});setTimeout(()=>abort.abort(),50);
  await assert.rejects(()=>running,/取消/);
});
