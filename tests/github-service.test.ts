import assert from 'node:assert/strict';
import test from 'node:test';
import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as net from 'node:net';
import { spawn } from 'node:child_process';
import { withGithubCredentials } from '../src/github/credentialsBridge';

const account = {id:'test-account',label:'离线测试账户'};
const session = {id:'test-session',account,accessToken:'offline-fixture-only',scopes:['repo']};
async function load(vscode: unknown) {
  const bundled = await build({entryPoints:['src/github/service.ts'],bundle:true,write:false,platform:'node',format:'cjs',external:['vscode']});
  const module = {exports:{} as any};
  runInNewContext(bundled.outputFiles[0].text,{module,exports:module.exports,Buffer,TextDecoder,TextEncoder,console,process,fetch,URL,AbortSignal,AbortController,setTimeout,clearTimeout,
    require:(id:string)=>id==='vscode'?vscode:require(id)});
  return module.exports;
}
function context() {
  const storage=new Map<string,unknown>();
  return {extensionPath:process.cwd(),globalStorageUri:{fsPath:path.resolve('.demo/github-auth')},globalState:{get:(k:string)=>storage.get(k),update:async(k:string,v:unknown)=>{storage.set(k,v);}},storage};
}
function apiFixture() {
  const picks: string[]=[]; const inputs:string[]=[]; const notices:string[]=[]; const authCalls:any[]=[];
  const vscode={authentication:{getAccounts:async()=>[account],getSession:async(...args:any[])=>{authCalls.push(args);return session;}},
    window:{showQuickPick:async(items:any[])=>{const wanted=picks.shift();return wanted===undefined?items[0]:items.find(i=>(typeof i==='string'?i:i.label)===wanted);},
      showInputBox:async()=>inputs.shift(),showWarningMessage:async()=> '确认执行',showInformationMessage:async(text:string)=>{notices.push(text);}},commands:{getCommands:async()=>[],executeCommand:async()=>{}}};
  return {vscode,picks,inputs,notices,authCalls};
}
const response=(value:unknown,status=200)=>new Response(JSON.stringify(value),{status,headers:{'Content-Type':'application/json'}});

test('GitHub REST 仅访问官方源，权限、网络错误和取消不泄漏凭据',async()=>{
  const {GithubApi}=await load({}); const calls:any[]=[];
  const request=async(url:string,options:any)=>{calls.push({url,options});return response({login:'owner'});};
  const api=new GithubApi(session.accessToken,request);
  assert.equal((await api.call('/user')).login,'owner');
  assert.equal(calls[0].url,'https://api.github.com/user');assert.equal(calls[0].options.redirect,'error');
  await assert.rejects(()=>api.call('//evil.invalid'),/路径/);assert.equal(calls.length,1);
  for (const status of [401,403,422,500]) {
    await assert.rejects(()=>new GithubApi(session.accessToken,async()=>response({message:session.accessToken},status)).call('/user'),(e:any)=>e.message.includes(String(status))&&!e.message.includes(session.accessToken));
  }
  await assert.rejects(()=>new GithubApi(session.accessToken,async()=>{throw new Error(session.accessToken);}).call('/user'),(e:any)=>/网络/.test(e.message)&&!e.message.includes(session.accessToken));
  const abort=new AbortController();abort.abort();
  await assert.rejects(()=>new GithubApi(session.accessToken,async()=>{throw new Error('abort');},abort.signal).call('/user'),/取消/);
});

test('GitHub 账户选择使用内置 provider，关联解除不是全局退出',async()=>{
  const f=apiFixture(),{GithubService}=await load(f.vscode),c=context();
  const service=new GithubService(c);
  await service.accounts();assert.equal(c.storage.get('github.account'),account.id);
  assert.equal(f.authCalls[0][0],'github');assert.equal(f.authCalls[0][2].account.id,account.id);
  assert(!JSON.stringify([...c.storage]).includes(session.accessToken));
  f.picks.push('查看账户与授权状态');await service.accounts();assert(f.notices.some(n=>n.includes('已授权 repo')));
  assert.equal(f.authCalls[1][2].silent,true);
  f.picks.push('移除插件默认账户关联');await service.accounts();assert.equal(c.storage.get('github.account'),undefined);
  assert(f.notices.at(-1)?.includes('其他插件登录状态不变'));
});

test('GitHub 克隆分页与搜索可取消，不调用线上 Git',async()=>{
  const f=apiFixture(),{GithubService}=await load(f.vscode),endpoints:string[]=[];
  f.picks.push(account.label,'加载更多仓库…','不存在的选择');
  let gitCalls=0;
  const request=async(url:string)=>{endpoints.push(url);return response(url.includes('page=1')?Array.from({length:100},(_,i)=>({name:`r${i}`,full_name:`owner/r${i}`,private:true,clone_url:`https://github.com/owner/r${i}.git`})):[]);};
  const service=new GithubService(context(),{git:{runText:async()=>{gitCalls++;}}},request);
  await assert.rejects(()=>service.clone(),/取消/);assert.equal(endpoints.length,2);assert(endpoints[1].includes('page=2'));assert.equal(gitCalls,0);
});

