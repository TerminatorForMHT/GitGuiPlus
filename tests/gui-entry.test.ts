import assert from 'node:assert/strict';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { GitRepositoryService } from '../src/git/repository';
import type { ActionsTree, RepositoryTree } from '../src/scm/repositoryTree';

class TestTreeItem {
  constructor(readonly label: string, readonly collapsibleState: number = 0) {}
}
class TestEventEmitter {
  readonly event = () => ({ dispose() {} });
  fire() {}
  dispose() {}
}
const api = {
  TreeItem: TestTreeItem,
  ThemeIcon: class { constructor(readonly id: string) {} },
  TreeItemCollapsibleState: { None: 0, Collapsed: 1, Expanded: 2 },
  EventEmitter: TestEventEmitter,
};

async function load(entry: string, vscode: unknown) {
  const bundled = await build({ ...(entry === 'src/panels/guiPanel.ts' ? {stdin:{contents:"export {GuiPanel} from './src/panels/guiPanel'; export {GitRepositoryService} from './src/git/repository';",resolveDir:process.cwd(),loader:'ts' as const}} : {entryPoints:[entry]}),bundle: true, write: false,
    format: 'cjs', platform: 'node', external: ['vscode'] });
  const module = { exports: {} as any };
  runInNewContext(bundled.outputFiles[0].text, { module, exports: module.exports,
    console, Buffer, TextDecoder, TextEncoder, setTimeout, clearTimeout, process,
    URL, fetch, AbortSignal, AbortController,
    require: (id: string) => id === 'vscode' ? vscode : require(id) });
  return module.exports;
}

async function trees(trusted = true) {
  const workspace = { isTrusted: trusted, workspaceFolders: [] };
  const exports = await load('src/scm/repositoryTree.ts', { ...api, workspace });
  return { workspace, exports: exports as { ActionsTree: new () => ActionsTree;
    RepositoryTree: new (service: GitRepositoryService) => RepositoryTree } };
}

test('GUI 操作区始终有可点击中文入口，空仓库和不信任状态也不隐藏', async () => {
  const h = await trees(false);
  const actions = new h.exports.ActionsTree();
  const nodes = actions.getChildren();
  assert.equal(nodes.length, 1);
  assert.equal(nodes[0].command, 'gitGuiPlus.openWorkbench');
  assert.equal(nodes[0].label, '打开工作台');
  for (const node of nodes) {
    const item = actions.getTreeItem(node);
    assert.equal(item.command?.command, node.command);
    assert.equal(item.command?.arguments?.length, 0);
    assert.equal(actions.getChildren(node).length, 0);
  }
});

test('分支树单击直接打开比较，不要求右键或命令面板', async () => {
  const h = await trees();
  const tree = new h.exports.RepositoryTree({} as GitRepositoryService);
  const node = { kind: 'branch' as const,
    repository: { id: 'repo', name: 'repo', rootPath: '/test', headRef: null, headCommit: null, conflictCount: 0 },
    branch: { repositoryId: 'repo', name: 'feature', ref: 'refs/heads/feature', objectId: 'a'.repeat(40), kind: 'local' as const, current: false } };
  const item = tree.getTreeItem(node);
  assert.equal(item.command?.command, 'gitGuiPlus.compareWithCurrent');
  assert.equal(item.command?.arguments?.[0], node);
  tree.dispose();
});

test('未信任时 GUI 保留说明但不运行 Git，授予信任后才发现仓库', async () => {
  const h = await trees(false);
  let reads = 0;
  const tree = new h.exports.RepositoryTree({ discover: async () => { reads++; return []; } } as unknown as GitRepositoryService);
  await tree.refresh();
  assert.equal(reads, 0);
  const children = await tree.getChildren();
  assert(children[0].kind === 'message' && children[0].label.includes('信任'));
  h.workspace.isTrusted = true;
  await tree.refresh();
  assert.equal(reads, 1);
  tree.dispose();
});

