export type MergeChoice = 'left' | 'right' | 'both' | 'base';
export type BlockDecision = MergeChoice | 'pending' | 'manual';

export interface ChangeBlock {
  id: string;
  kind: 'conflict' | 'identical' | 'left' | 'right';
  base: string | null;
  left: string;
  right: string;
  baseLine: number;
  leftLine: number;
  rightLine: number;
}

export interface MergeModel {
  blocks: ChangeBlock[];
  segments: Array<{ text: string } | { blockId: string }>;
  fallback: boolean;
}

interface Edit { start: number; end: number; lines: string[] }
const normalize = (text: string) => text.replace(/\r\n/g, '\n');
const linesOf = (text: string): string[] => normalize(text).match(/[^\n]*\n|[^\n]+$/g) ?? [];

// 有预算上限的 Myers；复杂度超限时回退为整文件显式决策，不猜测结果。
function editsBetween(base: string[], target: string[]): Edit[] | null {
  const n = base.length, m = target.length;
  let frontier = new Map<number, number>([[1, 0]]);
  const trace: Map<number, number>[] = [];
  let budget = 0;
  for (let distance = 0; distance <= n + m; distance++) {
    if ((budget += frontier.size + distance * 2 + 1) > 1_000_000) return null;
    trace.push(new Map(frontier));
    for (let diagonal = -distance; diagonal <= distance; diagonal += 2) {
      let x = diagonal === -distance || (diagonal !== distance
        && (frontier.get(diagonal - 1) ?? -1) < (frontier.get(diagonal + 1) ?? -1))
        ? frontier.get(diagonal + 1) ?? 0
        : (frontier.get(diagonal - 1) ?? 0) + 1;
      let y = x - diagonal;
      while (x < n && y < m && base[x] === target[y]) { x++; y++; }
      frontier.set(diagonal, x);
      if (x < n || y < m) continue;
      const operations: Array<'equal' | 'delete' | 'insert'> = [];
      for (let d = distance; d >= 0; d--) {
        const previous = trace[d], k = x - y;
        const previousK = k === -d || (k !== d
          && (previous.get(k - 1) ?? -1) < (previous.get(k + 1) ?? -1)) ? k + 1 : k - 1;
        const px = previous.get(previousK) ?? 0, py = px - previousK;
        while (x > px && y > py) { operations.push('equal'); x--; y--; }
        if (d > 0) {
          if (x === px) { operations.push('insert'); y--; }
          else { operations.push('delete'); x--; }
        }
      }
      const edits: Edit[] = [];
      let a = 0, b = 0, active: Edit | undefined;
      for (const op of operations.reverse()) {
        if (op === 'equal') { if (active) edits.push(active); active = undefined; a++; b++; }
        else {
          active ??= { start: a, end: a, lines: [] };
          if (op === 'delete') { a++; active.end = a; }
          else active.lines.push(target[b++]);
        }
      }
      if (active) edits.push(active);
      return edits;
    }
  }
  return null;
}

