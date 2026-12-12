import { readFileSync } from 'node:fs';
import { bench, describe } from 'vitest';
import { transpileDetailed } from '../src/core/index.js';

// Build the workloads outside the timed region. Every iteration starts with
// a new file scope, so no compiled plan can carry over from an earlier run.
const fixture = readFileSync(new URL('../fixtures/sample.mcfunction', import.meta.url), 'utf8');
const batch = (make: (i: number) => string) => Array.from({ length: 1000 }, (_, i) => make(i)).join('\n');
const curve = (x: number, scale: number) =>
  `/particleex parameter flame ${x} 0 0 1 1 1 1 0 0 0 0 6.28 "r=2+sin(5*t);a=t*${scale};x=r*cos(a);y=2*3*t;z=r*sin(a)" 0.05 20`;

const workloads = {
  'mixed fixture': fixture,
  '1000 placements': batch(i => curve(i, 2)),
  '1000 distinct curves': batch(i => curve(i, i + 1)),
  '1000 Gaussian bursts': batch(i => `/particleex normal flame ${i} 0 0 1 1 1 1 0 0 0 0.1 0.5 0.2 ${i + 1} 20`),
  'narrow surface': "/particleex conditional flame ~ ~ ~ 1 1 1 1 0 0 0 8 0.6 8 'abs(y-0.5*exp(0-(x^2+z^2)/3.24)*cos(5.236*sqrt(x^2+z^2)))<0.049' 0.1 200 'vy=0.1'",
};

for (const mode of ['faithful', 'optimized'] as const) {
  describe(mode, () => {
    for (const [name, source] of Object.entries(workloads)) {
      bench(name, () => { transpileDetailed(source, { mode }); });
    }
  });
}