test('扩展仅注册一个轻量视图，状态栏直接打开唯一工作台', async () => {
  const commands = new Map<string, (...args: any[]) => Promise<void>>();
  const views = new Map<string, unknown>();
  const executed: string[] = [];
  let shown = false;
  const disposable = { dispose() {} };
  const status: any = { show() { shown = true; }, dispose() {} };
  const listener = () => disposable;
  let panels = 0;
  const uri = (fsPath:string) => ({fsPath,toString:()=>`file://${fsPath}`});
  const extension = await load('src/extension.ts', { ...api,
    Uri:{file:uri,joinPath:(base:any,...parts:string[])=>uri(path.join(base.fsPath,...parts))},
    ViewColumn:{Active:1}, authentication:{onDidChangeSessions:listener},
    env:{}, extensions:{getExtension:()=>undefined},
    StatusBarAlignment: { Left: 1 },
    workspace: { isTrusted: false, workspaceFolders: [], getConfiguration:()=>({get:()=>undefined}),
      registerTextDocumentContentProvider: listener,
      onDidChangeWorkspaceFolders: listener, onDidGrantWorkspaceTrust: listener,
      createFileSystemWatcher: () => ({ ...disposable, onDidChange: listener, onDidCreate: listener, onDidDelete: listener }),
    },
    commands: {
      registerCommand: (id: string, callback: (...args: any[]) => Promise<void>) => { commands.set(id, callback); return disposable; },
      executeCommand: async (id: string) => { executed.push(id); },
    },
    window: {
      createWebviewPanel:()=>{panels++;return {reveal(){},onDidDispose:listener,webview:{asWebviewUri:(v:any)=>v,cspSource:'test:',onDidReceiveMessage:listener}};},
      createStatusBarItem: () => status,
      registerTreeDataProvider: (id: string, provider: unknown) => { views.set(id, provider); return disposable; },
    },
  });
  const state={get:(_:string,fallback:unknown)=>fallback};
  await extension.activate({ subscriptions: [],extensionUri:uri('/test'),storageUri:uri('/test/storage'),workspaceState:state,globalState:state });
  assert(shown);
  assert.equal(status.command, 'gitGuiPlus.open');
  assert(status.text.includes('Git GUI Plus'));
  assert.deepEqual([...views.keys()],['gitGuiPlus.workbench']);
  await commands.get('gitGuiPlus.open')!();
  await commands.get('gitGuiPlus.open')!();
  assert.equal(panels,1);
  assert.deepEqual(executed, []);
});

async function workbench() {
  const messages: any[] = [], disposable = {dispose() {}}, listener = () => disposable;
  const inputs: string[] = [], picks: string[] = [], folders: string[] = [];
  const uri = (fsPath: string) => ({fsPath,scheme:'file',authority:'',toString:() => `file://${fsPath}`});
  let cancel = () => {}, warning: (...args: any[]) => Promise<string | undefined> = async () => '确认执行';
  const vscode = {...api,ViewColumn:{Active:1},ProgressLocation:{Notification:1},
    Uri:{file:uri,joinPath:(base:any,...parts:string[]) => uri([base.fsPath,...parts].join('/'))},
    commands:{executeCommand:async () => {throw new Error('测试未授权打开窗口。');}},
    authentication:{onDidChangeSessions:listener},
    workspace:{isTrusted:true,workspaceFolders:[],textDocuments:[]},
    window:{
      createWebviewPanel:() => ({reveal() {},onDidDispose:listener,webview:{cspSource:'test:',
        asWebviewUri:(value:any) => value,postMessage:(value:any) => {messages.push(value);return Promise.resolve(true);},onDidReceiveMessage:listener}}),
      showWarningMessage:(...args:any[]) => warning(...args),
      showInputBox:async (options:any) => inputs.length ? inputs.shift() : options.value,
      showQuickPick:async (items:any[]) => {const wanted=picks.shift();return wanted === undefined ? items[0] : items.find(item => (typeof item === 'string' ? item : item.label) === wanted);},
      showOpenDialog:async () => folders.length ? [uri(folders.shift()!)] : undefined,
      showInformationMessage:async () => undefined,
      withProgress:async (_:any,operation:any) => operation({report() {}},{isCancellationRequested:false,
        onCancellationRequested:(callback:()=>void) => {cancel=callback;return disposable;}}),
    },
  };
  const stored = new Map<string,unknown>();
  const state = {get:(key:string,fallback:unknown) => stored.has(key) ? stored.get(key) : fallback,update:async (key:string,value:unknown) => {stored.set(key,value);}};
  const context = {extensionUri:uri('/test'),extensionPath:'/test',storageUri:uri('/test/storage'),
    globalStorageUri:uri('/test/global'),workspaceState:state,globalState:state};
  const {GuiPanel,GitRepositoryService:TestGitRepositoryService} = await load('src/panels/guiPanel.ts',vscode);
  const git = new TestGitRepositoryService();GuiPanel.configure(git);
  let panels = 0;const createPanel = vscode.window.createWebviewPanel;
  vscode.window.createWebviewPanel = () => {panels++;return createPanel();};
  const panel = GuiPanel.show(context,{});
  return {panel,messages,vscode,inputs,picks,folders,stored,git,panels:()=>panels,cancel:() => cancel(),warning:(handler:typeof warning) => {warning=handler;}};
}
const request = (panel:any,id:string,action='refresh') => ({type:'guiRequest',version:1,
  sessionId:panel.sessionId,requestId:id,action});
const tick = () => new Promise(resolve => setTimeout(resolve,5));

