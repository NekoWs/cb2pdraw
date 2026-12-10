import { describe, expect, it } from 'vitest';
import { transpileDetailed } from '../src/core/index.js';

const source = (height: string, eps: number, velocity = 'vy=0.1') =>
  `/particleex conditional flame 0 0 0 1 1 1 1 0 0 0 2 4 2 'abs(y-(${height}))<${eps}' 1 20 '${velocity}'`;
const compile = (input: string) => transpileDetailed(input, { mode: 'optimized' }).output.replace(/ \\\n +/g, ' ');

describe('verified flat surface slices', () => {
  it('keeps all height coefficients and clips columns outside the original range', () => {
    const out = compile(source('2*x*x+z', 0.4));
    expect(out).toContain('sample grid from -2 0 -2 to 2 0 2 step 1');
    expect(out).toContain('let { y0 = (((2 * pos.x) * pos.x) + pos.z) }');
    expect(out).toContain('(y0 >= -4) && (y0 <= 4)');
    expect(out).toContain('spawn { pos.y = y0 }');
  });

  it('keeps the original grid when a column has a hole or two hits', () => {
    for (const eps of [0.3, 0.55]) {
      expect(compile(source('x+0.5', eps))).not.toContain('spawn { pos.y = y0 }');
    }
  });

  it('retains seed identity and emitter update scope', () => {
    for (const velocity of ['vy=random()', 'vx=vx+0.1']) {
      expect(compile(source('2*x*x+z', 0.4, velocity))).not.toContain('spawn { pos.y = y0 }');
    }
  });
});
