import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { GitCli } from '../src/git/cli';

const delay = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

// 仅连接测试启动器临时开启的本机 Electron 调试端口，不操作用户正在使用的 IDE。
class Renderer {
  private sequence = 0;
  private readonly contexts = new Map<string,{id:number;sessionId?:string}>();
  private frame: {id:number;sessionId?:string} | undefined;
  async watchFrames(): Promise<void> {
    await this.send('Runtime.enable');
    await this.send('Target.setAutoAttach',{autoAttach:true,waitForDebuggerOnStart:false,flatten:true});
  }
  async findGui(): Promise<void> {
    const until = Date.now()+20000;
    while (Date.now()<until) {
      for (const context of this.contexts.values()) {
        try {
          const result = await this.send('Runtime.evaluate',{expression:'Boolean(document.querySelector("#app .search") && document.querySelector("#app .busy"))',contextId:context.id,returnByValue:true},context.sessionId);
          if (result.result?.value) {this.frame=context;return;}
        } catch { /* 已销毁的执行上下文由下一轮重新发现。 */ }
      }
      await delay(100);
    }
    throw new Error(`没有发现真实 Git 工作台执行上下文：${JSON.stringify([...this.contexts.values()])}`);
  }
  async gui<T>(expression:string): Promise<T> {
    assert(this.frame,'尚未连接工作台 iframe。');
    const result = await this.send('Runtime.evaluate',{expression,contextId:this.frame.id,returnByValue:true,awaitPromise:true},this.frame.sessionId);
    assert(!result.exceptionDetails,JSON.stringify(result.exceptionDetails)); return result.result.value;
  }
  async waitGui(expression:string,message:string): Promise<void> {
    const until=Date.now()+15000;
    while (!await this.gui<boolean>(expression)) {
      if (Date.now()>until) throw new Error(`${message}\n${await this.gui('document.body.innerText.slice(-5000)')}`);
      await delay(100);
    }
  }
  async clickGui(expression:string,right=false): Promise<void> {
    await this.waitGui(`Boolean(${expression})`,'工作台元素未出现。');
    const point = await this.gui<{x:number;y:number}>(`(() => {const e=(${expression});e.scrollIntoView({block:'nearest'});const r=e.getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`);
    const offset = await this.evaluate<{x:number;y:number}>(`(() => {const e=Array.from(document.querySelectorAll('iframe.webview')).find(e=>e.getBoundingClientRect().width>0&&e.getBoundingClientRect().height>0);if(!e) throw new Error('Webview 外层 iframe 不可见');const r=e.getBoundingClientRect();return {x:r.x,y:r.y};})()`);
    const coordinates = {x:point.x+offset.x,y:point.y+offset.y};
    const button = right ? 'right' : 'left',buttons = right ? 2 : 1;
    await this.send('Input.dispatchMouseEvent',{type:'mouseMoved',...coordinates,button:'none'});
    await this.send('Input.dispatchMouseEvent',{type:'mousePressed',...coordinates,button,buttons,clickCount:1});
    await this.send('Input.dispatchMouseEvent',{type:'mouseReleased',...coordinates,button,buttons:0,clickCount:1});
  }
  async textGui(expression:string,text:string): Promise<void> {
    await this.clickGui(expression);
    await this.send('Input.dispatchKeyEvent',{type:'keyDown',key:'a',code:'KeyA',modifiers:2,windowsVirtualKeyCode:65});
    await this.send('Input.dispatchKeyEvent',{type:'keyUp',key:'a',code:'KeyA',modifiers:2,windowsVirtualKeyCode:65});
    await this.send('Input.insertText',{text});
  }
  async key(key:string,code=key,modifiers=0): Promise<void> {
    await this.send('Input.dispatchKeyEvent',{type:'keyDown',key,code,modifiers});
    await this.send('Input.dispatchKeyEvent',{type:'keyUp',key,code,modifiers});
  }
  private readonly pending = new Map<number, { resolve: (value: any) => void; reject: (error: Error) => void }>();
  constructor(private readonly socket: WebSocket) {
    socket.addEventListener('message', event => {
      const message = JSON.parse(String(event.data));
      if (message.method === 'Target.attachedToTarget') {
        const sessionId=message.params.sessionId;
        void this.send('Runtime.enable',{},sessionId).catch(()=>{});
        void this.send('Target.setAutoAttach',{autoAttach:true,waitForDebuggerOnStart:false,flatten:true},sessionId).catch(()=>{});
      }
      if (message.method === 'Runtime.executionContextCreated') {
        const context=message.params.context;
        if (context.auxData?.isDefault) this.contexts.set(`${message.sessionId ?? ''}:${context.id}`,{id:context.id,sessionId:message.sessionId});
      }
      if (message.method === 'Runtime.executionContextDestroyed') this.contexts.delete(`${message.sessionId ?? ''}:${message.params.executionContextId}`);
      const request = this.pending.get(message.id);
      if (!request) return;
      this.pending.delete(message.id);
      if (message.error) request.reject(new Error(JSON.stringify(message.error)));
      else request.resolve(message.result);
    });
    socket.addEventListener('close', () => {
      for (const request of this.pending.values()) request.reject(new Error('测试 Renderer 已关闭。'));
      this.pending.clear();
    });
  }