test('工作台严格 ready、会话校验、refresh 回执和请求去重',async () => {
  const h = await workbench();
  try {
    await h.panel.receive({type:'guiReady',version:2});
    await h.panel.receive({type:'guiReady',version:1,path:'/other'});
    assert.equal(h.messages.length,0);
    await h.panel.receive({type:'guiReady',version:1});
    assert(h.messages.some(m => m.type === 'guiState'));
    const before = h.messages.length;
    await h.panel.receive({type:'guiReady',version:1});
    await h.panel.receive({...request(h.panel,'wrong'),sessionId:'other'});
    assert.equal(h.messages.length,before);
    await h.panel.receive(request(h.panel,'refresh'));
    assert(h.messages.some(m => m.type === 'guiResult' && m.requestId === 'refresh'));
    const count = h.messages.length;await h.panel.receive(request(h.panel,'refresh'));
    assert.equal(h.messages.length,count);
  } finally {h.panel.dispose();}
});

test('工作台重复点击只执行一次，最终刷新完成后才解除 busy',async () => {
  const h = await workbench();
  try {
    await h.panel.receive({type:'guiReady',version:1});
    let executions=0,release!:()=>void,finishRefresh!:()=>void;
    h.panel.controller.execute=async () => {executions++;await new Promise<void>(r=>{release=r;});};
    h.panel.refresh=async () => new Promise<void>(r=>{finishRefresh=r;});
    const running=h.panel.receive(request(h.panel,'first','stage'));
    while (!release) await tick();
    await h.panel.receive(request(h.panel,'first','stage'));
    await h.panel.receive(request(h.panel,'second','stage'));
    assert.equal(executions,1);assert(h.messages.some(m=>m.requestId==='second'&&m.type==='guiError'));
    release();while (!finishRefresh) await tick();
    assert.equal(h.panel.running,true);
    assert(!h.messages.some(m=>m.requestId==='first'&&m.type==='guiResult'));
    finishRefresh();await running;assert.equal(h.panel.running,false);
    assert(h.messages.some(m=>m.requestId==='first'&&m.type==='guiResult'));
  } finally {h.panel.dispose();}
});

test('监听器刷新与操作最终刷新合并，等待最新一次读取结束',async () => {
  const h=await workbench();
  try {
    await h.panel.receive({type:'guiReady',version:1});
    const releases: (()=>void)[]=[];let reads=0,finished=false;
    h.panel.readState=async () => {reads++;await new Promise<void>(r=>{releases.push(r);});};
    const watcher=h.panel.refresh();
    const final=h.panel.refresh().then(()=>{finished=true;});
    assert.equal(reads,1);releases[0]();while(reads<2)await tick();
    assert.equal(finished,false);releases[1]();await Promise.all([watcher,final]);assert(finished);
  } finally {h.panel.dispose();}
});

test('原生命令 commit/commitPush 仅导航提交页，不执行缺少信息的提交',async () => {
  const h=await workbench();
  try {
    await h.panel.receive({type:'guiReady',version:1});let executed=0;
    h.panel.controller.execute=async () => {executed++;};
    await h.panel.action('commit');await h.panel.action('commitPush');
    assert.equal(executed,0);assert(h.messages.some(m=>m.type==='guiNavigate'&&m.page==='commit'));
    await assert.rejects(()=>h.panel.action('stage','missing'),/移出工作区/);
  } finally {h.panel.dispose();}
});

test('比较与合并复用唯一工作台和 runtime，旧子会话消息与执行中原生入口被拒绝',async()=>{
  const h=await workbench();
  const repo={id:'repo',name:'repo',rootPath:'/test/repo',headRef:null,headCommit:null,conflictCount:0};
  const branch={repositoryId:repo.id,name:'feature',ref:'refs/heads/feature',objectId:'a'.repeat(40),kind:'local',current:false};
  try {
    await h.panel.receive({type:'guiReady',version:1});
    assert.equal(h.panel.controller.ops.git,h.git.git);
    for(const service of ['history','shelf','stash','github']) assert.equal(h.panel.controller[service].ops.git,h.git.git);
    await h.panel.openCompare(repo,branch);const previous=h.panel.tool;
    assert.equal(previous.controller.git,h.git);
    await h.panel.openMerge(repo,'a.txt');assert.equal(h.panels(),1);assert(previous.controller.disposed);
    assert.equal(h.panel.tool.controller.git,h.git);
    let received=0;h.panel.tool.controller.receive=async()=>{received++;};
    const envelope={type:'toolRequest',sessionId:h.panel.sessionId,toolId:previous.id,payload:{type:'ready',kind:'merge'}};
    await h.panel.receive(envelope);assert.equal(received,0);
    await h.panel.receive({...envelope,toolId:h.panel.tool.id});assert.equal(received,1);
    h.panel.navigating=true;await h.panel.receive({...envelope,toolId:h.panel.tool.id});assert.equal(received,1);h.panel.navigating=false;
    h.panel.running=true;await assert.rejects(()=>h.panel.openCompare(repo,branch),/正在执行/);
    const old=h.panel.tool;h.panel.running=false;h.panel.tool.controller.saving=true;
    await assert.rejects(()=>h.panel.openCompare(repo,branch),/保存期间/);assert.equal(h.panel.tool,old);
  } finally {h.panel.dispose();}
});

