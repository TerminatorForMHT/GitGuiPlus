import assert from 'node:assert/strict';
import test from 'node:test';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { tmpdir } from 'node:os';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';
import { GitCli, GitCliError } from '../src/git/cli';
import { GitRepositoryService } from '../src/git/repository';

class Resource {
  constructor(readonly scheme:string,readonly authority:string,readonly path:string) {}
  get fsPath() { return this.path; }
  toString() { return `${this.scheme}://${this.authority}${encodeURI(this.path)}`; }
  with(change:{path?:string;scheme?:string;authority?:string}) {return new Resource(change.scheme ?? this.scheme,change.authority ?? this.authority,change.path ?? this.path);}
  static parse(value:string) {const u=new URL(value);return new Resource(u.protocol.slice(0,-1),u.host,decodeURI(u.pathname));}
}
const Uri={file:(p:string)=>new Resource('file','',p),parse:Resource.parse,joinPath:(u:Resource,...parts:string[])=>u.with({path:path.join(u.path,...parts)})};
async function load(entry:string,vscode:unknown) {
  const result=await build({entryPoints:[entry],bundle:true,write:false,format:'cjs',platform:'node',external:['vscode']});
  const module={exports:{} as any};
  runInNewContext(result.outputFiles[0].text,{module,exports:module.exports,console,Buffer,TextDecoder,TextEncoder,process,setTimeout,clearTimeout,
    require:(id:string)=>id==='vscode'?vscode:require(id)});
  return module.exports;
}
async function directory() {await fs.mkdir('.demo',{recursive:true});return fs.mkdtemp(path.resolve('.demo','runtime-'));}

test('Git 启动诊断区分错误 cwd、错误 executable 和非目录，并保留系统错误码',async()=>{
  const root=await directory(), missing=path.join(root,'missing');
  await assert.rejects(()=>new GitCli(missing).runText(['--version'],root),(e:unknown)=>e instanceof GitCliError && e.code==='ENOENT' && /cwd 启动前检查通过/.test(e.message));
  await assert.rejects(()=>new GitCli(missing).runText(['--version'],missing),(e:unknown)=>e instanceof GitCliError && e.code==='ENOENT' && /cwd 不可用/.test(e.message));
  const file=path.join(root,'file');await fs.writeFile(file,'x');
  await assert.rejects(()=>new GitCli().runText(['--version'],file),(e:unknown)=>e instanceof GitCliError && e.code==='ENOTDIR');
});

test('runtime 优先同宿主内置 Git 的 PATH 外路径；不可用时配置回退，错误配置不静默使用 PATH',async()=>{
  const root=await directory(), executable=path.join(root,'Git 中文 wrapper');
  await fs.writeFile(executable,'#!/bin/sh\nprintf "git version runtime-test\\n"\n',{mode:0o755});
  const settings={path:path.join(root,'bad-config')};let builtin:any={git:{path:executable}};
  const {GitRuntime}=await load('src/runtime.ts',{Uri,env:{remoteName:'ssh-remote'},workspace:{workspaceFolders:[],getConfiguration:()=>({get:()=>settings.path})},
    extensions:{getExtension:()=>({activate:async()=>({getAPI:()=>{if(!builtin)throw new Error('API unavailable');return builtin;}})})}});
  const runtime=new GitRuntime(),cli=runtime.cli;await runtime.refresh();
  assert.equal(await cli.runText(['--version'],root),'git version runtime-test\n');
  assert.equal(JSON.parse(await runtime.diagnostics()).gitSource,'内置 Git API');
  builtin=undefined;settings.path=executable;await runtime.refresh();assert.equal(runtime.cli,cli);
  assert.equal(JSON.parse(await runtime.diagnostics()).gitSource,'git.path');
  settings.path=path.join(root,'missing');await runtime.refresh();await assert.rejects(()=>cli.runText(['--version'],root),/ENOENT/);
  const diagnostic=await runtime.diagnostics();assert(!diagnostic.includes(root));assert.equal(JSON.parse(diagnostic).errorCode,'ENOENT');
  settings.path=undefined as any;await runtime.refresh();assert.match(await cli.runText(['--version'],root),/^git version /);
  assert.equal(JSON.parse(await runtime.diagnostics()).gitSource,'宿主 PATH');
});

test('远端资源保持 scheme/authority、Unicode/空格、仓库发现身份；跨宿主和越界拒绝',async()=>{
  const root='/remote/仓库 空格',folder=new Resource('vscode-remote','ssh-remote+test',root);
  const vscode={Uri,env:{remoteName:'ssh-remote'},workspace:{workspaceFolders:[{uri:folder}]}};
  const api=await load('src/workspace.ts',vscode);
  const repository={id:'original',name:'repo',rootPath:root,rootUri:folder.toString()};
  assert.equal(api.hostPath(folder),root);
  const file=api.resourceUri(repository,'目录/中文.txt');assert.equal(file.scheme,'vscode-remote');assert.equal(file.authority,folder.authority);
  assert.equal(api.relativeResource(repository,file),'目录/中文.txt');
  assert.equal(api.relativeResource(repository,file.with({authority:'ssh-remote+other'})),undefined);
  assert.equal(api.relativeResource(repository,Uri.file(file.fsPath)),undefined);
  assert.throws(()=>api.resourceUri(repository,'../outside'),/不属于/);
  assert.throws(()=>api.hostPath(folder.with({scheme:'memfs'})),/虚拟/);
  assert.throws(()=>api.hostPath(folder.with({authority:'ssh-remote+other'})),/不匹配/);
  const found=await api.discoverWorkspace({discover:async(paths:string[])=>{assert.equal(paths[0],root);return [repository];}});
  assert.equal(found[0].rootUri,folder.toString());assert.notEqual(found[0].id,repository.id);
  vscode.env.remoteName='';assert.throws(()=>api.hostPath(folder),/不匹配/);
});

test('仓库发现仅将明确非仓库当作空结果，启动和权限失败向上传递',async()=>{
  const root=await fs.mkdtemp(path.join(tmpdir(),'git-gui-runtime-'));assert.deepEqual(await new GitRepositoryService().discover([root]),[]);
  await assert.rejects(()=>new GitRepositoryService(new GitCli(path.join(root,'missing'))).discover([root]),/启动失败/);
  const cli=new GitCli();cli.runText=async()=>{throw new GitCliError('git rev-parse',128,'仓库读取权限错误。');};
  await assert.rejects(()=>new GitRepositoryService(cli).discover([root]),/权限错误/);
});