  async send(method: string, params: object = {},sessionId?: string): Promise<any> {
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error(`GUI 调试请求超时：${method}`)); }, 15000);
      this.pending.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      this.socket.send(JSON.stringify({ id, method, params,sessionId }));
    });
  }

  async evaluate<T>(expression: string): Promise<T> {
    const result = await this.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true });
    assert(!result.exceptionDetails, JSON.stringify(result.exceptionDetails));
    return result.result.value;
  }

  async wait(expression: string, message: string): Promise<void> {
    const until = Date.now() + 15000;
    while (!await this.evaluate<boolean>(expression)) {
      if (Date.now() > until) {
        const text = await this.evaluate<string>('document.body.innerText.slice(-5000)');
        throw new Error(`${message}\n当前窗口文本：${text}`);
      }
      await delay(100);
    }
  }

  async click(expression: string): Promise<void> {
    await this.wait(`(() => {const e=(${expression});if(!e)return false;const r=e.getBoundingClientRect();return r.width>0&&r.height>0;})()`, '可点击 GUI 元素未出现。');
    const point = await this.evaluate<{ x: number; y: number } | null>(`(() => {
      const element = (${expression});
      if (!element) return null;
      element.scrollIntoView({block:'nearest'});
      const r = element.getBoundingClientRect();
      return r.width > 0 && r.height > 0 ? {x:r.x+r.width/2,y:r.y+r.height/2} : null;
    })()`);
    assert(point, `GUI 元素存在但不可见：${expression}`);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point, button: 'none' });
    await this.send('Input.dispatchMouseEvent', { type: 'mousePressed', ...point, button: 'left', buttons: 1, clickCount: 1 });
    await this.send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...point, button: 'left', buttons: 0, clickCount: 1 });
  }

  async hover(expression: string): Promise<void> {
    await this.wait(`Boolean(${expression})`, '工具栏标题未出现。');
    const point = await this.evaluate<{ x: number; y: number }>(`(() => {
      const r = (${expression}).getBoundingClientRect();
      return {x:r.x+r.width/2,y:r.y+r.height/2};
    })()`);
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...point, button: 'none' });
    await delay(200);
  }

  async screenshot(file: string): Promise<void> {
    await this.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 1400, y: 30, button: 'none' });
    await delay(250);
    const result = await this.send('Page.captureScreenshot', { format: 'png' });
    await fs.writeFile(file, Buffer.from(result.data, 'base64'));
  }

  close(): void { this.socket.close(); }
}