test('操作内部比较使用受控入口，草稿确认期间不能启动保存或并行导航',async()=>{
  const h=await workbench();
  const repo={id:'repo',name:'repo',rootPath:'/test/repo',headRef:null,headCommit:null,conflictCount:0};
  const branch={repositoryId:repo.id,name:'feature',ref:'refs/heads/feature',objectId:'a'.repeat(40),kind:'local',current:false};
  try {
    await h.panel.receive({type:'guiReady',version:1});h.panel.running=true;
    await h.panel.controller.tools.compare(repo,branch);assert.equal(h.panel.tool.kind,'compare');h.panel.running=false;
    await h.panel.openMerge(repo,'a.txt');const tool=h.panel.tool;
    Object.defineProperty(tool.controller,'hasDraft',{get:()=>true});
    let approve!: (value:string|undefined)=>void;
    h.warning(async()=>new Promise<string|undefined>(resolve=>{approve=resolve;}));
    const switching=h.panel.switchPage('history');while(!approve)await tick();
    let received=0;tool.controller.receive=async()=>{received++;};
    await h.panel.receive({type:'toolRequest',sessionId:h.panel.sessionId,toolId:tool.id,payload:{type:'ready',kind:'merge'}});
    assert.equal(received,0);await assert.rejects(()=>h.panel.switchPage('commit'),/正在执行/);
    approve(undefined);await assert.rejects(()=>switching,/已取消/);assert.equal(h.panel.tool,tool);
    h.warning(async()=> '保留草稿');await h.panel.switchPage('history');assert(tool.controller.disposed);assert.equal(h.panel.tool,undefined);
  } finally {h.panel.dispose();}
});

function mockRepository(controller:any) {
  const repo={id:'repo',name:'repo',rootPath:'/test/repo'};
  const state={id:'repo',snapshotId:'snapshot',files:[],operation:'unknown'};
  controller.ops.assertSnapshot=async () => state;
  controller.ops.git.runText=async () => '.git';
  controller.ops.git.runBuffer=async () => {throw new Error('无冲突');};
  return {repo,state};
}

test('原生确认期间关闭面板不会继续提交',async () => {
  const h=await workbench();const {repo}=mockRepository(h.panel.controller);
  let approve!: (value:string) => void,writes=0;
  h.warning(async () => new Promise<string>(r=>{approve=r;}));
  h.panel.controller.ops.commit=async () => {writes++;return 'a'.repeat(40);};
  const running=h.panel.controller.execute({...request(h.panel,'close','commit'),repositoryId:repo.id,
    snapshotId:'snapshot',paths:['a.txt'],message:'确认期间关闭'},repo);
  while (!approve) await tick();h.panel.dispose();approve('确认执行');
  await assert.rejects(()=>running,/工作台已关闭|操作已取消/);assert.equal(writes,0);
});

test('取消请求不提前解除 busy，等待真实操作结束才完成',async () => {
  const h=await workbench();
  try {
    await h.panel.receive({type:'guiReady',version:1});
    const {repo}=mockRepository(h.panel.controller);h.panel.repositories=[repo];h.panel.refresh=async () => {};
    let release!:()=>void,cancelled=false;
    h.panel.controller.ops.commit=async (_repo:any,_state:any,_paths:any,_message:any,_mode:any,_amend:any,options:any) => {
      options.signal.addEventListener('abort',()=>{cancelled=true;});
      await new Promise<void>(r=>{release=r;});throw new Error('操作已取消。');
    };
    const running=h.panel.receive({...request(h.panel,'cancel','commit'),repositoryId:repo.id,
      snapshotId:'snapshot',paths:['a.txt'],message:'取消测试'});
    while (!release) await tick();h.cancel();assert(cancelled);assert.equal(h.panel.running,true);
    assert(!h.messages.some(m=>m.requestId==='cancel'&&m.type==='guiError'));
    release();await running;assert.equal(h.panel.running,false);
    assert(h.messages.some(m=>m.requestId==='cancel'&&m.type==='guiError'));
  } finally {h.panel.dispose();}
});

