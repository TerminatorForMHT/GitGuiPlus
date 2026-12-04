import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { Worker } from 'node:worker_threads';
import * as vscode from 'vscode';
import type { Repository } from '../src/contracts';
import { GitCli } from '../src/git/cli';
import { GitRepositoryService } from '../src/git/repository';
import { RepositoryTree } from '../src/scm/repositoryTree';
import { SnapshotDocuments } from '../src/panels/snapshotDocuments';
import { verifyGuiEntry } from './gui';
import { guiActions } from '../src/guiContracts';
import { discoverWorkspace, resourceUri } from '../src/workspace';

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));
async function waitFor(predicate: () => boolean, message: string): Promise<void> {
  const until = Date.now() + 15000;
  while (!predicate()) {
    assert(Date.now() < until, message);
    await delay(100);
  }
}

// 仅由隔离 GUI harness 激活，不以 --extensionTestsPath 启动，确保宿主实际展示原生 API 确认框。
export function activate(): void {
  if (process.env.GGP_GUI_AUTORUN !== '1' || !process.env.GGP_GUI_PORT || !process.env.GGP_HOST_REPORT) return;
  void (async () => {
    let result: {passed:boolean;error?:string};
    try {await run();result = {passed:true};}
    catch (error) {console.error(error);result = {passed:false,error:error instanceof Error ? error.stack ?? error.message : String(error)};}
    await fs.writeFile(`${process.env.GGP_HOST_REPORT}.result.json`,JSON.stringify(result));
    await vscode.commands.executeCommand('workbench.action.quit');
  })();
}

