import { describe, expect, it } from 'vitest';
import { evalConst, parseExpression, type Expr } from '../src/core/expr.js';
import { finiteSurface } from '../src/core/surface-bounds.js';

function expression(source: string): Expr {
  const [stmt] = parseExpression(source);
  if (stmt?.k !== 'expr') throw new Error('Expected an expression');
  return stmt.e;
}

function enumerate(
  center: Expr,
  x: { from: number; count: number },
  yFrom: number,
  z: { from: number; count: number },
  step: number,
): boolean {
  const env = new Map<string, number>();
  for (let zi = 0; zi < z.count; zi++) {
    env.set('z', z.from + zi * step);
    for (let xi = 0; xi < x.count; xi++) {
      env.set('x', x.from + xi * step);
      const height = evalConst(center, env);
      if (height === null || !Number.isFinite((height - yFrom) / step)) return false;
    }
  }
  return true;
}

describe('surface grid finiteness', () => {
  it('proves the benchmark ripple height across its original grid', () => {
    const ripple = expression('0.5*exp(0-(x^2+z^2)/3.24)*cos(5.236*sqrt(x^2+z^2))');
    const axis = { from: -8, count: 161 };
    expect(finiteSurface(ripple, axis, -0.6, axis, 0.1)).toBe(true);
    expect(enumerate(ripple, axis, -0.6, axis, 0.1)).toBe(true);
  });

  it('accepts only finite heights and reconstructed indices', () => {
    const axis = { from: -1, count: 3 };
    const cases = [
      { source: 'sqrt(x)', yFrom: 0, step: 1 },
      { source: 'x/(z-1)', yFrom: 0, step: 1 },
      { source: 'x/-0', yFrom: 0, step: 1 },
      { source: 'x/(5e-324/2)', yFrom: 0, step: 1 },
      { source: 'exp(x+1000)', yFrom: 0, step: 1 },
      { source: '(x+1e200)^2', yFrom: 0, step: 1 },
      { source: '1e308*2*x', yFrom: 0, step: 1 },
      { source: '1e308+x', yFrom: -1e308, step: 1 },
      { source: '1e308+x', yFrom: 0, step: 0.1 },
    ];
    for (const { source, yFrom, step } of cases) {
      const expr = expression(source);
      expect(finiteSurface(expr, axis, yFrom, axis, step), source).toBe(false);
      expect(enumerate(expr, axis, yFrom, axis, step), source).toBe(false);
    }
  });

  it('falls back for unsupported forms and bounds that include off-grid singularities', () => {
    const axis = { from: -1, count: 2 };
    for (const source of ['x/(z+0.5)', 'floor(x)', 'pow(z, 3)']) {
      const expr = expression(source);
      expect(finiteSurface(expr, axis, 0, axis, 1), source).toBe(false);
      expect(enumerate(expr, axis, 0, axis, 1), source).toBe(true);
    }
  });

  it('recognizes repeated factors and pow without assuming unrelated products are nonnegative', () => {
    const axis = { from: -2, count: 5 };
    const prove = (expr: string) => finiteSurface(expression(expr), axis, 0, axis, 1);
    expect(prove('sqrt(x*x+pow(z,2))+abs(x-z)')).toBe(true);
    expect(prove('sqrt(x*z)')).toBe(false);
    expect(prove('pow(x)')).toBe(false);
    expect(prove('abs(x,z)')).toBe(false);
  });

  it('agrees with enumeration whenever it proves a range across shifted grids', () => {
    const sources = [
      'sin(x-z)+cos(x+z)',
      '-sqrt(x^2+z^2)+ exp(x*z/5)',
      'x/(z-1)',
      '(x+z)*(x-z)',
      'sqrt(z-x)',
      'exp(x^2+z^2)',
      '(x+1e154)^2/(z*z+1)',
    ];
    let proofs = 0;
    for (const source of sources) {
      const expr = expression(source);
      for (const fromX of [-12, -1, 0, 4]) {
        const x = { from: fromX, count: 5 };
        for (const fromZ of [-4, -0.125, 0, 8]) {
          const z = { from: fromZ, count: 3 };
          for (const step of [Number.MIN_VALUE, 0.125, 1, 6]) {
            if (!finiteSurface(expr, x, -0.6, z, step)) continue;
            proofs++;
            expect(enumerate(expr, x, -0.6, z, step), source).toBe(true);
          }
        }
      }
    }
    expect(proofs).toBeGreaterThan(200);
  });

  it('rejects unusable grid bounds and proves a signed-zero height', () => {
    const origin = { from: -0, count: 1 };
    const expr = expression('-x');
    expect(finiteSurface(expr, origin, -0, origin, 1)).toBe(true);
    expect(finiteSurface(expr, { from: 1e308, count: 2 }, 0, origin, 1e308)).toBe(false);
    expect(finiteSurface(expr, { from: 0, count: 1.5 }, 0, origin, 1)).toBe(false);
    expect(finiteSurface(expr, origin, 0, origin, -0)).toBe(false);
  });
});