async function realWorkbench() {
  const h=await workbench(), controller=h.panel.controller, ops=controller.ops, git=ops.git;
  const run=git.runBuffer.bind(git);
  git.runBuffer=(args:string[],cwd:string,options:any={}) => run(args,cwd,{...options,env:{
    GIT_AUTHOR_NAME:'GUI 验收',GIT_AUTHOR_EMAIL:'gui@example.invalid',GIT_COMMITTER_NAME:'GUI 验收',
    GIT_COMMITTER_EMAIL:'gui@example.invalid',GIT_CONFIG_NOSYSTEM:'1',GIT_CONFIG_GLOBAL:'/dev/null',GIT_EDITOR:'true',...options.env}});
  await fs.mkdir('.demo',{recursive:true});const dir=await fs.mkdtemp(path.resolve('.demo','controller-')),root=path.join(dir,'repo');
  await fs.mkdir(root);await git.runText(['init','--initial-branch=main'],root);
  await fs.writeFile(path.join(root,'a.txt'),'base\n');await fs.writeFile(path.join(root,'b.txt'),'base\n');
  await git.runText(['add','--','a.txt','b.txt'],root);await git.runText(['commit','-m','初始'],root);
  const repo=(await new GitRepositoryService(git).discover([root]))[0];let serial=0;
  await h.panel.receive({type:'guiReady',version:1});
  const execute=async (action:string,extra:any={}) => controller.execute({...request(h.panel,`real-${++serial}`,action),
    repositoryId:repo.id,snapshotId:(await ops.state(repo)).snapshotId,...extra},repo);
  return {...h,controller,ops,git,dir,root,repo,execute};
}

test('内部完整比较传递真实文本与固定对象身份，新增/重命名准确且二进制、坏编码和迟到响应拒绝',async()=>{
  const h=await realWorkbench();
  try {
    const original=await h.ops.resolve(h.root,'HEAD');
    await h.git.runText(['checkout','-b','topic'],h.root);await fs.writeFile(path.join(h.root,'a.txt'),'目标 中文\n');
    await h.git.runText(['mv','b.txt','renamed.txt'],h.root);await fs.writeFile(path.join(h.root,'added.txt'),'新增\n');
    await fs.writeFile(path.join(h.root,'binary.bin'),Buffer.from([0,1]));await fs.writeFile(path.join(h.root,'invalid.txt'),Buffer.from([255]));
    await h.git.runText(['add','--','.'],h.root);await h.git.runText(['commit','-m','目标'],h.root);
    const target=await h.ops.resolve(h.root,'HEAD');await h.git.runText(['checkout','main'],h.root);
    await h.panel.openCompare(h.repo,{repositoryId:h.repo.id,name:'topic',ref:'refs/heads/topic',objectId:target,kind:'local',current:false});
    const controller=h.panel.tool.controller;await controller.receive({type:'ready',kind:'compare'});
    const snapshot=h.messages.filter(m=>m.type==='toolMessage'&&m.payload.type==='compareSnapshot').at(-1).payload.payload;
    await h.git.runText(['update-ref','refs/heads/topic',original],h.root);
    let sequence=0;
    const full=async(path:string,oldPath?:string)=>{
      const requestId=`full-${++sequence}`;
      await controller.receive({type:'openFullDiff',sessionId:snapshot.sessionId,snapshotId:snapshot.snapshotId,requestId,path,oldPath});
      return h.messages.filter(m=>m.type==='toolMessage'&&m.payload.requestId===requestId).at(-1)?.payload;
    };
    const text=await full('a.txt');assert.equal(text.before,'base\n');assert.equal(text.after,'目标 中文\n');
    assert.equal(text.sessionId,snapshot.sessionId);assert.equal(text.snapshotId,snapshot.snapshotId);assert.equal(snapshot.target.objectId,target);
    assert.equal((await full('added.txt')).before,'');assert.equal((await full('renamed.txt','b.txt')).after,'base\n');
    assert.equal((await full('renamed.txt','wrong.txt')).type,'operationError');
    assert.match((await full('binary.bin')).message,/二进制/);assert.match((await full('invalid.txt')).message,/UTF-8/);
    let resume!:()=>void;const read=controller.git.readFileAtCommit.bind(controller.git);
    controller.git.readFileAtCommit=async(...args:any[])=>{if(args[1]===original)await new Promise<void>(resolve=>{resume=resolve;});return read(...args);};
    const pending=full('a.txt');while(!resume)await tick();controller.dispose();const count=h.messages.length;resume();await pending;
    assert.equal(h.messages.length,count);assert.equal(await h.ops.resolve(h.root,'HEAD'),original);
  } finally {h.panel.dispose();}
});

