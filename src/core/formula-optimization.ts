import type { Expr } from './expr.js';

export function mapChildren(expr: Expr, map: (child: Expr) => Expr): Expr {
  switch (expr.k) {
    case 'un': return { ...expr, e: map(expr.e) };
    case 'bin': return { ...expr, a: map(expr.a), b: map(expr.b) };
    case 'tern': return { ...expr, c: map(expr.c), a: map(expr.a), b: map(expr.b) };
    case 'call': return { ...expr, args: expr.args.map(map) };
    case 'tuple': return { ...expr, items: expr.items.map(map) };
    default: return expr;
  }
}

function pushChildren(expr: Expr, destination: Expr[]): void {
  switch (expr.k) {
    case 'un': destination.push(expr.e); break;
    case 'bin': destination.push(expr.a, expr.b); break;
    case 'tern': destination.push(expr.c, expr.a, expr.b); break;
    case 'call': for (const arg of expr.args) destination.push(arg); break;
    case 'tuple': for (const item of expr.items) destination.push(item); break;
  }
}

export function* walkFormula(root: Expr): IterableIterator<Expr> {
  const pending = [root];
  while (pending.length > 0) {
    const expr = pending.pop()!;
    yield expr;
    pushChildren(expr, pending);
  }
}

export type Phase = 'birth' | 'motion';

export interface FormulaUse {
  expr: Expr;
  phase: Phase;
}

export interface Definition extends FormulaUse {
  name: string;
}

const EXPENSIVE = new Set(['hypot', 'sqrt', 'sin', 'cos', 'tan', 'asin', 'acos', 'atan', 'atan2', 'exp', 'pow']);
const NUMERIC_CALLS = new Set([
  ...EXPENSIVE, 'abs', 'ceil', 'floor', 'fract', 'ln', 'log', 'max', 'min', 'round', 'sign',
]);

// Flat lets run eagerly on snapshots that may never reach the original operand.
function safeToHoist(expr: Expr, scalarInput: (name: string) => boolean): boolean {
  if (expr.k === 'id') return scalarInput(expr.name) || expr.name === 'true' || expr.name === 'false';
  if (expr.k === 'call') return NUMERIC_CALLS.has(expr.name);
  if (expr.k === 'bin' && expr.op === '/') return expr.b.k === 'num' && expr.b.v !== 0;
  return expr.k !== 'tuple';
}

interface Subexpression {
  id: number;
  children: Subexpression[];
  operators: number;
  expensive: boolean;
  safe: boolean;
  uses: number;
  phases: number;
  name?: string;
}

const phaseBit = (phase: Phase) => phase === 'birth' ? 1 : 2;

/** Intern subtrees and count uses from parents to children. A hoisted parent
 * contributes only one use of each child in its definition. */
export function extractCommon(
  definitions: Definition[], roots: FormulaUse[], scalarInput: (name: string) => boolean,
): Definition[] {
  const indexed = new Map<string, Subexpression>();
  const nodes = new WeakMap<Expr, Subexpression>();
  const pending: Expr[] = [];

  function index(expr: Expr): Subexpression {
    const cached = nodes.get(expr);
    if (cached) return cached;

    // Use one temporary buffer for child references. Each recursive call
    // appends its own range and restores the buffer before returning.
    const base = pending.length;
    pushChildren(expr, pending);
    const children: Subexpression[] = [];
    let childIds = '';
    for (let i = base; i < pending.length; i++) {
      const child = index(pending[i]!);
      children.push(child);
      childIds += `${child.id},`;
    }
    pending.length = base;
    const label = expr.k === 'id' || expr.k === 'call' ? expr.name
      : expr.k === 'num' ? expr.text : expr.k === 'bin' || expr.k === 'un' ? expr.op : '';
    // Labels may contain delimiters. The kind and child IDs cannot contain
    // colons, so keeping the label last makes this key unambiguous.
    const key = `${expr.k}:${childIds}:${label}`;
    let node = indexed.get(key);
    if (!node) {
      let operators = Number(expr.k === 'bin' || expr.k === 'un' || expr.k === 'tern');
      let expensive = expr.k === 'call' && EXPENSIVE.has(expr.name)
        || expr.k === 'bin' && (expr.op === '^' || expr.op === '**');
      let safe = safeToHoist(expr, scalarInput);
      for (const child of children) {
        operators += child.operators;
        expensive ||= child.expensive;
        safe &&= child.safe;
      }
      node = {
        id: indexed.size,
        children,
        operators,
        expensive,
        safe,
        uses: 0,
        phases: 0,
      };
      indexed.set(key, node);
    }
    nodes.set(expr, node);
    return node;
  }

  for (const { expr, phase } of [...definitions, ...roots]) {
    const node = index(expr);
    node.uses++;
    node.phases |= phaseBit(phase);
  }
  let next = 0;
  for (const node of [...indexed.values()].reverse()) {
    if (node.uses >= 2 && node.safe && (node.expensive || node.operators >= 3)) node.name = `cb_expr_${++next}`;
    for (const child of node.children) {
      child.uses += node.name ? 1 : node.uses;
      child.phases |= node.phases;
    }
  }
  if (!next) return definitions;

  const result: Definition[] = [];
  const emitted = new Set<string>();
  function replace(expr: Expr): Expr {
    const node = nodes.get(expr)!;
    if (!node.name) return mapChildren(expr, replace);
    if (!emitted.has(node.name)) {
      const value = mapChildren(expr, replace);
      result.push({ name: node.name, expr: value, phase: node.phases === 2 ? 'motion' : 'birth' });
      emitted.add(node.name);
    }
    return { k: 'id', name: node.name };
  }
  for (const def of definitions) {
    const node = nodes.get(def.expr)!;
    if (node.name && !emitted.has(node.name)) {
      node.name = def.name;
      replace(def.expr);
    } else result.push({ ...def, expr: replace(def.expr) });
  }
  for (const root of roots) root.expr = replace(root.expr);
  return result;
}