test('GitHub 共享默认 private、只推当前分支，分阶段失败保留远端',async()=>{
  for (const failing of ['create','remote','push','none']) {
    const f=apiFixture(),{GithubService}=await load(f.vscode),calls:any[]=[];
    const state={head:'a'.repeat(40),headRef:'refs/heads/main',snapshotId:'snapshot',remotes:[]};
    f.picks.push(account.label,'owner','私有（默认）');f.inputs.push('repo','描述','origin');
    const request=async(url:string,opts:any)=>{calls.push({url,opts});return url.endsWith('/user')?response({login:'owner'}):url.includes('/user/orgs')?response([]):response({html_url:'https://github.com/owner/repo'},failing==='create'?422:200);};
    const gitCalls:string[][]=[];
    const ops={state:async()=>state,assertSnapshot:async()=>state,git:{runText:async(args:string[])=>{gitCalls.push(args);if(args[0]==='remote'&&failing==='remote')throw new Error('失败');if(args[0]==='push'&&failing==='push')throw new Error('失败');return '';}}};
    const service=new GithubService(context(),ops,request);
    // 离线凭据替身：验证流程，绝不连接 GitHub 或启动真实 Git 网络操作。
    service.credentials=async(_s:any,operation:any)=>operation([],{env:{}});
    if(failing==='none')assert.equal(await service.share({name:'repo'}),'https://github.com/owner/repo');
    else await assert.rejects(()=>service.share({name:'repo'}),(e:any)=>e.message.includes(failing==='create'?'创建远端仓库':failing==='remote'?'添加本地远程':'推送当前分支')&&(failing==='create'||e.message.includes('远端已创建')));
    const create=calls.find(c=>c.opts.method==='POST');assert(create);const body=JSON.parse(create.opts.body);assert.equal(body.private,true);assert.equal(body.auto_init,false);
    assert(!gitCalls.some(a=>a.includes('--force')||a[0]==='commit'||a[0]==='add'||a.includes('--tags')));
    if(failing==='none')assert(gitCalls.some(a=>a[0]==='push'&&a.includes('refs/heads/main:refs/heads/main')));
  }
});

test('GitHub 共享拒绝 unborn、detached 和已有 remote，不创建远端',async()=>{
  const f=apiFixture(),{GithubService}=await load(f.vscode);let requests=0;
  for(const state of [{head:null,headRef:'refs/heads/main'},{head:'a',headRef:null}]) {
    const service=new GithubService(context(),{state:async()=>state},async()=>{requests++;return response({});});
    await assert.rejects(()=>service.share({}),/初始提交|本地分支/);
  }
  assert.equal(requests,0);
  f.picks.push(account.label,'owner','私有（默认）');f.inputs.push('repo','','origin');
  const service=new GithubService(context(),{state:async()=>({head:'a',headRef:'refs/heads/main',remotes:[{name:'origin'}]})},async(url:string,opts:any)=>{if(opts.method==='POST')requests++;return response(url.endsWith('/user')?{login:'owner'}:[]);});
  await assert.rejects(()=>service.share({name:'repo'}),/占用/);assert.equal(requests,0);
});

async function ask(port:number,nonce:string,prompt:string) {
  return new Promise<string>((resolve,reject)=>{
    const socket=net.connect(port,'127.0.0.1');let data='';socket.on('error',reject);socket.on('data',b=>{data+=b;});socket.on('end',()=>resolve(data));
    socket.on('connect',()=>socket.write(JSON.stringify({nonce,prompt})+'\n'));
  });
}
test('短期 askpass 验证 nonce、官方仓库范围和 helper；磁盘与 argv 不含 token',async()=>{
  await fs.mkdir('.demo',{recursive:true});const storage=await fs.mkdtemp(path.resolve('.demo','credentials-'));
  const helper=path.join(storage,'helper.js');await build({entryPoints:['src/github/credentialsHelper.ts'],bundle:true,platform:'node',outfile:helper});
  await withGithubCredentials(session.accessToken,helper,storage,async(args,opts)=>{
    assert(!JSON.stringify({args,opts}).includes(session.accessToken));
    const env=opts.env!,port=Number(env.GIT_GUI_CREDENTIAL_PORT),nonce=env.GIT_GUI_CREDENTIAL_NONCE!;
    const content=await fs.readFile(env.GIT_ASKPASS!,'utf8');assert(!content.includes(session.accessToken));
    assert.equal(JSON.parse(await ask(port,nonce,"Username for 'https://github.com/owner/repo.git': ")).answer,'x-access-token');
    assert.equal(JSON.parse(await ask(port,nonce,"Password for 'https://x-access-token@github.com/owner/repo.git': ")).answer,session.accessToken);
    for(const [n,url]of [['invalid','https://github.com/owner/repo.git'],[nonce,'https://evil.invalid/owner/repo.git'],[nonce,'https://github.com/other/repo.git']]) {
      assert.equal(JSON.parse(await ask(port,n,`Password for '${url}': `)).answer,undefined);
    }
    const result=await new Promise<string>((resolve,reject)=>{
      const child=spawn(process.execPath,[helper,"Username for 'https://github.com/owner/repo.git': "],{env:{...process.env,...env}});let output='';child.stdout.on('data',b=>{output+=b;});child.on('error',reject);child.on('close',code=>code===0?resolve(output):reject(new Error(`helper 退出码 ${code}`)));
    });assert.equal(result.trim(),'x-access-token');
  },'https://github.com/owner/repo.git');
  assert(!(await fs.readdir(storage)).some(n=>n.startsWith('askpass-')));
});