test('文件修订与引用比较传递 UTF-8 文本，缺失侧为空且坏编码不伪装成字符串',async()=>{
  const h=await realWorkbench();
  try {
    await fs.writeFile(path.join(h.root,'a.txt'),'工作区 中文\n');
    for(const action of ['fileRevisionDiff','fileRefDiff']) {
      if(action==='fileRevisionDiff')h.inputs.push('HEAD');else h.picks.push('refs/heads/main');
      await h.execute(action,{paths:['a.txt']});const message=h.messages.filter(m=>m.type==='guiFullDiff').at(-1);
      assert.equal(message.before,'base\n');assert.equal(message.after,'工作区 中文\n');
    }
    await fs.writeFile(path.join(h.root,'added.txt'),'未跟踪\n');h.inputs.push('HEAD');await h.execute('fileRevisionDiff',{paths:['added.txt']});
    assert.equal(h.messages.filter(m=>m.type==='guiFullDiff').at(-1).before,'');
    await fs.writeFile(path.join(h.root,'a.txt'),Buffer.from([255]));h.inputs.push('HEAD');await assert.rejects(()=>h.execute('fileRevisionDiff',{paths:['a.txt']}),/UTF-8/);
  } finally {h.panel.dispose();}
});

test('真实控制器远程 CRUD，重名、凭据 URL、取消和确认后外部变化拒绝写入',async()=>{
  const h=await realWorkbench();
  try {
    const first=path.join(h.dir,'first.git'),second=path.join(h.dir,'second.git');
    h.picks.push('新增');h.inputs.push('origin',first);await h.execute('remotes');
    h.picks.push('新增');h.inputs.push('origin');await assert.rejects(()=>h.execute('remotes'),/已存在/);
    h.picks.push('修改获取 URL','origin');h.inputs.push(second);await h.execute('remotes');
    h.picks.push('修改推送 URL','origin');h.inputs.push(first);await h.execute('remotes');
    assert.equal((await h.git.runText(['remote','get-url','origin'],h.root)).trim(),second);
    assert.equal((await h.git.runText(['remote','get-url','--push','origin'],h.root)).trim(),first);
    h.picks.push('修改获取 URL','origin');h.inputs.push('https://user:password@github.com/owner/repo.git');
    await assert.rejects(()=>h.execute('remotes'),/凭据/);
    h.picks.push('重命名','origin');h.inputs.push('upstream');await h.execute('remotes');
    h.warning(async()=>undefined);h.picks.push('删除','upstream');await assert.rejects(()=>h.execute('remotes'),/取消/);
    assert.equal((await h.git.runText(['remote'],h.root)).trim(),'upstream');
    h.warning(async()=>{await fs.writeFile(path.join(h.root,'a.txt'),'external\n');return '确认执行';});
    h.picks.push('删除','upstream');await assert.rejects(()=>h.execute('remotes'),/快照/);
    h.warning(async()=> '确认执行');h.picks.push('删除','upstream');await h.execute('remotes');
    assert.equal((await h.git.runText(['remote'],h.root)).trim(),'');
  } finally {h.panel.dispose();}
});

test('真实控制器普通克隆验证 bare 内容，拒绝已有及确认后新建目录，失败报告保留状态',async()=>{
  const h=await realWorkbench();
  try {
    const bare=path.join(h.dir,'remote.git');await h.git.runText(['clone','--bare','--',h.root,bare],h.dir);
    h.folders.push(h.dir);h.inputs.push(bare,'克隆 中文');await h.controller.execute(request(h.panel,'clone','clone'));
    const target=path.join(h.dir,'克隆 中文');assert.equal(await fs.readFile(path.join(target,'a.txt'),'utf8'),'base\n');
    assert.equal(await h.ops.resolve(target,'HEAD'),await h.ops.resolve(h.root,'HEAD'));
    h.folders.push(h.dir);h.inputs.push(bare,'克隆 中文');await assert.rejects(()=>h.controller.execute(request(h.panel,'existing','clone')),/已存在/);
    const raced=path.join(h.dir,'raced');h.warning(async()=>{await fs.mkdir(raced);await fs.writeFile(path.join(raced,'keep'),'保留');return '确认执行';});
    h.folders.push(h.dir);h.inputs.push(bare,'raced');await assert.rejects(()=>h.controller.execute(request(h.panel,'race','clone')),/已被创建/);
    assert.equal(await fs.readFile(path.join(raced,'keep'),'utf8'),'保留');
    h.warning(async()=> '确认执行');h.folders.push(h.dir);h.inputs.push(path.join(h.dir,'missing.git'),'failed');
    await assert.rejects(()=>h.controller.execute(request(h.panel,'failed','clone')),/克隆未完成.*尚未创建/);
    const run=h.git.runText.bind(h.git);h.git.runText=async(args:string[],cwd:string,options:any)=>{
      if(args[0]==='clone'){const partial=args[args.length-1];await fs.mkdir(partial);await fs.writeFile(path.join(partial,'keep'),'部分文件');throw new Error('测试模拟传输中断');}
      return run(args,cwd,options);
    };
    h.folders.push(h.dir);h.inputs.push(bare,'partial');await assert.rejects(()=>h.controller.execute(request(h.panel,'partial','clone')),/已存在.*已保留/);
    assert.equal(await fs.readFile(path.join(h.dir,'partial','keep'),'utf8'),'部分文件');
  } finally {h.panel.dispose();}
});

