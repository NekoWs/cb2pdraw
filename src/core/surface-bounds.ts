import { sameFormula, type Expr } from './expr.js';

type Bounds = readonly [min: number, max: number];
type Axis = { from: number; count: number };

function finiteBounds(min: number, max: number): Bounds | null {
  return Number.isFinite(min) && Number.isFinite(max) ? [min, max] : null;
}

function axisBounds(axis: Axis, step: number): Bounds | null {
  if (!Number.isSafeInteger(axis.count) || axis.count < 1) return null;
  // Match the two rounded operations used to compute an original grid point.
  return finiteBounds(axis.from, axis.from + (axis.count - 1) * step);
}

function square(a: Bounds): Bounds | null {
  const magnitude = Math.max(Math.abs(a[0]), Math.abs(a[1]));
  return finiteBounds(0, magnitude * magnitude);
}

function corners(a: Bounds, b: Bounds, op: (a: number, b: number) => number): Bounds | null {
  const first = op(a[0], b[0]);
  const second = op(a[0], b[1]);
  const third = op(a[1], b[0]);
  const fourth = op(a[1], b[1]);
  return finiteBounds(Math.min(first, second, third, fourth), Math.max(first, second, third, fourth));
}

function expressionBounds(expr: Expr, x: Bounds, z: Bounds): Bounds | null {
  switch (expr.k) {
    case 'num':
      return finiteBounds(expr.v, expr.v);
    case 'id':
      if (expr.name === 'x') return x;
      if (expr.name === 'z') return z;
      if (expr.name === 'true') return [1, 1];
      if (expr.name === 'false') return [0, 0];
      return null;
    case 'un': {
      const a = expressionBounds(expr.e, x, z);
      if (a === null) return null;
      if (expr.op === '+') return a;
      if (expr.op === '-') return [-a[1], -a[0]];
      return null;
    }
    case 'bin': {
      const a = expressionBounds(expr.a, x, z);
      const b = expressionBounds(expr.b, x, z);
      if (a === null || b === null) return null;
      switch (expr.op) {
        case '+':
          return finiteBounds(a[0] + b[0], a[1] + b[1]);
        case '-':
          return finiteBounds(a[0] - b[1], a[1] - b[0]);
        case '*':
          return sameFormula(expr.a, expr.b) ? square(a) : corners(a, b, (left, right) => left * right);
        case '/':
          if (b[0] <= 0 && b[1] >= 0) return null;
          return corners(a, b, (left, right) => left / right);
        case '^':
          return b[0] === 2 && b[1] === 2 ? square(a) : null;
        default:
          return null;
      }
    }
    case 'call': {
      const pow2 = expr.name === 'pow' && expr.args.length === 2 && expr.args[1]?.k === 'num' && expr.args[1].v === 2;
      if (expr.args.length !== 1 && !pow2) return null;
      const a = expressionBounds(expr.args[0]!, x, z);
      if (a === null) return null;
      if (pow2) return square(a);
      switch (expr.name) {
        case 'abs':
          return [0, Math.max(Math.abs(a[0]), Math.abs(a[1]))];
        case 'cos':
        case 'sin':
          return [-1, 1];
        case 'exp':
          return finiteBounds(0, 2 * Math.exp(a[1]) + Number.MIN_VALUE);
        case 'sqrt':
          if (a[0] < 0) return null;
          return finiteBounds(0, Math.max(1, a[1]));
        default:
          return null;
      }
    }
    default:
      return null;
  }
}

/** Prove finite height and layer index throughout the original XZ grid. */
export function finiteSurface(center: Expr, x: Axis, yFrom: number, z: Axis, step: number): boolean {
  if (!Number.isFinite(yFrom) || !Number.isFinite(step) || step <= 0) return false;
  const xBounds = axisBounds(x, step);
  const zBounds = axisBounds(z, step);
  if (xBounds === null || zBounds === null) return false;
  const height = expressionBounds(center, xBounds, zBounds);
  return height !== null && Number.isFinite((height[0] - yFrom) / step)
    && Number.isFinite((height[1] - yFrom) / step);
}
