/**
 * Unit tests for the diagnostic catalog (src/core/diagnostics.ts +
 * emission sites in commands.ts / expr.ts / codegen.ts): exact messages,
 * severities, dedup rules and the append-only code inventory (spec §8, §12).
 */
import { describe, expect, it } from 'vitest';
import {
  DIAG,
  transpileDetailed,
  type Diagnostic,
} from '../src/core/index.js';

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function diagsOf(src: string): Diagnostic[] {
  return transpileDetailed(src).diagnostics;
}

function find(src: string, code: string): Diagnostic | undefined {
  return diagsOf(src).find((d) => d.code === code);
}

/** Parameter-family line template (mirrors fixture line 17 shape). */
function paramLine(family: string, paramExpr: string, tail = ''): string {
  return `/particlex ${family} flame 0 0 0 1 1 1 1 0 6.283185307179586 "${paramExpr}" 0.5${tail}`;
}

/** Tick-parameter line template with an optional speed expression. */
function tickLine(speedExpr?: string): string {
  const base = paramLine('tickparameter', 'x=cos(t);z=sin(t)', ' 5');
  return speedExpr === undefined ? base : `${base} "${speedExpr}"`;
}

const ALL_CODES: string[] = Object.values(DIAG);

// ---------------------------------------------------------------------------
// W-UNKNOWN-ID: three emission sites, three distinct messages
// ---------------------------------------------------------------------------

describe('W-UNKNOWN-ID', () => {
  it('unknown identifier read in a static expression falls back to 0 and warns', () => {
    const src = paramLine('parameter', 'x=q7');
    const r = transpileDetailed(src);
    const d = find(src, DIAG.UNKNOWN_ID);
    expect(d).toBeDefined();
    expect(d!.severity).toBe('warning');
    expect(d!.message).toBe("unknown identifier 'q7' has no binding in target scope; emitted as 0");
    expect(r.output).toContain('let cb_x_1 = 0;'); // v1.3: bare unknown reads compile to 0
  });

  it('names the unsupported call and emits a valid zero fallback', () => {
    const src = paramLine('parameter', 'x=weird(1)');
    const r = transpileDetailed(src);
    const d = find(src, DIAG.UNKNOWN_ID);
    expect(d!.message).toBe("unknown function 'weird()' has no target equivalent; emitted as 0");
    expect(r.output.split('\n').some((line) => !line.startsWith('#') && line.includes('weird('))).toBe(false);
  });

  it('write to a user-local name in a static expression lowers to a cb_var let, no warning', () => {
    const src = paramLine('parameter', 'qq=1');
    const r = transpileDetailed(src);
    expect(find(src, DIAG.UNKNOWN_ID)).toBeUndefined(); // §6.3: writes never warn
    expect(r.output).toContain('let cb_var_qq_1 = 1;');
  });

  it('write to a user-local name in a speed expression seeds and assigns cb_var', () => {
    const src = tickLine('qq=1');
    const r = transpileDetailed(src);
    expect(find(src, DIAG.UNKNOWN_ID)).toBeUndefined();
    expect(r.output).toContain('cb_var_qq_1');
  });
});

// ---------------------------------------------------------------------------
// W-TUPLE-ARITY / W-BROADCAST (flattenValues notes → diagnostics)
// ---------------------------------------------------------------------------

describe('tuple flattening diagnostics', () => {
  it('a 3-tuple assigned to 2 velocity targets warns with the pairing count', () => {
    const src = tickLine('vx,vy=(1,2,3)');
    const d = find(src, DIAG.TUPLE_ARITY);
    expect(d!.severity).toBe('warning');
    expect(d!.message).toContain('tuple arity mismatch (3 values vs 2 targets)');
    expect(d!.message).toContain('paired 2');
  });

  it('a scalar broadcast to 3 velocity targets is an info note', () => {
    const src = tickLine('vx,vy,vz=1');
    const d = find(src, DIAG.BROADCAST);
    expect(d!.severity).toBe('info');
    expect(d!.message).toBe('scalar broadcast to 3 targets');
  });
});

// ---------------------------------------------------------------------------
// color handling diagnostics
// ---------------------------------------------------------------------------

