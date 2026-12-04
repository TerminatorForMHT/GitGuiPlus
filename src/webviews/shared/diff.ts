import * as monaco from 'monaco-editor/esm/vs/editor/editor.api';

export function mountReadonlyDiff(container: HTMLElement,before:string,after:string): () => void {
  const currentTheme = () => document.body.classList.contains('vscode-light') ? 'vs'
    : document.body.classList.contains('vscode-high-contrast-light') ? 'hc-light'
    : document.body.classList.contains('vscode-high-contrast') ? 'hc-black' : 'vs-dark';
  const left = monaco.editor.createModel(before,'plaintext');
  const right = monaco.editor.createModel(after,'plaintext');
  const editor = monaco.editor.createDiffEditor(container,{readOnly:true,originalEditable:false,automaticLayout:true,
    renderSideBySide:true,minimap:{enabled:false},scrollBeyondLastLine:false,theme:currentTheme()});
  editor.setModel({original:left,modified:right});
  const observer = new MutationObserver(() => monaco.editor.setTheme(currentTheme()));
  observer.observe(document.body,{attributes:true,attributeFilter:['class']});
  return () => {observer.disconnect();editor.dispose();left.dispose();right.dispose();};
}

export function patchView(text:string): HTMLElement {
  const pre = document.createElement('pre'); pre.className = 'patch-view'; pre.tabIndex = 0;
  pre.setAttribute('aria-label','只读差异内容');
  const fragment = document.createDocumentFragment();
  for (const line of text.split('\n')) {
    const row = document.createElement('div'); row.textContent = line || ' ';
    row.className = line.startsWith('@@') ? 'patch-hunk' : line.startsWith('+') && !line.startsWith('+++') ? 'patch-add'
      : line.startsWith('-') && !line.startsWith('---') ? 'patch-remove' : '';
    fragment.append(row);
  }
  pre.append(fragment);return pre;
}