test('真实控制器 soft/mixed reset 分别保留索引或恢复目标索引，均保留工作区',async()=>{
  for(const mode of ['soft','mixed']) {
    const h=await realWorkbench();
    try {
      const target=await h.ops.resolve(h.root,'HEAD');await fs.writeFile(path.join(h.root,'a.txt'),'head\n');await h.git.runText(['commit','-am','第二提交'],h.root);
      await fs.writeFile(path.join(h.root,'a.txt'),'index\n');await h.ops.stage(h.root,['a.txt']);await fs.writeFile(path.join(h.root,'a.txt'),'working\n');
      const index=await h.git.runBuffer(['ls-files','--stage','-z'],h.root);h.inputs.push(target);h.picks.push(mode);await h.execute('reset');
      assert.equal(await h.ops.resolve(h.root,'HEAD'),target);assert.equal(await fs.readFile(path.join(h.root,'a.txt'),'utf8'),'working\n');
      if(mode==='soft')assert((await h.git.runBuffer(['ls-files','--stage','-z'],h.root)).equals(index));
      else assert.equal(await h.git.runText(['show',':a.txt'],h.root),'base\n');
    } finally {h.panel.dispose();}
  }
});

test('真实控制器签出并变基冻结原当前提交，支持新远程追踪；冲突停留目标且可中止',async()=>{
  for(const kind of ['local','remote','conflict']) {
    const h=await realWorkbench();
    try {
      await h.git.runText(['checkout','-b','topic'],h.root);await fs.writeFile(path.join(h.root,kind==='conflict'?'a.txt':'b.txt'),'topic\n');
      await h.git.runText(['commit','-am','topic'],h.root);const topic=await h.ops.resolve(h.root,'HEAD');await h.git.runText(['checkout','main'],h.root);
      await fs.writeFile(path.join(h.root,'a.txt'),'main\n');await h.git.runText(['commit','-am','main'],h.root);const original=await h.ops.resolve(h.root,'HEAD');
      let ref='refs/heads/topic',branch='topic';
      if(kind==='remote') {
        const bare=path.join(h.dir,'remote.git');await h.git.runText(['init','--bare',bare],h.dir);await h.git.runText(['remote','add','origin',bare],h.root);
        await h.git.runText(['push','origin','topic'],h.root);
        ref='refs/remotes/origin/topic';branch='tracking';h.picks.push('创建新的追踪分支…');h.inputs.push(branch);
      }
      if(kind==='conflict') {
        await assert.rejects(()=>h.execute('checkoutRebase',{ref}),/签出成功，但变基未完成/);
        assert.equal((await h.ops.state(h.repo)).operation,'rebase');await h.execute('abort');assert.equal(await h.ops.resolve(h.root,'HEAD'),topic);
      } else {
        await h.execute('checkoutRebase',{ref});await h.git.runText(['merge-base','--is-ancestor',original,'HEAD'],h.root);
        assert.equal(await fs.readFile(path.join(h.root,'a.txt'),'utf8'),'main\n');assert.equal(await fs.readFile(path.join(h.root,'b.txt'),'utf8'),'topic\n');
      }
      assert.equal((await h.ops.state(h.repo)).headRef,`refs/heads/${branch}`);
      assert.equal(await h.ops.resolve(h.root,'main'),original);
      assert.equal((h.stored.get(`recent.${h.repo.id}`) as string[])[0],`refs/heads/${branch}`);
      await h.git.runText(['tag','v1'],h.root);const before=await h.ops.state(h.repo);
      await assert.rejects(()=>h.execute('checkoutRebase',{ref:'refs/tags/v1'}),/不支持标签.*未执行签出/);
      assert.equal((await h.ops.state(h.repo)).snapshotId,before.snapshotId);
    } finally {h.panel.dispose();}
  }
});