export function createMergeModel(baseText: string | null, leftText: string, rightText: string): MergeModel {
  const left = linesOf(leftText), right = linesOf(rightText), base = linesOf(baseText ?? '');
  const whole = (fallback: boolean): MergeModel => ({
    fallback,
    blocks: [{ id: 'block-0', kind: normalize(leftText) === normalize(rightText) ? 'identical' : 'conflict',
      base: baseText === null ? null : normalize(baseText), left: normalize(leftText), right: normalize(rightText),
      baseLine: 1, leftLine: 1, rightLine: 1 }],
    segments: [{ blockId: 'block-0' }],
  });
  if (baseText === null) return whole(false);
  const leftEdits = editsBetween(base, left), rightEdits = editsBetween(base, right);
  if (!leftEdits || !rightEdits) return whole(true);
  const edits = [...leftEdits.map(e => ({ ...e, side: 'left' as const })),
    ...rightEdits.map(e => ({ ...e, side: 'right' as const }))].sort((a, b) => a.start - b.start || a.end - b.end);
  const model: MergeModel = { blocks: [], segments: [], fallback: false };
  let cursor = 0, leftCursor = 0, rightCursor = 0;
  for (let index = 0; index < edits.length;) {
    const start = edits[index].start;
    let end = edits[index].end;
    const group = [edits[index++]];
    while (index < edits.length && (edits[index].start < end || edits[index].start === start
      || (edits[index].start === end && (edits[index].start === edits[index].end || group.some(e => e.start === e.end))))) {
      end = Math.max(end, edits[index].end); group.push(edits[index++]);
    }
    const unchanged = base.slice(cursor, start);
    if (unchanged.length) model.segments.push({ text: unchanged.join('') });
    leftCursor += unchanged.length; rightCursor += unchanged.length;
    const project = (side: 'left' | 'right'): string[] => {
      const output: string[] = []; let position = start;
      for (const edit of group.filter(e => e.side === side)) {
        output.push(...base.slice(position, edit.start), ...edit.lines); position = edit.end;
      }
      output.push(...base.slice(position, end)); return output;
    };
    const l = project('left'), r = project('right');
    const hasLeft = group.some(e => e.side === 'left'), hasRight = group.some(e => e.side === 'right');
    const block: ChangeBlock = {
      id: `block-${model.blocks.length}`, kind: !hasLeft ? 'right' : !hasRight ? 'left' : l.join('') === r.join('') ? 'identical' : 'conflict',
      base: base.slice(start, end).join(''), left: l.join(''), right: r.join(''),
      baseLine: start + 1, leftLine: leftCursor + 1, rightLine: rightCursor + 1,
    };
    model.blocks.push(block); model.segments.push({ blockId: block.id });
    cursor = end; leftCursor += l.length; rightCursor += r.length;
  }
  if (cursor < base.length) model.segments.push({ text: base.slice(cursor).join('') });
  return model;
}

interface DraftState {
  decisions: Record<string, BlockDecision>;
  manualText: string | null;
  needsReview: boolean;
}
export interface DraftCheckpoint { state: DraftState; undo: DraftState[]; redo: DraftState[] }

export function isDraftCheckpoint(value: unknown, model: MergeModel): value is DraftCheckpoint {
  if (!value || typeof value !== 'object') return false;
  const checkpoint = value as Partial<DraftCheckpoint>;
  const valid = (state: unknown): state is DraftState => {
    if (!state || typeof state !== 'object') return false;
    const s = state as Partial<DraftState>;
    return typeof s.needsReview === 'boolean' && (s.manualText === null || typeof s.manualText === 'string' && s.manualText.length <= 4 * 1024 * 1024)
      && !!s.decisions && typeof s.decisions === 'object' && !Array.isArray(s.decisions)
      && Object.keys(s.decisions).length === model.blocks.length
      && (s.manualText !== null || !s.needsReview)
      && model.blocks.every(b => Object.hasOwn(s.decisions!, b.id)
        && ['left', 'right', 'both', 'base', 'pending', 'manual'].includes(s.decisions![b.id])
        && !(s.decisions![b.id] === 'base' && b.base === null)
        && (s.manualText === null ? s.decisions![b.id] !== 'manual' : s.decisions![b.id] === (s.needsReview ? 'pending' : 'manual')));
  };
  return valid(checkpoint.state) && Array.isArray(checkpoint.undo) && Array.isArray(checkpoint.redo)
    && checkpoint.undo.length <= 100 && checkpoint.redo.length <= 100
    && checkpoint.undo.every(valid) && checkpoint.redo.every(valid);
}

export class MergeDraft {
  private state: DraftState;
  private undoStack: DraftState[] = [];
  private redoStack: DraftState[] = [];
  private lastTyping = 0;