describe('color diagnostics', () => {
  it('color writes in a non-rgba family are ignored with W-RGBA-IGNORED', () => {
    const src = paramLine('parameter', 'x=cos(t);cr=0.5');
    const d = find(src, DIAG.RGBA_IGNORED);
    expect(d!.severity).toBe('info');
    expect(d!.message).toBe(
      'color writes in parameter expression ignored for non-rgba family (header color used)',
    );
  });

  it('rgbaparameter families drive color via the expression: no W-RGBA-IGNORED', () => {
    const src = paramLine('rgbaparameter', 'x=cos(t);cr=0.5');
    expect(find(src, DIAG.RGBA_IGNORED)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// record-only / read-only t / destroy in both contexts
// ---------------------------------------------------------------------------

describe('field-context diagnostics', () => {
  it('record-only write in a static context is info; polar families are exempt', () => {
    const src = paramLine('parameter', 'x=cos(t);dis=2');
    const d = find(src, DIAG.REC_FIELD);
    expect(d!.severity).toBe('info');
    expect(d!.message).toBe("record-only write to 'dis' ignored (static context)");

    // polar family: dis/s1 are position fields → silent
    const polarSrc = paramLine('polarparameter', 'dis=2;s1=0');
    expect(find(polarSrc, DIAG.REC_FIELD)).toBeUndefined();
    expect(find(polarSrc, DIAG.NOPOS)).toBeUndefined();
  });

  it("writing 't' in a static context is read-only with the cb_t message", () => {
    const src = paramLine('parameter', 't=2');
    const d = find(src, DIAG.RO_T);
    expect(d!.severity).toBe('warning');
    expect(d!.message).toBe("write to read-only 't' ignored (cb_t is the parameter sample time)");
  });

  it("writing 't' in a speed context gets the cb_mt-reset message", () => {
    const src = tickLine('t=2');
    const d = find(src, DIAG.RO_T);
    expect(d!.message).toBe("write to read-only 't' ignored; cb_mt resets each command run");
  });

  it('destroy writes are approximated as scale=0 with W-DESTROY', () => {
    const src = tickLine('destroy=1');
    const r = transpileDetailed(src);
    const d = find(src, DIAG.DESTROY);
    expect(d!.severity).toBe('warning');
    expect(d!.message).toBe(
      'destroy write approximated as scale=0 in frame phase (particles are not removed)',
    );
    expect(r.output).toContain('scale = (((1) != 0) ? 0 : 1);');
  });

  it('a parameter expression that writes no position field is W-NOPOS (info)', () => {
    const src = paramLine('parameter', 'life=5');
    const d = find(src, DIAG.NOPOS);
    expect(d).toBeDefined();
    expect(d!.severity).toBe('info');
    expect(d!.message).toBe(
      'no position field written by parameter expression; particles stay at emitter origin',
    );
    // 'life' is also record-only in a static context
    expect(find(src, DIAG.REC_FIELD)!.message).toBe(
      "record-only write to 'life' ignored (static context)",
    );
  });
});

// ---------------------------------------------------------------------------
// W-RANDOM: exactly one info diagnostic per file, deterministic salts
// ---------------------------------------------------------------------------

describe('W-RANDOM seeding', () => {
  const lineA = tickLine('vy=random()');
  const lineB = tickLine('vy=random()');

  it('fires once per file even with multiple random() uses', () => {
    const r = transpileDetailed(`${lineA}\n${lineB}`, { seed: 999 });
    const randoms = r.diagnostics.filter((d) => d.code === DIAG.RANDOM);
    expect(randoms).toHaveLength(1);
    expect(randoms[0]!.severity).toBe('info');
    expect(randoms[0]!.message).toBe('random() usage seeded deterministically (once per file)');
    expect(randoms[0]!.line).toBe(1); // first use wins the line number
  });

  it('salts are seed+occurrence: 999 → 1000 then 1001', () => {
    const r = transpileDetailed(`${lineA}\n${lineB}`, { seed: 999 });
    expect(r.output).toContain('rand((sample.index) * 7919 + 1000)');
    expect(r.output).toContain('rand((sample.index) * 7919 + 1001)');
  });

  it('default seed 20240613 → 20240614 then 20240615', () => {
    const r = transpileDetailed(`${lineA}\n${lineB}`);
    expect(r.output).toContain('rand((sample.index) * 7919 + 20240614)');
    expect(r.output).toContain('rand((sample.index) * 7919 + 20240615)');
  });
});

// ---------------------------------------------------------------------------
// parser-side diagnostics: passthrough, continuation, tail, group
// ---------------------------------------------------------------------------

describe('parser diagnostics', () => {
  it('passthrough lines get exactly one info diagnostic', () => {
    const r = transpileDetailed('/pdraw camera look 12 10 16 0 7 0 40 0');
    expect(r.diagnostics).toHaveLength(1);
    expect(r.diagnostics[0]!.code).toBe(DIAG.PASSTHROUGH);
    expect(r.diagnostics[0]!.severity).toBe('info');
    expect(r.diagnostics[0]!.message).toBe('pdraw/execute line passed through verbatim');
  });

  it('lines ending with a backslash continuation warn but still parse', () => {
    const r = diagsOf('/particleex normal flame 0 0 0 1 1 1 1 0 0 0 0.1 0.1 0.1 5 10 \\');
    const cont = r.find((d) => d.code === DIAG.CONT);
    expect(cont).toBeDefined();
    expect(cont!.severity).toBe('warning');
    expect(cont!.message).toBe(
      'line ends with "\\" continuation; handled as a whole line (continuations are not supported)',
    );
  });

  it('trailing tokens after all slots are consumed produce W-ARGTAIL', () => {
    const src =
      '/particleex normal flame 0 0 0 1 1 1 1 0 0 0 0.1 0.1 0.1 5 10 "null" 0.5 "ring1" EXTRA';
    const r = diagsOf(src);
    const tail = r.find((d) => d.code === DIAG.ARGTAIL);
    expect(tail).toBeDefined();
    expect(tail!.message).toBe('ignored trailing arguments: EXTRA');
    // the group before it still warns (DEV-D8)
    expect(r.find((d) => d.code === DIAG.GROUP)!.message).toBe(
      "group argument 'ring1' has no /pdraw equivalent; ignored (DEV-D8)",
    );
  });

  it('the "null" group sentinel is dropped silently', () => {
    const src = '/particleex normal flame 0 0 0 1 1 1 1 0 0 0 0.1 0.1 0.1 5 10 "null"';
    expect(find(src, DIAG.GROUP)).toBeUndefined();
  });
});

// ---------------------------------------------------------------------------
// grid diagnostics: culling is native in v1.3 (W-GATED retired — dead
// cells are never generated); W-AGE0 fires once per conditional unit
// ---------------------------------------------------------------------------

describe('grid diagnostics', () => {
  it('conditional culling is native: no gating warning, no gate state vars', () => {
    const src = '/particlex conditional blaze 0 0 0 1 1 1 1 1 1 1 10 10 10 "dis<8" 1';
    expect(find(src, DIAG.GATED)).toBeUndefined(); // retired: engine-side culling
    const out = transpileDetailed(src).output;
    expect(out).toContain('filter "');
    expect(out).toContain('sample grid from -10 -10 -10');
    expect(out).not.toContain('cb_keep');
    expect(out).not.toContain('scale = ');
  });

  it('W-AGE0 fires once per conditional unit; the flat life clause is omitted', () => {
    const src = '/particlex conditional blaze 0 0 0 1 1 1 1 1 1 1 10 10 10 "dis<8" 1 0';
    const r = transpileDetailed(src);
    const age0 = r.diagnostics.filter((d) => d.code === DIAG.AGE0);
    expect(age0).toHaveLength(1);
    expect(age0[0]!.message).toBe('age=0 → vanilla default age; life clause omitted');
    expect(r.output.split('\n').filter((l) => l.startsWith('pdraw'))[0]).not.toContain(' life ');
  });
});

// ---------------------------------------------------------------------------
// catalog invariants (spec §12: append-only, no dead codes in output)
// ---------------------------------------------------------------------------

describe('diagnostic catalog invariants', () => {
  it('reserved/dead codes are never emitted and all codes are known', () => {
    const src = [
      '/particleex normal flame 0 0 0 1 1 1 1 0 0 0 0.1 0.1 0.1 5 10',
      '/particlex parameter flame 0 0 0 1 1 1 1 0 6.28 "x=cos(t)" 0.5',
      '/particleex text "Hello" 0 0 0',
      '/particlefoo normal flame 0 0 0',
      '/pdraw camera look 1 2 3 0 0 0 10 0',
    ].join('\n');
    const r = transpileDetailed(src);
    for (const d of r.diagnostics) {
      expect(ALL_CODES).toContain(d.code);
      expect(d.code).not.toBe(DIAG.POSARITY);
      expect(d.code).not.toBe(DIAG.GROUPMUT);
      expect(d.code).not.toBe(DIAG.RETIRE);
    }
  });

  it('optimized mode reserves itself as the first, info-severity diagnostic', () => {
    const r = transpileDetailed(
      '/particleex normal flame 0 0 0 1 1 1 1 0 0 0 0.1 0.1 0.1 5 10',
      { mode: 'optimized' },
    );
    const first = r.diagnostics[0]!;
    expect(first.line).toBe(0);
    expect(first.code).toBe(DIAG.OPTIMIZED_MODE);
    expect(first.severity).toBe('info');
  });
});
