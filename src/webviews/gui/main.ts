import { mountMerge } from '../merge/main';
import { mountCompare } from '../compare/main';
import { mountReadonlyDiff, patchView } from '../shared/diff';
import type { CompareFile, WebviewToHostMessage } from '../../contracts';
import './gui.css';
import type { GuiAction, GuiRequest, GuiState, GuiRepository, GuiRef, GuiFile, SavedEntry } from '../../guiContracts';
import type { HistoryCommit } from '../../git/history';
declare function acquireVsCodeApi(): {postMessage(value: unknown):void;getState(): unknown;setState(value:unknown):void};
const host = acquireVsCodeApi();
interface Draft { message: string; amend: boolean; mode: 'selected' | 'staged'; selected: string[] }
interface Local {page: string;repositoryId: string;drafts: Record<string,Draft>;expanded: Record<string,boolean>;split:number;filters:Record<string,string>;selections:Record<string,string>}
const saved = host.getState() as Partial<Local> | undefined;
const local: Local = {page:saved?.page ?? 'commit',repositoryId:saved?.repositoryId ?? '',drafts:saved?.drafts ?? {},expanded:saved?.expanded ?? {},split:saved?.split ?? 38,filters:saved?.filters ?? {},selections:saved?.selections ?? {}};
let state: GuiState = {sessionId:'',repositories:[],busy:false};
let query = '', sequence = 0, pending = '', notice = '正在读取 Git 仓库…', error = false;
let detail: {title:string;text:string;repositoryId?:string;snapshotId?:string;before?:string;after?:string} = {title:'',text:''};
let history: {repositoryId:string;commits:HistoryCommit[];ref:string;file?:string;offset:number} | undefined;
let messages: Record<string,string[]> = {};
let menu: HTMLElement | undefined;
let switching = false;
let navigationFilter: {repositoryId:string;ref:string} | undefined;
const app = document.getElementById('app')!;
const header = element('header','workbench-header'), main = element('main','workbench-main');
const content = element('section','content'), preview = element('section','preview');
const toolArea = element('section','tool-area');
const toolHeading = element('div','tool-heading');
const toolRoot = element('div','tool-root');
toolArea.append(toolHeading,toolRoot);
const layout = element('div','layout');
const splitter = element('div','splitter'); splitter.tabIndex = 0; splitter.setAttribute('role','separator');
splitter.setAttribute('aria-label','调整文件列表与差异宽度');splitter.setAttribute('aria-orientation','vertical');
layout.append(content,splitter,preview);
const noticeElement = element('footer','notice');noticeElement.setAttribute('role','status');
const operationBanner = element('div','operation-banner');
main.append(operationBanner,layout,toolArea); app.append(header,main,noticeElement);
let tool: {id:string;kind:string;view:ReturnType<typeof mountMerge>|ReturnType<typeof mountCompare>} | undefined;
let disposeDiff: (()=>void) | undefined;
let detailKey = '';
let commitFiles: {repositoryId:string;hash:string;files:CompareFile[]} | undefined;
const histories = new Map<string,NonNullable<typeof history>>();
function setSplit(value:number):void {
  local.split = Math.max(24,Math.min(68,value));layout.style.setProperty('--list-width',`${local.split}%`);
  splitter.setAttribute('aria-valuemin','24');splitter.setAttribute('aria-valuemax','68');splitter.setAttribute('aria-valuenow',String(Math.round(local.split)));persist();
}
splitter.addEventListener('pointerdown',event=>{splitter.setPointerCapture(event.pointerId);});
splitter.addEventListener('pointermove',event=>{if(splitter.hasPointerCapture(event.pointerId)){const rect=layout.getBoundingClientRect();setSplit((event.clientX-rect.left)/rect.width*100);}});
splitter.addEventListener('keydown',event=>{if(event.key==='ArrowLeft'||event.key==='ArrowRight'){event.preventDefault();setSplit(local.split+(event.key==='ArrowLeft'?-2:2));}});
const labels: Record<GuiAction,string> = {
  refresh:'刷新',checkout:'签出',checkoutRebase:'签出并变基到当前分支…',createBranch:'新建分支…',renameBranch:'重命名…',deleteBranch:'删除分支…',tracking:'设置跟踪分支…',
  compare:'与当前分支比较',worktreeDiff:'显示与工作树的差异',favorite:'收藏 / 取消收藏',stage:'添加到暂存区',unstage:'取消暂存',diff:'显示差异',discard:'回滚…',commit:'提交',commitPush:'提交并推送…',
  fetch:'获取',pullMerge:'更新（合并）',pullRebase:'更新（变基）',push:'推送…',merge:'合并到当前分支…',rebase:'将当前分支变基到目标…',continue:'继续 Git 操作',abort:'中止 Git 操作…',
  createTag:'新建标签…',deleteTag:'删除标签…',pushTag:'推送单个标签…',deleteRemoteTag:'删除远程标签…',reset:'重置 HEAD…',remotes:'管理远程…',clone:'克隆…',revision:'签出标签或修订…',history:'显示历史记录',selectionHistory:'显示选区的历史记录…',blame:'使用 Git 追溯注解',currentRevision:'显示当前修订',fileRevisionDiff:'与修订比较…',fileRefDiff:'与分支或标签比较…',
  shelfSave:'搁置选定更改…',shelfRestore:'恢复搁置…',shelfRename:'重命名搁置…',shelfDelete:'删除搁置…',shelfPreview:'预览搁置',stashSave:'隐藏更改…',stashApply:'恢复隐藏更改…',stashPop:'恢复并移除 Stash…',stashDrop:'删除 Stash…',stashPreview:'预览 Stash',
  githubAccounts:'管理 GitHub 账户',githubClone:'在 GitHub 克隆仓库',githubShare:'在 GitHub 共享项目',
};
function element<K extends keyof HTMLElementTagNameMap>(tag: K,cls = '',text = ''): HTMLElementTagNameMap[K] {
  const e = document.createElement(tag); e.className = cls; e.textContent = text; return e;
}
const persist = () => host.setState(local);
const repo = () => state.repositories.find(r => r.id === local.repositoryId);
function draft(): Draft {
  return local.drafts[local.repositoryId] ??= {message:'',amend:false,mode:'selected',selected:[]};
}
function send(action: GuiAction,extras: Partial<GuiRequest> = {}): void {
  if (!state.sessionId || state.busy || pending || switching) return;
  const r = repo(), requestId = `${Date.now()}-${++sequence}`;
  const message: GuiRequest = {type:'guiRequest',version:1,sessionId:state.sessionId,requestId,action,
    repositoryId:r?.id,snapshotId:r?.snapshotId,...extras};
  pending = requestId; notice = `正在处理：${labels[action]}`; error = false;
  host.postMessage(message); updateBusy(); updateNotice();
}
function button(text: string,click: () => void,cls = ''): HTMLButtonElement {
  const b = element('button',cls,text); b.type = 'button'; b.addEventListener('click',click); return b;
}
function actionButton(action: GuiAction,extras: Partial<GuiRequest> = {},text = labels[action]): HTMLButtonElement {
  const b = button(text,() => send(action,extras)); b.dataset.action = action;
  b.disabled = state.busy || !!pending; return b;
}
function updateBusy(): void {
  for (const b of document.querySelectorAll<HTMLButtonElement>('button[data-action]')) b.disabled = state.busy || !!pending || b.dataset.unavailable === 'true';
  for (const input of app.querySelectorAll<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>('.commit-form input,.commit-form select,.commit-form textarea,.file-row input,summary input')) input.disabled = state.busy || !!pending || input.dataset.unavailable === 'true';
  for (const control of app.querySelectorAll<HTMLButtonElement | HTMLSelectElement>('.repository-select,.workflow-tab,.change-tabs button,.branch-selector,[aria-label="历史引用"]')) control.disabled = state.busy || !!pending || switching;
  const indicator = app.querySelector('.busy'); if (indicator) indicator.textContent = state.busy || pending || switching ? '● 正在处理' : '● 就绪';
}
function updateNotice(): void { const e = app.querySelector('.notice'); if (e) { e.textContent = notice; e.classList.toggle('error',error); } }
function unavailable(b: HTMLButtonElement,reason: string): HTMLButtonElement { b.disabled = true; b.dataset.unavailable = 'true'; b.title = reason; return b; }
function go(page: string,repositoryId?:string,ref?:string): void {
  if (!state.sessionId || state.busy || pending || switching) return;
  if (tool && 'retain' in tool.view) tool.view.retain();
  switching = true;navigationFilter = ref && repositoryId ? {repositoryId,ref} : undefined;updateBusy();
  host.postMessage({type:'guiSwitch',sessionId:state.sessionId,page,repositoryId});
}
function applyGo(page:string,repositoryId?:string):void {
  switching = false;
  if(navigationFilter){const filter=navigationFilter;local.filters[filter.repositoryId]=filter.ref;histories.delete(filter.repositoryId);history=undefined;navigationFilter=undefined;}
  tool?.view.dispose();tool = undefined;
  if(repositoryId && repositoryId!==local.repositoryId) {local.repositoryId=repositoryId;history=histories.get(repositoryId);detail={title:'',text:''};commitFiles=undefined;}
  local.page=page==='branches'?'commit':page;persist();closeMenu();render();
  if(page==='branches') showBranches();
  maybeLoadHistory();
}
function maybeLoadHistory():void {
  const r=repo();if(!tool && local.page==='history' && r?.head && !history && !pending && !state.busy) send('history',{ref:local.filters[r.id] ?? 'HEAD'});
}
function showBranches():void {
  const r=repo();if(!r)return;closeMenu();
  menu=element('div','context-menu branch-picker');menu.setAttribute('role','dialog');menu.setAttribute('aria-label','分支上下文');
  const search=element('input','branch-search');search.setAttribute('aria-label','搜索分支');search.placeholder='搜索本地、远程分支和标签';
  const list=element('div','branch-list');const paint=()=>{const previous=query;query=search.value;list.replaceChildren();renderBranches(list,r);query=previous;};
  search.addEventListener('input',paint);menu.append(search,list,actionButton('createBranch'));
  document.body.append(menu);const rect=header.getBoundingClientRect();menu.style.left='12px';menu.style.top=`${rect.bottom}px`;paint();search.focus();
}
function closeMenu(): void { menu?.remove(); menu = undefined; }
function contextMenu(event: MouseEvent,items: {action:GuiAction;extras?:Partial<GuiRequest>;text?:string;reason?:string}[]): void {
  event.preventDefault(); closeMenu();
  menu = element('div','context-menu'); menu.setAttribute('role','menu');
  for (const item of items) {
    const b = actionButton(item.action,item.extras,item.text); b.setAttribute('role','menuitem');
    if (item.reason) unavailable(b,item.reason);
    b.addEventListener('click',closeMenu); menu.append(b);
  }
  document.body.append(menu);
  const bounds = menu.getBoundingClientRect();
  menu.style.left = `${Math.max(4,Math.min(event.clientX,window.innerWidth-bounds.width-8))}px`;
  menu.style.top = `${Math.max(4,Math.min(event.clientY,window.innerHeight-bounds.height-8))}px`;
  menu.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus();
  menu.addEventListener('keydown',e => {
    if (e.key === 'Escape') { closeMenu(); return; }
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault(); const buttons = Array.from(menu!.querySelectorAll<HTMLButtonElement>('button:not(:disabled)'));
      const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
      buttons[(index+(e.key === 'ArrowDown' ? 1 : -1)+buttons.length)%buttons.length]?.focus();
    }
  });
}
function group(title: string,key: string,open = false): HTMLDetailsElement {
  const d = element('details','group'); d.open = query ? true : local.expanded[key] ?? open;
  d.append(element('summary','',title)); d.addEventListener('toggle',() => {local.expanded[key] = d.open; persist();}); return d;
}
function branchMenu(event: MouseEvent,ref: GuiRef,r = repo()!): void {
  const extras = {ref:ref.ref,repositoryId:r.id,snapshotId:r.snapshotId};
  const items: Parameters<typeof contextMenu>[1] = [];
  if (!ref.current) items.push({action:'checkout',extras,reason:ref.occupied ? '被其他 worktree 占用' : undefined});
  items.push({action:'createBranch',extras,text:`从 '${ref.name}' 新建分支…`});
  if (!ref.current && ref.kind !== 'tag') items.push({action:'checkoutRebase',extras,reason:ref.occupied ? '被其他 worktree 占用' : undefined});
  items.push({action:'compare',extras},{action:'worktreeDiff',extras});
  if (ref.current) items.push({action:'pullMerge',extras},{action:'pullRebase',extras},{action:'push',extras});
  else if (ref.kind !== 'tag') {
    items.push({action:'rebase',extras},{action:'merge',extras});
    if (ref.kind === 'remote') items.push({action:'pullRebase',extras,text:'使用“变基”拉入当前分支'},{action:'pullMerge',extras,text:'使用“合并”拉入当前分支'});
  }
  if (ref.kind === 'local') items.push({action:'renameBranch',extras,reason:ref.occupied ? '被其他 worktree 占用' : undefined},{action:'tracking',extras});
  if (ref.kind === 'tag') items.push({action:'pushTag',extras},{action:'deleteRemoteTag',extras});
  items.push({action:'favorite',extras},{action:ref.kind === 'tag' ? 'deleteTag' : 'deleteBranch',extras,reason:ref.current || ref.occupied ? '当前或占用分支不能删除' : undefined});
  contextMenu(event,items);
}
function branchRow(ref: GuiRef,r: GuiRepository,short = false): HTMLElement {
  const row = element('div','branch-row'); row.tabIndex = 0; row.dataset.ref = ref.ref; row.setAttribute('role','treeitem');
  const favorite = r.favorites.includes(ref.ref);
  const extras = {ref:ref.ref,repositoryId:r.id,snapshotId:r.snapshotId};
  const star = actionButton('favorite',extras,favorite ? '★' : '☆'); star.className = `star ${favorite ? 'favorite' : ''}`; star.setAttribute('aria-label',`${favorite ? '取消收藏' : '收藏'} ${ref.name}`);
  const name = element('span','ref-name',`${ref.current ? '◆ ' : ref.kind === 'tag' ? '◇ ' : '⑂ '}${short ? ref.name.split('/').pop() : ref.name}`);
  const meta = element('span','muted',ref.current ? `${ref.upstream || '未设置跟踪'} ↑${r.ahead} ↓${r.behind}` : ref.occupied ? '其他工作树占用' : ref.upstream || ref.objectId.slice(0,8));
  const more = button('›',() => { const rect = more.getBoundingClientRect(); branchMenu(new MouseEvent('contextmenu',{clientX:rect.left,clientY:rect.bottom}),ref,r); });
  more.setAttribute('aria-label',`${ref.name} 操作菜单`);
  row.append(star,name,meta,more); row.addEventListener('contextmenu',e => branchMenu(e,ref,r));
  row.addEventListener('click',e => { if (!(e.target as HTMLElement).closest('button')) go('history',r.id,ref.ref); });
  row.addEventListener('keydown',e => { if(e.target===row && e.key==='Enter'){e.preventDefault();go('history',r.id,ref.ref);} });
  row.addEventListener('keydown',e => { if (e.key === 'ContextMenu' || (e.shiftKey && e.key === 'F10')) { e.preventDefault(); const rect = row.getBoundingClientRect(); branchMenu(new MouseEvent('contextmenu',{clientX:rect.left,clientY:rect.bottom}),ref,r); } });
  return row;
}
function branchFolders(parent: HTMLElement,refs: GuiRef[],r: GuiRepository,depth = 0,prefix = ''): void {
  const folders = new Map<string,GuiRef[]>();
  for (const ref of refs) {
    const parts = ref.name.split('/');
    if (parts.length <= depth+1) parent.append(branchRow(ref,r,true));
    else { const key = parts[depth]; const values = folders.get(key) ?? []; values.push(ref); folders.set(key,values); }
  }
  for (const [name,values] of [...folders].sort(([a],[b]) => a.localeCompare(b))) {
    const d = group(`▱ ${name}`,`${r.id}:${prefix}/${name}`,depth === 0); branchFolders(d,values,r,depth+1,`${prefix}/${name}`); parent.append(d);
  }
}
function renderBranches(content: HTMLElement,r = repo()): void {
  if (!r) return;
  const q = query.toLowerCase();
  const matches = r.refs.filter(ref => `${ref.name} ${ref.upstream} ${r.name}`.toLowerCase().includes(q));
  if (query && !matches.length) return;
  const recent = group(`${r.name} 中最近的分支`,'recent:'+r.id,true);
  for (const ref of r.recent.map(name => matches.find(x => x.ref === name)).filter((x):x is GuiRef => !!x)) recent.append(branchRow(ref,r));
  if (recent.children.length > 1) content.append(recent);
  const favorites=matches.filter(ref=>r.favorites.includes(ref.ref));
  if(favorites.length){const g=group(`收藏 · ${favorites.length}`,`favorites:${r.id}`,true);for(const ref of favorites)g.append(branchRow(ref,r));content.append(g);}
  for (const kind of ['local','remote','tag'] as const) {
    const values = matches.filter(x => x.kind === kind).sort((a,b) => Number(r.favorites.includes(b.ref))-Number(r.favorites.includes(a.ref)) || a.name.localeCompare(b.name));
    const d = group(`${r.name} 中的${kind === 'local' ? '本地分支' : kind === 'remote' ? '远程分支' : '标签'} · ${values.length}`,`${r.id}:${kind}`,kind === 'local');
    if (kind === 'remote') branchFolders(d,values,r);
    else for (const ref of values) d.append(branchRow(ref,r));
    if (!values.length) d.append(element('p','muted','没有匹配的引用。'));
    content.append(d);
  }
}
function checkedBox(files: GuiFile[],label: string): HTMLInputElement {
  const box = element('input'); box.type = 'checkbox'; box.setAttribute('aria-label',label);
  const selected = draft().selected;
  const eligible = files.filter(f => !f.conflict);
  box.checked = eligible.length > 0 && eligible.every(f => selected.includes(f.path));
  box.indeterminate = !box.checked && eligible.some(f => selected.includes(f.path)); box.disabled = !eligible.length || state.busy || !!pending;
  if (!eligible.length) box.dataset.unavailable = 'true';
  box.addEventListener('change',() => { const values = new Set(draft().selected); for (const f of eligible) { if (box.checked) values.add(f.path); else values.delete(f.path); } draft().selected = [...values]; persist(); render(); });
  return box;
}
function fileMenu(e: MouseEvent,file: GuiFile,staged: boolean): void {
  const extras = {paths:[file.path]};
  contextMenu(e,[{action:'stage',extras},{action:'unstage',extras},{action:'blame',extras,reason:file.untracked ? '未跟踪文件无追溯记录' : undefined},
    {action:'diff',extras:{...extras,mode:staged ? 'staged' : 'selected'}},{action:'fileRevisionDiff',extras},{action:'fileRefDiff',extras},{action:'history',extras},{action:'currentRevision',extras},{action:'discard',extras}]);
}
function renderCommit(content: HTMLElement): void {
  const r = repo(); if (!r) return;
  const d = draft(), toolbar = element('div','toolbar');
  for (const a of ['stage','unstage','discard','shelfSave','stashSave'] as const) toolbar.append(actionButton(a,{paths:d.selected}));
  content.append(toolbar);
  const files = r.files.filter(f => `${f.path} ${r.name}`.toLowerCase().includes(query.toLowerCase()));
  const rootGroup = group(`更改 · ${r.name} · ${r.headRef?.replace('refs/heads/','') ?? '无分支'} · ${files.length} 个文件`,'files:'+r.id,true);
  rootGroup.querySelector('summary')!.prepend(checkedBox(files,'勾选仓库全部更改'));
  const groups = [
    {name:'未暂存更改',id:'working',files:files.filter(f => !f.untracked && !f.conflict && f.worktree !== ' ')},
    {name:'已暂存更改',id:'staged',files:files.filter(f => !f.untracked && !f.conflict && f.index !== ' ')},
    {name:'未进行版本管理的文件',id:'untracked',files:files.filter(f => f.untracked)},
    {name:'冲突文件（解决后再提交）',id:'conflicts',files:files.filter(f => f.conflict)},
  ];
  for (const g of groups) {
    if (!g.files.length) continue;
    const section = group(`${g.name} · ${g.files.length} 个文件`,`${r.id}:${g.id}`,true);
    section.querySelector('summary')!.prepend(checkedBox(g.files,`勾选${g.name}`));
    for (const f of g.files) {
      const row = element('div','file-row'); row.dataset.path = f.path;
      const box = checkedBox([f],`勾选 ${f.path}`);
      const open = button(f.path.split('/').pop() ?? f.path,() => {
        local.selections[r.id]=f.path;persist();
        if(f.conflict) host.postMessage({type:'guiMerge',sessionId:state.sessionId,repositoryId:r.id,path:f.path});
        else send('diff',{paths:[f.path],mode:g.id==='staged'?'staged':'selected'});
      },'file-name');
      if(!f.conflict) open.dataset.action = 'diff';
      row.classList.toggle('selected',local.selections[r.id]===f.path);
      row.append(box,element('span','file-status',f.untracked ? '+' : f.index+f.worktree),open,element('span','muted',f.oldPath ? `${f.oldPath} → ${f.path}` : f.path));
      row.addEventListener('contextmenu',e => fileMenu(e,f,g.id === 'staged')); section.append(row);
    }
    rootGroup.append(section);
  }
  if (!files.length) rootGroup.append(element('p','empty','工作区干净，没有需要提交的更改。'));
  content.append(rootGroup);
  const form = element('section','commit-form');
  const mode = element('select'); mode.setAttribute('aria-label','提交范围');
  for (const [value,label] of [['selected','选定整文件（含未暂存内容）'],['staged','完整暂存区（保留部分暂存）']]) { const o = element('option','',label); o.value = value; mode.append(o); }
  mode.value = d.mode; if (r.operation === 'merge') {d.mode = 'staged'; mode.value = 'staged'; mode.dataset.unavailable = 'true';}
  mode.addEventListener('change',() => {d.mode = mode.value as Draft['mode'];persist();render();});
  const amendLabel = element('label','amend'); const amend = element('input'); amend.type = 'checkbox'; amend.checked = d.amend;
  amend.addEventListener('change',() => {d.amend = amend.checked;persist();validateCommit();}); amendLabel.append(amend,document.createTextNode('修正上次提交'));
  const previous = element('select'); previous.setAttribute('aria-label','最近提交信息'); previous.append(element('option','','最近提交信息…'));
  for (const msg of messages[r.id] ?? []) { const o = element('option','',msg.split('\n')[0]); o.value = msg; previous.append(o); }
  previous.addEventListener('change',() => { if (previous.selectedIndex > 0) {d.message = previous.value;persist();render();} });
  const options = element('div','toolbar'); options.append(mode,amendLabel,previous); form.append(options);
  const message = element('textarea'); message.placeholder = '输入提交信息…'; message.setAttribute('aria-label','提交信息'); message.value = d.message;
  message.addEventListener('input',() => {d.message = message.value;persist();validateCommit();}); form.append(message);
  const controls = element('div','toolbar');
  for (const a of ['commit','commitPush'] as const) {
    const b = button(labels[a],() => send(a,{paths:draft().selected,message:draft().message,amend:draft().amend,mode:draft().mode}),a === 'commit' ? 'primary' : ''); b.dataset.action = a; controls.append(b);
  }
  controls.append(element('span','muted',`${d.selected.length} 个整文件已勾选；勾选不会自动暂存。`)); form.append(controls); content.append(form);
}
function validateCommit(): void {
  const r = repo(); if (!r || local.page !== 'commit') return;
  const d = draft();
  const reason = !d.message.trim() ? '请输入提交信息' : r.files.some(f => f.conflict) ? '请先解决全部冲突'
    : ['rebase','cherry-pick'].includes(r.operation) ? '请使用继续操作' : d.mode === 'selected' && !d.selected.length && !d.amend ? '请勾选文件'
    : d.mode === 'staged' && !r.files.some(f => f.index !== ' ' && !f.untracked) && !d.amend && r.operation !== 'merge' ? '暂存区没有更改' : '';
  for (const b of app.querySelectorAll<HTMLButtonElement>('[data-action="commit"],[data-action="commitPush"]')) {b.dataset.unavailable = String(!!reason);b.title = reason;}
  updateBusy();
}
function renderSaved(content: HTMLElement,stash: boolean): void {
  const r = repo(); if (!r) return;
  content.append(element('p','muted',stash ? 'Git Stash：恢复冲突时保留记录。' : 'Shelf：独立本地备份，保存原字节及暂存分界；恢复后保留条目。'));
  content.append(actionButton(stash ? 'stashSave' : 'shelfSave',{paths:draft().selected}));
  const rows: SavedEntry[] = stash ? r.stashes : r.shelves;
  for (const entry of rows.filter(x => x.name.toLowerCase().includes(query.toLowerCase()))) {
    const card = element('section','saved-card'); card.append(element('h3','',entry.name),element('p','muted',entry.date));
    if (entry.paths) card.append(element('p','',entry.paths.join(' · ')));
    for (const action of stash ? ['stashPreview','stashApply','stashPop','stashDrop'] as const : ['shelfPreview','shelfRestore','shelfRename','shelfDelete'] as const) card.append(actionButton(action,{entryId:entry.id}));
    content.append(card);
  }
  if (!rows.length) content.append(element('p','empty',stash ? '没有隐藏的更改。' : '没有搁置记录。请在提交页勾选文件后搁置。'));
}
function renderHistory(content: HTMLElement): void {
  const r = repo(); if (!r) return;
  const bar = element('div','toolbar'), select = element('select'); select.setAttribute('aria-label','历史引用');
  for (const ref of [{ref:'HEAD',name:'HEAD'},...r.refs]) { const option = element('option','',ref.name); option.value = ref.ref; select.append(option); }
  select.value = local.filters[r.id] ?? 'HEAD';
  select.addEventListener('change',()=>{local.filters[r.id]=select.value;history=undefined;histories.delete(r.id);persist();send('history',{ref:select.value});});
  if (history?.repositoryId === r.id) {
    if (!Array.from(select.options).some(o => o.value === history!.ref)) { const frozen = element('option','',`${history.ref.slice(0,8)}（冻结快照）`); frozen.value = history.ref; select.append(frozen); }
    select.value = history.ref;
  }
  const load = button('刷新日志',() => send('history',{ref:local.filters[r.id] ?? 'HEAD'})); load.dataset.action = 'history';
  bar.append(select,load); content.append(bar);
  if (!history || history.repositoryId !== r.id) {content.append(element('p','empty','选择引用后读取历史，点击提交查看详情。'));return;}
  for (const commit of history.commits.filter(c => `${c.subject} ${c.author} ${c.hash}`.toLowerCase().includes(query.toLowerCase()))) {
    const row = actionButton('currentRevision',{ref:commit.hash,paths:history.file ? [history.file] : undefined},'');
    row.append(element('span','history-subject',`${commit.hash.slice(0,8)}  ${commit.subject}`));
    row.title = `${commit.hash} · ${commit.subject} · ${commit.author} · ${commit.date}`;
    row.className = 'history-row'; row.dataset.hash=commit.hash;
    row.addEventListener('click',()=>{local.selections[`log:${r.id}`]=commit.hash;persist();});
    row.classList.toggle('selected',local.selections[`log:${r.id}`]===commit.hash);
    row.append(element('span','muted',`${commit.author} · ${commit.date}`)); content.append(row);
  }
  if (history.commits.length >= history.offset+50) content.append(actionButton('history',{ref:history.ref,paths:history.file ? [history.file] : undefined,entryId:String(history.offset+50)},'加载更多…'));
  if(commitFiles?.repositoryId===r.id){
    const files=element('section','commit-files');files.append(element('h3','section-label',`变更文件 · ${commitFiles.files.length}`));
    for(const file of commitFiles.files) files.append(actionButton('currentRevision',{ref:commitFiles.hash,paths:[file.path]},`${file.status}  ${file.oldPath ? file.oldPath+' → ' : ''}${file.path}`));
    content.append(files);
  }
}
function render(): void {
  const active = document.activeElement as HTMLInputElement | HTMLTextAreaElement | null;
  const focusLabel = active?.getAttribute('aria-label');
  const selection = active && ['INPUT','TEXTAREA'].includes(active.tagName) ? [active.selectionStart,active.selectionEnd] : undefined;
  const scroll = content.scrollTop;
  const r=repo();
  header.replaceChildren();
  const repositories=element('select','repository-select');repositories.setAttribute('aria-label','选择仓库');
  for(const candidate of state.repositories){const option=element('option','',candidate.name);option.value=candidate.id;repositories.append(option);}
  repositories.value=local.repositoryId;repositories.disabled=state.busy||!!pending;
  repositories.addEventListener('change',()=>go(local.page,repositories.value));
  const branches=button(`⑂ ${r?.headRef?.replace('refs/heads/','') ?? r?.head?.slice(0,8) ?? '分支'} ▾`,showBranches,'branch-selector');branches.setAttribute('aria-label','分支上下文');
  const tabs=element('div','workflow-tabs');tabs.setAttribute('role','tablist');tabs.setAttribute('aria-label','Git 工作流');
  for(const [page,label] of [['commit','本地更改'],['history','Git 日志']]){
    const tab=button(label,()=>go(page),'workflow-tab');tab.setAttribute('role','tab');tab.setAttribute('aria-selected',String(page==='history'?local.page==='history':local.page!=='history'));
    tab.addEventListener('keydown',event=>{if(event.key==='ArrowLeft'||event.key==='ArrowRight'){event.preventDefault();go(page==='history'?'commit':'history');}});tabs.append(tab);
  }
  const search=element('input','search');search.placeholder=local.page==='history'?'筛选提交、作者、哈希':'筛选文件';search.setAttribute('aria-label','筛选当前列表');search.value=query;
  search.addEventListener('input',()=>{query=search.value;render();});
  const toolbar=element('div','toolbar top-actions');
  for(const a of ['fetch','pullMerge','push','refresh'] as const) toolbar.append(actionButton(a));
  toolbar.append(button('更多 ▾',()=>{const rect=toolbar.getBoundingClientRect();contextMenu(new MouseEvent('contextmenu',{clientX:rect.right-220,clientY:rect.bottom}),['pullRebase','merge','rebase','createBranch','revision','createTag','deleteTag','pushTag','deleteRemoteTag','reset','remotes','clone'].map(action=>({action:action as GuiAction})));}));
  toolbar.append(button('GitHub ▾',()=>{const rect=toolbar.getBoundingClientRect();contextMenu(new MouseEvent('contextmenu',{clientX:rect.right-220,clientY:rect.bottom}),['githubAccounts','githubClone','githubShare'].map(action=>({action:action as GuiAction})));}));
  header.append(repositories,branches,tabs,search,toolbar,element('span','busy'));
  operationBanner.replaceChildren();operationBanner.hidden=!r||r.operation==='unknown';
  if(r && r.operation!=='unknown') operationBanner.append(element('span','',`${r.operation} 正在进行`),actionButton('continue'),actionButton('abort'));
  layout.hidden=!!tool;toolArea.hidden=!tool;
  if(!tool){
    content.replaceChildren();
    if(!state.repositories.length) {
      content.append(element('p','empty',error?'仓库读取失败，请重试或复制诊断。':'未发现 Git 仓库。请打开并信任 Git 项目。'));
      content.append(actionButton('refresh',{},'重试'),button('复制诊断',()=>host.postMessage({type:'guiDiagnostics',sessionId:state.sessionId})));
    } else if(local.page==='history') renderHistory(content);
    else {
      const sub=element('div','change-tabs');sub.setAttribute('role','tablist');
      for(const [page,label] of [['commit','更改'],['shelf','Shelf'],['stash','Stash']]) {
        const tab=button(label,()=>go(page),local.page===page?'selected':'');tab.setAttribute('role','tab');tab.setAttribute('aria-selected',String(local.page===page));sub.append(tab);
      }
      content.append(sub);
      if(local.page==='shelf'||local.page==='stash') renderSaved(content,local.page==='stash');else renderCommit(content);
    }
    const stale=detail.snapshotId && state.repositories.find(r=>r.id===detail.repositoryId)?.snapshotId!==detail.snapshotId;
    const key=JSON.stringify([detail,stale]);
    if(key!==detailKey){
      detailKey=key;disposeDiff?.();disposeDiff=undefined;preview.replaceChildren();
      const heading=element('div','preview-heading',detail.title ? detail.title+(stale?' · 快照已过期，请重新读取':''):'差异预览');
      heading.append(button('关闭预览',()=>{detail={title:'',text:''};render();}));preview.append(heading);
      if(detail.before!==undefined && detail.after!==undefined){const editor=element('div','full-diff-editor');preview.append(editor);disposeDiff=mountReadonlyDiff(editor,detail.before,detail.after);}
      else preview.append(detail.title?patchView(detail.text):element('p','empty','选择文件查看差异；勾选决定提交范围，不会自动暂存。'));
    }
  }
  content.scrollTop=scroll;updateBusy();updateNotice();validateCommit();
  if (focusLabel && active && !active.isConnected) {
    const next = Array.from(app.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>('[aria-label]')).find(e => e.getAttribute('aria-label') === focusLabel);
    next?.focus({preventScroll:true});
    if (next && selection && typeof selection[0] === 'number') {try {next.setSelectionRange(selection[0],selection[1]);} catch { /* 非文本输入不设置选区。 */ }}
  }
}
window.addEventListener('message',event => {
  const m = event.data;
  if (!m || typeof m !== 'object') return;
  if(m.type==='guiTool'){
    switching=false;navigationFilter=undefined;
    tool?.view.dispose();tool=undefined;disposeDiff?.();disposeDiff=undefined;detailKey='';
    local.page=m.page;local.repositoryId=m.repositoryId;
    toolRoot.replaceChildren();toolHeading.replaceChildren(button('← 返回',()=>go(m.page)),element('span','',m.kind==='merge'?'解决冲突':'分支比较 · 固定快照'));
    const sendTool=(payload:WebviewToHostMessage)=>host.postMessage({type:'toolRequest',sessionId:state.sessionId,toolId:m.toolId,payload});
    const view=m.kind==='merge'?mountMerge(toolRoot,sendTool):mountCompare(toolRoot,sendTool);
    tool={id:m.toolId,kind:m.kind,view};persist();render();return;
  }
  if(m.type==='toolMessage'){if(tool && m.toolId===tool.id) tool.view.receive(m.payload);return;}
  if(m.type==='guiRequestStarted'){pending=m.requestId;updateBusy();return;}
  if(m.type==='guiFullDiff'){
    if(m.repositoryId!==local.repositoryId || pending!==m.requestId || tool) return;
    detail={title:m.title,text:'',repositoryId:m.repositoryId,snapshotId:m.snapshotId,before:m.before,after:m.after};render();return;
  }
  if(m.type==='guiCommitFiles') {if(m.repositoryId===local.repositoryId && pending===m.requestId && !tool){commitFiles=m;render();}return;}
  if (m.type === 'guiState') {
    const previous=state;
    state = m.state;
    for(const r of state.repositories){
      const old=previous.repositories.find(old=>old.id===r.id);
      if(old?.head!==r.head || JSON.stringify(old?.refs.map(ref=>[ref.ref,ref.objectId]))!==JSON.stringify(r.refs.map(ref=>[ref.ref,ref.objectId]))){histories.delete(r.id);if(history?.repositoryId===r.id)history=undefined;}
    }
    if (!state.repositories.some(r => r.id === local.repositoryId)) local.repositoryId = state.repositories[0]?.id ?? '';
    for (const r of state.repositories) {
      const d = local.drafts[r.id]; if (d) d.selected = d.selected.filter(p => r.files.some(f => f.path === p));
    }
    if (!pending && notice === '正在读取 Git 仓库…') notice = '选择文件查看差异；写操作需确认。';persist();render();maybeLoadHistory();
  } else if (m.type === 'guiBusy') {state.busy = m.busy;updateBusy();}
  else if (m.type === 'guiNavigate') {applyGo(m.page,m.repositoryId);}
  else if (m.type === 'guiDetail') {
    if((m.repositoryId && m.repositoryId!==local.repositoryId) || pending!==m.requestId || tool) return;
    detail = {title:m.title,text:m.text,repositoryId:m.repositoryId,snapshotId:m.snapshotId};render();
  }
  else if (m.type === 'guiHistory') {
    if(m.repositoryId!==local.repositoryId || m.requestId!==pending || tool) return;
    const append = m.offset && history && history.repositoryId === m.repositoryId && history.ref === m.ref && history.file === m.file;
    history = {repositoryId:m.repositoryId,commits:append ? [...history!.commits,...m.commits] : m.commits,ref:m.ref,file:m.file,offset:m.offset};
    histories.set(m.repositoryId,history);local.repositoryId=m.repositoryId;local.page='history';persist();render();
  } else if (m.type === 'guiMessages') messages = m.messages;
  else if (m.type === 'guiCommitted') {const d = local.drafts[m.repositoryId];if (d) {d.message = '';d.selected = [];d.amend = false;}persist();render();}
  else if (m.type === 'guiError' || m.type === 'guiResult') {
    if (!m.requestId) {switching=false;navigationFilter=undefined;notice=m.message;error=m.type==='guiError';updateNotice();if(!pending)render();return;}
    if (m.requestId !== pending) return;
    pending = '';notice = m.message;error = m.type === 'guiError';updateNotice();validateCommit();updateBusy();if(!state.repositories.length)render();if(m.type==='guiResult')maybeLoadHistory();
  }
});
document.addEventListener('pointerdown',event => {if (menu && !menu.contains(event.target as Node)) closeMenu();});
document.addEventListener('keydown',event => {if (event.key === 'Escape') closeMenu();});
window.addEventListener('beforeunload',()=>{tool?.view.dispose();disposeDiff?.();persist();});
setSplit(local.split);render();host.postMessage({type:'guiReady',version:1});