async function connect(port: number): Promise<Renderer> {
  assert(Number.isInteger(port) && port > 0 && port < 65536);
  const until = Date.now() + 15000;
  while (Date.now() < until) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
      const pages = await response.json() as { type: string; url: string; webSocketDebuggerUrl: string }[];
      const workbench = pages.find(page => page.type === 'page' && /workbench.*\.html/.test(page.url));
      if (workbench) {
        assert(workbench.webSocketDebuggerUrl.startsWith(`ws://127.0.0.1:${port}/`), '调试目标不是隔离的本机宿主。');
        const socket = new WebSocket(workbench.webSocketDebuggerUrl);
        await new Promise<void>((resolve, reject) => {
          const timer = setTimeout(() => reject(new Error('Renderer 连接超时。')), 15000);
          socket.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
          socket.addEventListener('error', () => { clearTimeout(timer); reject(new Error('Renderer 连接失败。')); }, { once: true });
        });
        return new Renderer(socket);
      }
    } catch (error) {
      if (Date.now() >= until) throw error;
    }
    await delay(100);
  }
  throw new Error('没有发现隔离测试宿主的 Workbench。');
}

const action = (label: string) => `Array.from(document.querySelectorAll('.part.sidebar .monaco-list-row')).find(row => row.querySelector('.label-name')?.textContent === ${JSON.stringify(label)})`;
const hasTab = (label: string) => `Array.from(document.querySelectorAll('.tabs-container .tab.active .label-name')).some(node => node.textContent === ${JSON.stringify(label)})`;