export async function run(): Promise<void> {
  const reportPath = process.env.GGP_HOST_REPORT;
  assert(reportPath && process.env.GGP_FIXTURE_ROOT && process.env.GGP_EXPECTED_EXTENSION_ROOT);
  const results: { name: string; status: string; durationMs: number; error?: string }[] = [];
  const git = new GitRepositoryService();
  const cli = new GitCli();
  const tree = new RepositoryTree(git);
  let repositories: Repository[] = [];
  let extensionPath = '';
  let guiEntryVerified = false;
  let screenshots: string[] = [];
  const repo = (name: string) => {
    const found = repositories.find(candidate => candidate.name === name);
    assert(found, `缺少演示仓库：${name}`);
    return found;
  };
  const cases: [string, () => Promise<void>][] = [
    ['插件从预期位置激活并注册命令', async () => {
      assert(vscode.workspace.isTrusted);
      const extension = vscode.extensions.getExtension(process.env.GGP_EXTENSION_ID!);
      assert(extension, '未发现被测插件。');
      extensionPath = extension.extensionPath;
      const relative = path.relative(process.env.GGP_EXPECTED_EXTENSION_ROOT!, extensionPath);
      assert(!relative.startsWith('..') && !path.isAbsolute(relative), '插件没有从预期开发/安装目录加载。');
      await extension.activate();
      assert(extension.isActive);
      assert.deepEqual(extension.packageJSON.extensionKind,['workspace']);
      const commands = await vscode.commands.getCommands(true);
      for (const command of ['gitGuiPlus.open', 'gitGuiPlus.refresh', 'gitGuiPlus.openMerge', 'gitGuiPlus.compareWithCurrent','gitGuiPlus.openWorkbench','gitGuiPlus.openCommit',...guiActions.filter(a=>a!=='refresh').map(a=>`gitGuiPlus.${a}`)]) {
        assert(commands.includes(command), `缺少命令：${command}`);
      }
      await vscode.commands.executeCommand('gitGuiPlus.refresh');
    }],
    ['真实工作区仓库树与冲突/分支节点', async () => {
      assert.equal(vscode.workspace.workspaceFolders?.length, 4);
      repositories = await discoverWorkspace(git);
      assert.equal(repositories.length, 4);
      assert.equal(repo('merge').conflictCount, 3);
      assert.equal(repo('rebase').conflictCount, 1);
      assert.equal(repo('add-add').conflictCount, 1);
      await tree.refresh();
      const nodes = await tree.getChildren();
      assert.equal(nodes.filter(node => node.kind === 'repository').length, 4);
      const conflicts = await tree.getChildren({ kind: 'conflicts', repository: repo('merge') });
      assert.equal(conflicts.length, 3);
      for (const node of conflicts) {
        const item = tree.getTreeItem(node);
        assert.equal(item.contextValue, 'gitGuiPlus.conflict');
        assert.equal(item.command?.command, 'gitGuiPlus.openMerge');
      }
      const branches = await tree.getChildren({ kind: 'branch-group', branchKind: 'local', repository: repo('compare') });
      assert.equal(branches.length, 2);
      assert(branches.every(node => tree.getTreeItem(node).command?.command === 'gitGuiPlus.compareWithCurrent'));
    }],
    ['真实 Merge/Rebase/add-add 快照与安装包计算 Worker', async () => {
      const rebase = repo('rebase');
      const conflicts = await git.getConflicts(rebase);
      const snapshot = await git.createMergeSnapshot(rebase, conflicts, conflicts[0].path, 'host-rebase');
      assert.equal(snapshot.operation.kind, 'rebase');
      assert(snapshot.left?.content.includes('upstream'));
      assert(snapshot.right?.content.includes('replayed'));
      const add = repo('add-add');
      const added = await git.getConflicts(add);
      assert.equal((await git.createMergeSnapshot(add, added, added[0].path, 'host-add')).base, null);
      const worker = new Worker(path.join(extensionPath, 'dist/merge-worker.js'), { workerData: {
        base: snapshot.base?.content ?? null, left: snapshot.left!.content, right: snapshot.right!.content,
      } });
      try {
        const result = await new Promise<{ model: { blocks: { kind: string }[] } }>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('安装包 Worker 超时。')), 15000);
          worker.once('message', value => { clearTimeout(timer); resolve(value); });
          worker.once('error', error => { clearTimeout(timer); reject(error); });
        });
        assert(result.model.blocks.some(block => block.kind === 'conflict'));
      } finally { await worker.terminate(); }
    }],
    ['固定分支比较方向、独有提交与二进制差异', async () => {
      const repository = repo('compare');
      const target = (await git.getBranches(repository)).find(branch => branch.name === 'feature');
      assert(target);
      const snapshot = await git.createCompareSnapshot(repository, target, 'host-compare');
      assert.equal(snapshot.ahead, 1);
      assert.equal(snapshot.behind, 1);
      for (const status of ['A', 'D', 'M', 'R']) assert(snapshot.files.some(file => file.status === status));
      assert(snapshot.commits.some(commit => commit.side === 'current'));
      assert(snapshot.commits.some(commit => commit.side === 'target'));
      const diff = await git.getFileDiff(repository, snapshot, 'settings.txt');
      assert(diff.patch.includes('-base') && diff.patch.includes('+feature'));
      assert.equal((await git.getFileDiff(repository, snapshot, 'binary.bin')).binary, true);
    }],
    ['真实只读文档提供器与 VS Code 完整 Diff', async () => {
      const provider = new SnapshotDocuments();
      const scheme = 'git-gui-plus-host-test';
      const registration = vscode.workspace.registerTextDocumentContentProvider(scheme, {
        provideTextDocumentContent: uri => provider.provideTextDocumentContent(uri.with({ scheme: SnapshotDocuments.scheme })),
      });
      try {
        const a = provider.put('文件.txt', 'left\n').with({ scheme });
        const b = provider.put('文件.txt', 'right\n').with({ scheme });
        assert.equal((await vscode.workspace.openTextDocument(a)).getText(), 'left\n');
        await vscode.commands.executeCommand('vscode.diff', a, b, '宿主只读 Diff 验证');
        await waitFor(() => vscode.window.tabGroups.all.some(group => group.tabs.some(tab =>
          tab.input instanceof vscode.TabInputTextDiff && tab.input.original.toString() === a.toString())), '完整 Diff 未打开。');
        assert.throws(() => provider.put('binary.bin', Buffer.from([0, 1])));
      } finally { registration.dispose(); provider.dispose(); }
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    }],
    ['已激活插件命令打开/切换真实 Webview 标签且不写盘', async () => {
      const repository = repo('merge');
      const before = await cli.runBuffer(['ls-files', '--stage', '-z'], repository.rootPath);
      const conflicts = await git.getConflicts(repository);
      const compare = repo('compare');
      const branch = (await git.getBranches(compare)).find(candidate => candidate.name === 'feature');
      assert(branch);
      await vscode.commands.executeCommand('gitGuiPlus.compareWithCurrent', { kind: 'branch', repository: compare, branch });
      await waitFor(() => vscode.window.tabGroups.all.some(group => group.tabs.some(tab => tab.input instanceof vscode.TabInputWebview)), '工作台 Webview 未打开。');
      await vscode.commands.executeCommand('gitGuiPlus.compareWithCurrent', { kind: 'branch', repository: compare, branch });
      const workbenchTabs = () => vscode.window.tabGroups.all.flatMap(group=>group.tabs).filter(tab=>tab.label==='Git GUI Plus · 工作台');
      assert.equal(workbenchTabs().length,1,'连续比较入口只能创建一个工作台。');
      await vscode.commands.executeCommand('gitGuiPlus.openMerge', { kind: 'conflict', repository, conflict: conflicts[0] });
      assert.equal(workbenchTabs().length,1,'比较与合并必须复用同一个工作台。');
      assert((await cli.runBuffer(['ls-files', '--stage', '-z'], repository.rootPath)).equals(before));
      await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    }],
    ['真实 dirty 文档守卫与 workspace.fs 单文件 BOM/CRLF 写回暂存', async () => {
      const repository = repo('merge');
      const conflicts = await git.getConflicts(repository);
      const file = 'samples/bom-crlf.txt';
      const snapshot = await git.createMergeSnapshot(repository, conflicts, file, 'host-write');
      assert.equal(snapshot.bom, true);
      assert.equal(snapshot.eol, 'CRLF');
      const uri = resourceUri(repository,file);
      const document = await vscode.workspace.openTextDocument(uri);
      const original = document.getText();
      const edit = new vscode.WorkspaceEdit();
      edit.insert(uri, new vscode.Position(0, 0), 'dirty\n');
      assert(await vscode.workspace.applyEdit(edit));
      assert(document.isDirty);
      let writes = 0;
      const options = {
        isDirty: () => document.isDirty,
        writeFile: async (filePath: string, content: Uint8Array) => {
          writes++;
          await vscode.workspace.fs.writeFile(resourceUri(repository,path.relative(repository.rootPath,filePath)), content);
        },
      };
      await assert.rejects(() => git.saveMergeResult(repository, snapshot, '已解决\n', options), /未保存|dirty/i);
      assert.equal(writes, 0);
      const restore = new vscode.WorkspaceEdit();
      restore.replace(uri, new vscode.Range(new vscode.Position(0, 0), document.positionAt(document.getText().length)), original);
      assert(await vscode.workspace.applyEdit(restore));
      assert(await document.save());
      const current = await git.createMergeSnapshot(repository, await git.getConflicts(repository), file, 'host-write-2');
      const head = await cli.runText(['rev-parse', 'HEAD'], repository.rootPath);
      const status = await git.saveMergeResult(repository, current, '已解决\n', options);
      assert.equal(status.status, 'applied');
      assert.equal(writes, 1);
      const bytes = await fs.readFile(uri.fsPath);
      assert(bytes.equals(Buffer.from('\ufeff已解决\r\n')));
      assert.equal((await git.getConflicts(repository)).length, 2);
      assert.equal(await cli.runText(['rev-parse', 'HEAD'], repository.rootPath), head);
      assert.equal((await git.getOperation(repository)).kind, 'merge');
    }],
  ];
  if (process.env.GGP_GUI_PORT) cases.push(['真实鼠标/键盘工作台、确认取消、精确提交与 Shelf/Stash 闭环', async () => {
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
    await vscode.commands.executeCommand('workbench.action.closeAuxiliaryBar');
    const repository = repo('merge');
    const before = await cli.runBuffer(['ls-files', '--stage', '-z'], repository.rootPath);
    for(let i=0;i<52;i++)await cli.runText(['commit','--allow-empty','-m',`分页验证 ${i}`],repo('compare').rootPath);
    const configuration=vscode.workspace.getConfiguration('workbench'),theme=configuration.get<string>('colorTheme','Default Dark Modern');
    try {screenshots = await verifyGuiEntry(Number(process.env.GGP_GUI_PORT), path.dirname(reportPath), process.env.GGP_HOST_MODE!,
      async name => {await configuration.update('colorTheme',name,vscode.ConfigurationTarget.Global);});}
    finally {await configuration.update('colorTheme',theme,vscode.ConfigurationTarget.Global);}
    assert((await cli.runBuffer(['ls-files', '--stage', '-z'], repository.rootPath)).equals(before));
    guiEntryVerified = true;
    await vscode.commands.executeCommand('workbench.action.closeAllEditors');
  }]);
  try {
    for (const [name, execute] of cases) {
      const started = Date.now();
      try {
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {await Promise.race([execute(),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(new Error(`宿主用例超时：${name}`)),240000);})]);}
        finally {clearTimeout(timer);}
        results.push({ name, status: 'passed', durationMs: Date.now() - started });
        console.log(`通过：${name}`);
      } catch (error) {
        results.push({ name, status: 'failed', durationMs: Date.now() - started, error: String(error) });
        throw error;
      }
    }
  } finally {
    tree.dispose();
    await fs.writeFile(reportPath, JSON.stringify({ vscode: vscode.version, platform: process.platform,
      mode: process.env.GGP_HOST_MODE, extensionPath, fixtureRoot: process.env.GGP_FIXTURE_ROOT,
      guiEntryVerified, screenshots, visualInteractionVerified: guiEntryVerified, githubOnlineVerified:false, results }, null, 2) + '\n');
  }
}
