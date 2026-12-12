import { describe, expect, it } from 'vitest';
import { transpileDetailed } from '../src/core/index.js';

const source = (height: string, eps: number, velocity = 'vy=0.1') =>
  `/particleex conditional flame 0 0 0 1 1 1 1 0 0 0 2 4 2 'abs(y-(${height}))<${eps}' 1 20 '${velocity}'`;
const compile = (input: string) => transpileDetailed(input, { mode: 'optimized' }).output.replace(/ \\\n +/g, ' ');

describe('verified flat surface slices', () => {
  it('uses the nearest original grid layer and keeps the original birth predicate', () => {
    const out = compile(source('2*x*x+z', 0.4));
    expect(out).toContain('sample grid from -2 0 -2 to 2 0 2 step 1');
    expect(out).toContain('let { cb_expr_1 = 2 * pos.x * pos.x + pos.z }');
    expect(out).toContain('spawn { pos.y = -4 + clamp(floor((cb_expr_1 - -4) / 1 + 0.5), 0, 8) * 1 }');
    expect(out).toContain('filter "abs(pos.y - cb_expr_1) < 0.4"');
  });

  it('reduces grids with holes but preserves grids that can hit two layers', () => {
    expect(compile(source('x+0.5', 0.3))).toContain('sample grid from -2 0 -2 to 2 0 2');
    expect(compile(source('x+0.5', 0.55))).toContain('sample grid from -2 -4 -2 to 2 4 2');
  });

  it('retains seed identity and allows motion that reads the recreated birth point', () => {
    expect(compile(source('2*x*x+z', 0.4, 'vy=random()'))).toContain('sample grid from -2 -4 -2 to 2 4 2');
    expect(compile(source('2*x*x+z', 0.4, 'vx=vx+0.1'))).toContain('sample grid from -2 0 -2 to 2 0 2');
  });

  it('reports the candidate count after reducing a surface', () => {
    const small = source('sin(x)+z', 0.1).replace('2 4 2', '20 4 20');
    const large = small.replace('20 4 20', '50 4 50');
    expect(compile(small)).not.toContain('W-GRIDBIG');
    expect(compile(large)).toContain('grid has 10201 candidates before filtering');
  });
});