export async function verifyGuiEntry(port: number, artifactDirectory: string, mode: string,setTheme: (name:string) => Promise<void>): Promise<string[]> {
  const renderer = await connect(port);
  const screenshots: string[] = [];
  const capture = async (name: string) => {
    const file = path.join(artifactDirectory, `gui-${name}-${mode}.png`);
    await renderer.screenshot(file);
    screenshots.push(file);
  };
  try {
    await renderer.send('Emulation.setDeviceMetricsOverride', { width: 1600, height: 1000, deviceScaleFactor: 1, mobile: false });
    await renderer.click(`Array.from(document.querySelectorAll('.activitybar [aria-label], .activitybar [title]')).find(node => (node.getAttribute('aria-label') || node.getAttribute('title') || '').startsWith('Git GUI Plus'))`);
    await renderer.wait(`Boolean(${action('打开工作台')})`, '侧栏缺少轻量工作台入口。');
    assert.equal(await renderer.evaluate(`document.querySelectorAll('.part.sidebar .monaco-list-row').length`),1,'侧栏不应重复提供操作和仓库导航。');
    await capture('sidebar');await renderer.watchFrames();
    await renderer.click(action('打开工作台'));
    await renderer.wait(hasTab('Git GUI Plus · 工作台'),'工作台入口未打开。');
    await renderer.findGui();
    await renderer.waitGui('document.querySelectorAll(".repository-select option").length === 4 && document.querySelector(".busy").textContent.includes("就绪")','工作台未显示四个真实仓库。');
    const guiButton=(text:string)=>`Array.from(document.querySelectorAll('button')).find(e=>e.textContent===${JSON.stringify(text)})`;
    const guiAction=(name:string)=>`document.querySelector('[data-action="${name}"]')`;
    const dialogButton=(text:string)=>`Array.from(document.querySelectorAll('.monaco-dialog-box .monaco-button, .monaco-dialog-box button')).find(e=>e.textContent.includes(${JSON.stringify(text)}))`;
    const idle=()=>renderer.waitGui('document.querySelector(".busy").textContent.includes("就绪")','工作台操作未结束。');
    const selectRepo=async(name:string)=>{
      const index=await renderer.gui<number>(`Array.from(document.querySelector('.repository-select').options).findIndex(e=>e.textContent===${JSON.stringify(name)})`);
      assert(index>=0);await renderer.clickGui('document.querySelector(".repository-select")');await renderer.key('Home');
      for(let i=0;i<index;i++)await renderer.key('ArrowDown');await renderer.key('Enter');
      await renderer.waitGui(`document.querySelector('.repository-select').selectedOptions[0].textContent===${JSON.stringify(name)}`,'仓库上下文未切换。');await idle();
    };
    await selectRepo('merge');
    await renderer.clickGui(`document.querySelector('[data-path="src/settings.txt"] .file-name')`);
    await renderer.waitGui('document.querySelectorAll(".merge-app .monaco-editor").length===3','内部三向合并未加载。');
    assert.equal(await renderer.gui('getComputedStyle(document.querySelector(".merge-app")).display'),'flex','嵌入合并根节点应填满工作台。');
    await capture('merge');await renderer.clickGui(guiButton('← 返回'));
    await renderer.click(dialogButton('Cancel'));await idle();
    assert(await renderer.gui('Boolean(document.querySelector(".merge-app"))'),'取消导航应保留合并草稿。');
    await renderer.clickGui(guiButton('← 返回'));await renderer.click(dialogButton('保留草稿'));await idle();
    await renderer.waitGui('!document.querySelector(".merge-app")','内部合并未关闭。');
    await selectRepo('compare');
    const root=path.join(process.env.GGP_FIXTURE_ROOT!,'compare'),git=new GitCli();
    const head=await git.runText(['rev-parse','HEAD'],root);
    await renderer.clickGui('document.querySelector(".branch-selector")');
    await renderer.textGui('document.querySelector(".branch-search")','feature');
    await renderer.waitGui('document.querySelectorAll(".branch-row").length===1','分支搜索未生效。');
    await renderer.clickGui('document.querySelector(".branch-row")');await idle();
    assert.equal(await git.runText(['rev-parse','HEAD'],root),head,'单击分支不应签出。');
    await renderer.clickGui('document.querySelector(".branch-selector")');await renderer.textGui('document.querySelector(".branch-search")','feature');
    await renderer.clickGui('document.querySelector(".branch-row")',true);
    await renderer.waitGui('Boolean(document.querySelector(".context-menu [data-action=checkout]"))','分支右键菜单缺失。');
    await renderer.key('ArrowDown');await renderer.key('Escape');
    await renderer.waitGui('!document.querySelector(".context-menu")','Esc 未关闭菜单。');
    await renderer.clickGui('document.querySelector(".branch-selector")');await renderer.textGui('document.querySelector(".branch-search")','feature');
    await renderer.clickGui('document.querySelector(".branch-row")',true);await renderer.clickGui(guiAction('compare'));await idle();
    await renderer.waitGui('Boolean(document.querySelector(".compare-app .preview-file"))','内部比较未加载。');
    assert.equal(await renderer.gui('getComputedStyle(document.querySelector(".compare-app")).display'),'flex','嵌入比较根节点应填满工作台。');
    await renderer.clickGui(`document.querySelector('.preview-file[title="settings.txt"]')`);
    await renderer.waitGui('!document.querySelector(".compare-app .command-button").disabled','比较差异未就绪。');
    await renderer.clickGui(guiButton('完整 Diff'));
    await renderer.waitGui('Boolean(document.querySelector(".compare-app .monaco-diff-editor"))','完整差异未在工作台内打开。');
    await renderer.waitGui('document.querySelector(".compare-app .monaco-diff-editor").textContent.includes("base") && document.querySelector(".compare-app .monaco-diff-editor").textContent.includes("feature")','完整差异未显示真实左右文本。');
    assert.equal(await renderer.gui('document.querySelector(".compare-app .monaco-diff-editor").textContent.includes("[object Object]")'),false);
    await capture('compare');await renderer.clickGui(guiButton('← 返回'));
    await renderer.waitGui('!document.querySelector(".compare-app")','内部比较未关闭。');
    assert.equal(await renderer.evaluate(`Array.from(document.querySelectorAll('.tabs-container .tab .label-name')).filter(e=>e.textContent==='Git GUI Plus · 工作台').length`),1,'插件不应创建多个标签。');
    await renderer.click(`Array.from(document.querySelectorAll('.activitybar [aria-label]')).find(node => node.getAttribute('aria-label').startsWith('Explorer'))`);
    await renderer.click(`Array.from(document.querySelectorAll('.statusbar-item')).find(node => node.innerText.includes('Git GUI Plus'))`);
    await renderer.wait(hasTab('Git GUI Plus · 工作台'),'状态栏没有直接定位工作台。');
    await renderer.clickGui(guiButton('GitHub ▾'));
    assert.equal(await renderer.gui('document.querySelectorAll(".context-menu button").length'),3);
    await capture('workbench');await renderer.key('Escape');
    await fs.writeFile(path.join(root,'settings.txt'),'真实 GUI 选定内容\n');
    await fs.writeFile(path.join(root,'current-only.txt'),'未选暂存内容\n');
    await git.runText(['add','--','current-only.txt'],root);
    await fs.writeFile(path.join(root,'GUI 中文.txt'),'未跟踪内容\n');
    await renderer.clickGui(guiAction('refresh'));await idle();
    await renderer.clickGui(guiButton('本地更改'));
    await renderer.waitGui(`Boolean(document.querySelector('[data-path="settings.txt"]'))`,'提交更改未出现。');
    const beforeIndex=await git.runBuffer(['ls-files','--stage','-z'],root);
    await renderer.clickGui(`document.querySelector('[data-path="settings.txt"] .file-name')`);await idle();
    assert((await git.runBuffer(['ls-files','--stage','-z'],root)).equals(beforeIndex),'单击文件不应暂存。');
    assert.equal(await renderer.gui(`document.querySelector('[data-path="settings.txt"] input').checked`),false);
    await renderer.clickGui(`document.querySelector('[data-path="settings.txt"] input')`);
    assert.equal(await renderer.gui('document.querySelector("summary input").indeterminate'),true,'仓库复选框应为中间态。');
    await renderer.textGui('document.querySelector("textarea")','GUI 鼠标提交验证');
    await renderer.clickGui(`document.querySelector('[data-path="settings.txt"] .file-name')`,true);
    await renderer.clickGui(guiAction('fileRevisionDiff'));
    await renderer.wait(`Array.from(document.querySelectorAll('.quick-input-widget')).some(e=>e.getBoundingClientRect().height>0)`,'修订比较输入框未出现。');
    await renderer.key('Enter');await idle();
    await renderer.waitGui('document.querySelector(".preview .monaco-diff-editor")?.textContent.includes("base") && document.querySelector(".preview .monaco-diff-editor")?.textContent.includes("真实")','文件修订比较未显示真实左右文本。');
    await capture('commit');
    await renderer.clickGui(guiAction('commit'));
    await renderer.wait(`Boolean(${dialogButton('Cancel')})`,'真实提交确认框未出现。');await capture('confirmation');
    await renderer.click(dialogButton('Cancel'));await idle();
    await renderer.waitGui('document.querySelector(".notice").textContent.includes("取消")','取消未显示。');
    assert.equal(await git.runText(['rev-parse','HEAD'],root),head,'原生确认取消仍创建了提交。');
    await renderer.clickGui(guiAction('commit'));
    await renderer.click(dialogButton('确认执行'));await idle();
    await renderer.waitGui('!document.querySelector(".notice").classList.contains("error")','真实 GUI 提交失败。');
    assert.equal(await git.runText(['show','HEAD:settings.txt'],root),'真实 GUI 选定内容\n');
    assert.equal(await git.runText(['show','HEAD:current-only.txt'],root),'current\n');
    assert.equal(await git.runText(['show',':current-only.txt'],root),'未选暂存内容\n');
    assert.equal(await renderer.gui('document.querySelector("textarea").value'),'','成功后提交草稿未清空。');
    await renderer.clickGui(guiButton('Git 日志'));await idle();
    await renderer.clickGui(`document.querySelector('[aria-label="历史引用"]')`);await renderer.key('Home');await renderer.key('Enter');await idle();
    await renderer.waitGui('document.querySelectorAll(".history-row").length===50','日志未自动加载首批分页。');
    await renderer.clickGui(guiButton('加载更多…'));await idle();
    await renderer.waitGui('document.querySelectorAll(".history-row").length>50','历史分页没有追加提交。');
    await renderer.clickGui('document.querySelector(".history-row")');await idle();
    const historyLayout = `Array.from(document.querySelectorAll('.history-row')).every((row,index,rows)=>{
      const box=row.getBoundingClientRect();
      return box.height>=32 && (!index || box.top>=rows[index-1].getBoundingClientRect().bottom-.5)
        && Array.from(row.children).every(child=>{const rect=child.getBoundingClientRect();return !rect.height || (rect.top>=box.top-.5 && rect.bottom<=box.bottom+.5 && rect.left>=box.left-.5 && rect.right<=box.right+.5);});
    })`;
    await renderer.waitGui(historyLayout,'宽屏日志文本溢出行高或相邻行重叠。');await capture('history');
    await renderer.send('Emulation.setDeviceMetricsOverride',{width:900,height:800,deviceScaleFactor:1,mobile:false});
    await renderer.waitGui('getComputedStyle(document.querySelector(".history-row .muted")).display==="none"','窄屏日志未折叠作者与日期。');
    await renderer.waitGui(historyLayout,'窄屏日志文本溢出或相邻行重叠。');await capture('history-narrow');
    await renderer.send('Emulation.setDeviceMetricsOverride',{width:1600,height:1000,deviceScaleFactor:1,mobile:false});
    const nav=(text:string)=>guiButton(({提交:'本地更改','搁置 Shelf':'Shelf','隐藏更改 Stash':'Stash'} as Record<string,string>)[text] ?? text);
    const quick=(text:string)=>`Array.from(document.querySelectorAll('.quick-input-list .monaco-list-row')).find(e=>e.getBoundingClientRect().height>0&&e.innerText.includes(${JSON.stringify(text)}))`;
    const nameInput=async()=>{
      await renderer.wait(`Array.from(document.querySelectorAll('.quick-input-widget')).some(e=>e.getBoundingClientRect().height>0)`,'名称输入框未出现。');
      await renderer.key('Enter');
    };
    const success=async()=>{await idle();assert.equal(await renderer.gui('document.querySelector(".notice").classList.contains("error")'),false,await renderer.gui('document.querySelector(".notice").textContent'));};
    await fs.writeFile(path.join(root,'current-only.txt'),'Shelf 工作区内容\n');
    await renderer.clickGui(guiAction('refresh'));await idle();
    await renderer.clickGui(nav('提交'));
    await renderer.clickGui(`document.querySelector('summary input')`);
    const savedIndex=await git.runBuffer(['ls-files','--stage','-z'],root);
    await renderer.clickGui(guiAction('shelfSave'));await nameInput();await renderer.click(dialogButton('确认执行'));await success();
    assert.equal(await git.runText(['status','--porcelain'],root),'','Shelf 未清除所选更改。');
    await renderer.clickGui(nav('搁置 Shelf'));await idle();
    await renderer.waitGui('document.querySelectorAll(".saved-card").length===1 && document.querySelector(".change-tabs .selected").textContent==="Shelf"','Shelf 条目未显示。');
    await renderer.clickGui(guiAction('shelfPreview'));await success();await capture('shelf');
    await renderer.clickGui(guiAction('shelfRestore'));await renderer.click(dialogButton('确认执行'));await success();
    assert((await git.runBuffer(['ls-files','--stage','-z'],root)).equals(savedIndex),'Shelf 未恢复原暂存分界。');
    assert.equal(await fs.readFile(path.join(root,'current-only.txt'),'utf8'),'Shelf 工作区内容\n');
    assert.equal(await fs.readFile(path.join(root,'GUI 中文.txt'),'utf8'),'未跟踪内容\n');
    await renderer.clickGui(guiAction('shelfRestore'));await renderer.click(dialogButton('确认执行'));await idle();
    assert.equal(await renderer.gui('document.querySelector(".notice").classList.contains("error")'),true);
    assert.equal(await renderer.gui('document.querySelectorAll(".saved-card").length'),1,'冲突后 Shelf 条目应保留。');
    await renderer.clickGui(nav('提交'));await renderer.clickGui(`document.querySelector('summary input')`);
    await renderer.clickGui(guiAction('stashSave'));await nameInput();await renderer.click(quick('包含未跟踪文件'));await renderer.click(dialogButton('确认执行'));await success();
    assert.equal(await git.runText(['status','--porcelain'],root),'','Stash 未清除所选更改。');
    await renderer.clickGui(nav('隐藏更改 Stash'));await idle();
    await renderer.waitGui('document.querySelectorAll(".saved-card").length===1 && document.querySelector(".change-tabs .selected").textContent==="Stash"','Stash 条目未显示。');
    await renderer.clickGui(guiAction('stashPreview'));await success();await capture('stash');
    await renderer.clickGui(guiAction('stashApply'));await renderer.click(quick('恢复原暂存状态'));await renderer.click(dialogButton('确认执行'));await success();
    assert((await git.runBuffer(['ls-files','--stage','-z'],root)).equals(savedIndex),'Stash 未恢复原暂存分界。');
    assert.equal(await fs.readFile(path.join(root,'current-only.txt'),'utf8'),'Shelf 工作区内容\n');
    await renderer.clickGui(guiAction('stashPop'));await renderer.click(quick('恢复原暂存状态'));await renderer.click(dialogButton('确认执行'));await idle();
    assert.equal(await renderer.gui('document.querySelector(".notice").classList.contains("error")'),true);
    assert.equal(await renderer.gui('document.querySelectorAll(".saved-card").length'),1,'失败后 Stash 条目应保留。');
    await renderer.clickGui(guiAction('stashDrop'));await renderer.click(dialogButton('确认执行'));await success();
    await renderer.waitGui('document.querySelectorAll(".saved-card").length===0','删除 Stash 后列表未刷新。');
    assert.equal((await git.runText(['stash','list'],root)).trim(),'','Stash 条目未实际删除。');
    await setTheme('Default Light Modern');
    await renderer.waitGui('document.body.classList.contains("vscode-light")','亮色主题未同步工作台。');
    const light=await renderer.gui('getComputedStyle(document.body).backgroundColor');await capture('light');
    await setTheme('Default High Contrast');
    await renderer.waitGui('document.body.classList.contains("vscode-high-contrast")','高对比主题未同步工作台。');
    assert.notEqual(await renderer.gui('getComputedStyle(document.body).backgroundColor'),light);await capture('high-contrast');
    await setTheme('Default Dark Modern');
    await renderer.waitGui('document.body.classList.contains("vscode-dark")','暗色主题未恢复。');
    await renderer.send('Emulation.setDeviceMetricsOverride',{width:900,height:800,deviceScaleFactor:1,mobile:false});await capture('narrow');
    await renderer.clickGui('document.querySelector(".splitter")');
    const split=await renderer.gui<number>('Number(document.querySelector(".splitter").getAttribute("aria-valuenow"))');
    await renderer.key('ArrowRight');assert.equal(await renderer.gui('Number(document.querySelector(".splitter").getAttribute("aria-valuenow"))'),split+2);
    return screenshots;
  } catch (error) {
    await capture('failure').catch(() => {});
    throw error;
  } finally { renderer.close(); }
}