  constructor(readonly model: MergeModel, readonly autoApply = true, checkpoint?: DraftCheckpoint) {
    this.state = this.initialState();
    if (checkpoint) {
      const restored = structuredClone(checkpoint);
      this.state = restored.state; this.undoStack = restored.undo; this.redoStack = restored.redo;
    }
  }
  private initialState(): DraftState {
    return { decisions: Object.fromEntries(this.model.blocks.map(b => [b.id,
      this.autoApply && b.kind !== 'conflict' ? b.kind === 'right' ? 'right' : 'left' : 'pending'])),
    manualText: null, needsReview: false };
  }
  checkpoint(): DraftCheckpoint { return structuredClone({ state: this.state, undo: this.undoStack, redo: this.redoStack }); }
  get manual(): boolean { return this.state.manualText !== null; }
  get needsReview(): boolean { return this.state.needsReview; }
  get canUndo(): boolean { return this.undoStack.length > 0; }
  get canRedo(): boolean { return this.redoStack.length > 0; }
  decision(id: string): BlockDecision { return this.state.decisions[id] ?? 'pending'; }
  get pending(): ChangeBlock[] { return this.model.blocks.filter(b => this.decision(b.id) === 'pending'); }
  get resolvedIds(): string[] { return this.model.blocks.filter(b => this.decision(b.id) !== 'pending').map(b => b.id); }
  private value(block: ChangeBlock): string {
    const choice = this.decision(block.id);
    if (choice === 'both') return block.left + (block.left && block.right && !block.left.endsWith('\n') ? '\n' : '') + block.right;
    if (choice === 'left' || choice === 'right') return block[choice];
    return block.base ?? '';
  }
  get content(): string {
    if (this.state.manualText !== null) return this.state.manualText;
    const blocks = new Map(this.model.blocks.map(b => [b.id, b]));
    return this.model.segments.map(s => 'text' in s ? s.text : this.value(blocks.get(s.blockId)!)).join('');
  }
  resultLine(id: string): number {
    let text = '';
    for (const segment of this.model.segments) {
      if ('blockId' in segment && segment.blockId === id) break;
      text += 'text' in segment ? segment.text : this.value(this.model.blocks.find(b => b.id === segment.blockId)!);
    }
    return text.split('\n').length;
  }
  private transact(change: () => void, typing = false): void {
    const now = Date.now();
    if (!typing || now - this.lastTyping > 500 || this.redoStack.length) {
      this.undoStack.push(structuredClone(this.state)); if (this.undoStack.length > 100) this.undoStack.shift();
    }
    this.redoStack = []; change(); this.lastTyping = typing ? now : 0;
    let retainedChars = this.undoStack.reduce((sum, state) => sum + (state.manualText?.length ?? 0), 0);
    while (retainedChars > 2 * 1024 * 1024 && this.undoStack.length > 1) {
      retainedChars -= this.undoStack.shift()!.manualText?.length ?? 0;
    }
  }
  choose(id: string, choice: MergeChoice | 'pending'): void {
    const block = this.model.blocks.find(b => b.id === id);
    if (!block || this.manual) throw new Error('手动编辑后请复核整份结果，或撤销后继续块决策。');
    if (choice === 'base' && block.base === null) throw new Error('没有 Base，不能保留共同版本。');
    this.transact(() => { this.state.decisions[id] = choice; });
  }
  applyNonConflicting(scope: 'all' | 'left' | 'right'): void {
    if (this.manual) throw new Error('请先撤销整份手动编辑。');
    this.transact(() => { for (const b of this.model.blocks) {
      if (b.kind !== 'conflict' && (scope === 'all' || b.kind === scope || b.kind === 'identical'))
        this.state.decisions[b.id] = b.kind === 'right' ? 'right' : 'left';
    } });
  }
  chooseAll(choice: MergeChoice, onlyPending = false): void {
    if (this.manual) throw new Error('请先撤销整份手动编辑。');
    const targets = this.model.blocks.filter(b => !onlyPending || this.decision(b.id) === 'pending');
    if (choice === 'base' && targets.some(b => b.base === null)) throw new Error('没有 Base。');
    this.transact(() => { for (const b of targets) this.state.decisions[b.id] = choice; });
  }
  edit(text: string): void {
    if (normalize(text) === this.content) return;
    this.transact(() => {
      this.state.manualText = normalize(text); this.state.needsReview = true;
      for (const b of this.model.blocks) this.state.decisions[b.id] = 'pending';
    }, true);
  }
  confirmManual(): void {
    if (!this.manual) return;
    this.transact(() => {
      this.state.needsReview = false;
      for (const b of this.model.blocks) this.state.decisions[b.id] = 'manual';
    });
  }
  reset(): void { this.transact(() => { this.state = this.initialState(); }); }
  undo(): void { const previous = this.undoStack.pop(); if (previous) { this.redoStack.push(this.state); this.state = previous; this.lastTyping = 0; } }
  redo(): void { const next = this.redoStack.pop(); if (next) { this.undoStack.push(this.state); this.state = next; this.lastTyping = 0; } }
}