test('真实控制器选区 log -L 只读，精确行边界；修改、dirty、未跟踪和二进制明确拒绝',async()=>{
  const h=await realWorkbench();
  try {
    const name='行: 中文.txt',target=path.join(h.root,name);await fs.writeFile(target,'one\ntwo\nthree\n');await h.ops.stage(h.root,[name]);await h.git.runText(['commit','-m','三行'],h.root);
    await fs.writeFile(target,'one\nchanged\nthree\n');await h.git.runText(['commit','-am','第二行变更'],h.root);
    const editor={document:{uri:{scheme:'file',fsPath:target},isDirty:false},selection:{start:{line:1,character:0},end:{line:2,character:0},isEmpty:false}};
    (h.vscode.window as any).activeTextEditor=editor;
    const before=await h.ops.state(h.repo);await h.execute('selectionHistory');
    const detail=h.messages.find(m=>m.type==='guiDetail'&&m.title.startsWith('选区历史'));assert(detail.text.includes('第二行变更'));assert(detail.text.includes('+changed'));assert(!detail.text.includes('+three'));
    assert.equal((await h.ops.state(h.repo)).snapshotId,before.snapshotId);
    editor.document.isDirty=true;await assert.rejects(()=>h.execute('selectionHistory'),/已保存/);editor.document.isDirty=false;
    await fs.writeFile(target,'dirty\n');await assert.rejects(()=>h.execute('selectionHistory'),/无法可靠映射/);
    const binary=path.join(h.root,'binary');await fs.writeFile(binary,Buffer.from([0,255]));await h.ops.stage(h.root,['binary']);await h.git.runText(['commit','-m','二进制'],h.root);
    editor.document.uri.fsPath=binary;await assert.rejects(()=>h.execute('selectionHistory'),/二进制/);
    editor.document.uri.fsPath=path.join(h.root,'missing');await fs.writeFile(editor.document.uri.fsPath,'untracked\n');await assert.rejects(()=>h.execute('selectionHistory'),/无法可靠映射/);
    await assert.rejects(()=>h.controller.history.selection(h.root,name,0,1),/行号/);
    await assert.rejects(()=>h.controller.history.selection(h.root,'missing',1,1));
  } finally {h.panel.dispose();}
});

test('真实控制器提交成功但 non-fast-forward 推送失败，保留提交且不 force 或重复提交',async()=>{
  const h=await realWorkbench();
  try {
    const bare=path.join(h.dir,'remote.git'),peer=path.join(h.dir,'peer');await h.git.runText(['init','--bare','--initial-branch=main',bare],h.dir);
    await h.git.runText(['remote','add','origin',bare],h.root);await h.ops.push(h.root,await h.ops.state(h.repo),'origin','main');
    await h.git.runText(['clone','--',bare,peer],h.dir);await fs.writeFile(path.join(peer,'b.txt'),'remote\n');await h.git.runText(['commit','-am','remote'],peer);await h.git.runText(['push','origin','main'],peer);
    const remoteHead=await h.ops.resolve(bare,'main'),original=await h.ops.resolve(h.root,'HEAD');
    await fs.writeFile(path.join(h.root,'a.txt'),'local\n');h.inputs.push('main');h.picks.push('origin');
    await assert.rejects(()=>h.execute('commitPush',{paths:['a.txt'],message:'提交成功推送失败',mode:'selected'}),/已成功，但推送未完成.*不重复提交/);
    const head=await h.ops.resolve(h.root,'HEAD');assert.notEqual(head,original);assert.equal(await h.ops.resolve(h.root,'HEAD^'),original);
    assert.equal(await h.ops.resolve(bare,'main'),remoteHead);assert(h.messages.some(m=>m.type==='guiCommitted'&&m.hash===head));
    h.inputs.push('main');h.picks.push('origin');await assert.rejects(()=>h.execute('push'));
    assert.equal(await h.ops.resolve(h.root,'HEAD'),head);assert.equal(await h.ops.resolve(bare,'main'),remoteHead);
  } finally {h.panel.dispose();}
});

test('真实控制器 merge continue 保留 hooks，失败留在合并状态且成功后结束',async()=>{
  const h=await realWorkbench();
  try {
    await h.git.runText(['checkout','-b','topic'],h.root);await fs.writeFile(path.join(h.root,'a.txt'),'topic\n');await h.git.runText(['commit','-am','topic'],h.root);
    await h.git.runText(['checkout','main'],h.root);await fs.writeFile(path.join(h.root,'a.txt'),'main\n');await h.git.runText(['commit','-am','main'],h.root);
    await assert.rejects(()=>h.execute('merge',{ref:'refs/heads/topic'}));await fs.writeFile(path.join(h.root,'a.txt'),'resolved\n');await h.ops.stage(h.root,['a.txt']);
    const hook=path.join(h.root,'.git/hooks/pre-commit');await fs.writeFile(hook,'#!/bin/sh\nexit 1\n',{mode:0o755});h.inputs.push('合并提交');
    await assert.rejects(()=>h.execute('continue'));assert.equal((await h.ops.state(h.repo)).operation,'merge');
    await fs.writeFile(hook,'#!/bin/sh\nprintf "hook" > .git/gui-hook-ran\n',{mode:0o755});h.inputs.push('合并提交');await h.execute('continue');
    assert.equal(await fs.readFile(path.join(h.root,'.git/gui-hook-ran'),'utf8'),'hook');assert.equal((await h.ops.state(h.repo)).operation,'unknown');
    assert.equal((await h.git.runText(['rev-list','--parents','-n','1','HEAD'],h.root)).trim().split(' ').length,3);
  } finally {h.panel.dispose();}
});
