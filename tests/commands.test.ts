/**
 * Unit tests for line classification and per-family command parsing
 * (src/core/commands.ts, spec §1–§5): tokenizer, IR fields, family
 * normalization, sentinel/group handling and the documented parser traps.
 */
import { describe, expect, it } from 'vitest';
import {
  lexArgs,
  parseInputLine,
  DIAG,
  type Diagnostic,
  type ParsedUnit,
} from '../src/core/index.js';

// ---------------------------------------------------------------------------
// helpers
// ---------------------------------------------------------------------------

function parse(raw: string): { unit: ParsedUnit | null; diags: Diagnostic[] } {
  const diags: Diagnostic[] = [];
  const unit = parseInputLine(raw, 1, diags);
  return { unit, diags };
}

function codes(diags: Diagnostic[]): string[] {
  return diags.map((d) => d.code);
}

/** A syntactically complete normal-family line: 16 tokens after the family. */
const NORMAL16 = 'particleex normal flame 0 0 0 1 1 1 1 0.5 0 0 0.1 0.1 0.1 5 10';

it('reports malformed legacy arguments before generating target commands', () => {
  for (const source of [
    NORMAL16.replace('5 10', '1.5 10'),
    NORMAL16.replace('flame 0 0 0', 'flame ~+ ~ ~'),
    NORMAL16.replace('flame 0 0 0', 'flame ~+2 ~ ~'),
    NORMAL16.replace('flame 0 0 0', 'flame ^ ~ ^'),
    `${NORMAL16} 'vx=1`,
  ]) {
    const { unit, diags } = parse(source);
    expect(unit?.kind).toBe('unsupported');
    expect(codes(diags)).toContain(DIAG.ARGPARSE);
  }
});

// ---------------------------------------------------------------------------
// lexArgs
// ---------------------------------------------------------------------------

describe('lexArgs', () => {
  it('splits unquoted tokens on whitespace', () => {
    expect(lexArgs('a b\tc\nd')).toEqual([
      { text: 'a', quoted: false },
      { text: 'b', quoted: false },
      { text: 'c', quoted: false },
      { text: 'd', quoted: false },
    ]);
  });

  it('keeps quoted groups as single tokens with the quoted flag', () => {
    expect(lexArgs('x "hello world" 5')).toEqual([
      { text: 'x', quoted: false },
      { text: 'hello world', quoted: true },
      { text: '5', quoted: false },
    ]);
  });

  it('switches between plain slices and escaped quoted arguments without losing boundaries', () => {
    expect(lexArgs(String.raw`"x=t""a\"b\\c" 'd\e' "" end`).map(t => t.text))
      .toEqual(['x=t', 'a"b\\c', 'd\\e', '', 'end']);
    expect(() => lexArgs(String.raw`"not closed\"`)).toThrow('unterminated');
  });

  it('expands \\n and \\t escapes inside quotes, drops other escape backslashes', () => {
    expect(lexArgs('"a\\nb"')[0]!.text).toBe('a\nb');
    expect(lexArgs('"a\\tb"')[0]!.text).toBe('a\tb');
    expect(lexArgs('"a\\qb"')[0]!.text).toBe('aqb');
  });

  it('treats single-quoted strings as literal quoted tokens (MOD expression convention)', () => {
    expect(lexArgs("'s1=t;s2=0;dis=2' 0.3")).toEqual([
      { text: 's1=t;s2=0;dis=2', quoted: true },
      { text: '0.3', quoted: false },
    ]);
    // spaces inside single quotes are protected, like double quotes
    expect(lexArgs("'a b' c")).toEqual([
      { text: 'a b', quoted: true },
      { text: 'c', quoted: false },
    ]);
    // no escape processing inside single quotes: a backslash stays literal
    expect(lexArgs("'a\\b'")[0]!.text).toBe('a\\b');
  });

  it('returns an empty list for blank input', () => {
    expect(lexArgs('   ')).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// line classification
// ---------------------------------------------------------------------------

describe('parseInputLine classification', () => {
  it('returns null for blank and whitespace-only lines', () => {
    expect(parse('').unit).toBeNull();
    expect(parse('   \t ').unit).toBeNull();
  });

  it('turns #-prefixed lines into comment units verbatim', () => {
    const { unit, diags } = parse('   #   spaced comment   ');
    expect(unit?.kind).toBe('comment');
    if (unit?.kind === 'comment') expect(unit.text).toBe('#   spaced comment');
    expect(diags).toEqual([]);
  });

  it('passes /pdraw and /execute lines through verbatim with I-PASSTHROUGH', () => {
    const a = parse('/pdraw camera look 12 10 16 0 7 0 40 0');
    expect(a.unit?.kind).toBe('passthrough');
    if (a.unit?.kind === 'passthrough') expect(a.unit.text).toBe('/pdraw camera look 12 10 16 0 7 0 40 0');
    expect(codes(a.diags)).toEqual([DIAG.PASSTHROUGH]);

    const b = parse('/execute as @a run say hi');
    expect(b.unit?.kind).toBe('passthrough');
  });

  it('warns W-CONT on lines ending with a backslash but keeps parsing them', () => {
    const { unit, diags } = parse(`${NORMAL16} \\`);
    expect(codes(diags)).toContain(DIAG.CONT);
    expect(unit?.kind).toBe('normal');
  });
});

// ---------------------------------------------------------------------------
// unknown / unsupported roots and subcommands
// ---------------------------------------------------------------------------

describe('unknown roots and subcommands', () => {
  it('reports unknown root commands with a hint about the supported roots', () => {
    const { unit, diags } = parse('/particlefoo normal flame 0 0 0');
    expect(codes(diags)).toEqual([DIAG.UNSUPPORTED_FAMILY]);
    expect(diags[0]!.message).toContain('unknown root command');
    expect(unit?.kind).toBe('unsupported');
    if (unit?.kind === 'unsupported') {
      expect(unit.hint).toContain('/particleex');
      expect(unit.hint).toContain('/particlex');
    }
  });

  it('reports known-unsupported families (text) with the §8 hint', () => {
    const { unit, diags } = parse('/particleex text "Hello" 0 0 0');
    expect(codes(diags)).toEqual([DIAG.UNSUPPORTED_FAMILY]);
    expect(diags[0]!.message).toContain("family 'text'");
    expect(unit?.kind).toBe('unsupported');
    if (unit?.kind === 'unsupported') {
      expect(unit.hint).toContain('§8');
    }
  });

  it('reports unknown subcommands with W-UNKNOWN-ID', () => {
    const { unit, diags } = parse('/particleex zzz flame 0 0 0');
    expect(codes(diags)).toEqual([DIAG.UNKNOWN_ID]);
    expect(diags[0]!.message).toBe("unknown subcommand 'zzz'");
    expect(unit?.kind).toBe('unsupported');
  });
});

// ---------------------------------------------------------------------------
// normal family
// ---------------------------------------------------------------------------

describe('normal family parsing', () => {
  it('fills every IR field on the canonical 16-token line', () => {
    const { unit, diags } = parse(`/${NORMAL16}`);
    expect(diags).toEqual([]);
    expect(unit?.kind).toBe('normal');
    if (unit?.kind !== 'normal') throw new Error('expected normal unit');
    expect(unit.particle).toBe('flame');
    expect(unit.posTokens).toEqual(['0', '0', '0']);
    expect(unit.family).toBe('normal');
    expect(unit.color).toEqual([1, 1, 1, 1]);
    expect(unit.speed).toEqual([0.5, 0, 0]);
    expect(unit.range).toEqual([0.1, 0.1, 0.1]);
    expect(unit.count).toBe(5);
    expect(unit.age).toBe(10);
    expect(unit.expression).toBeUndefined();
    expect(unit.speedStep).toBe(1);
    expect(unit.group).toBeUndefined();
    expect(unit.text).toBe(NORMAL16);
  });

  it('accepts ~ local coordinates in the position slot', () => {
    const { unit, diags } = parse('/particleex normal flame ~ ~ ~ 1 1 1 1 0 0 0 0.1 0.1 0.1 5 10');
    expect(diags).toEqual([]);
    if (unit?.kind === 'normal') {
      expect(unit.posTokens).toEqual(['~', '~', '~']);
    } else {
      throw new Error('relative coordinates must parse in the normal family');
    }
  });

  it('counts and age are optional and default (count=1, age=undefined)', () => {
    const { unit } = parse('/particleex normal flame 0 0 0 1 1 1 1 0 0 0 0.1 0.1 0.1');
    if (unit?.kind === 'normal') {
      expect(unit.count).toBe(1);
      expect(unit.age).toBeUndefined();
    } else {
      throw new Error('expected normal unit');
    }
  });

  it('a quoted token after range3 skips count/age and lands in the expression slot', () => {
    // documented trap: count/age reads are unquoted-only, so the quoted
    // token becomes the speedExpression and 20 becomes speedStep.
    const { unit, diags } = parse('/particleex normal flame 0 0 0 1 1 1 1 0 0 0 0.1 0.1 0.1 "5" 20');
    expect(diags).toEqual([]);
    if (unit?.kind === 'normal') {
      expect(unit.count).toBe(1);
      expect(unit.age).toBeUndefined();
      expect(unit.expression).toBe('5');
      expect(unit.speedStep).toBe(20);
    } else {
      throw new Error('expected normal unit');
    }
  });

  it('the "null" sentinel strips the expression to undefined', () => {
    const { unit } = parse('/particleex normal flame 0 0 0 1 1 1 1 0 0 0 0.1 0.1 0.1 5 10 "null"');
    if (unit?.kind === 'normal') {
      expect(unit.expression).toBeUndefined();
    } else {
      throw new Error('expected normal unit');
    }
  });

  it('degrades to W-ARGPARSE when a numeric slot gets a non-number', () => {
    const { unit, diags } = parse('/particleex normal flame 0 0 0 1 1 1 1 0 0 0 0.1 0.1 0.1 abc 5');
    expect(codes(diags)).toContain(DIAG.ARGPARSE);
    const argparse = diags.find((d) => d.code === DIAG.ARGPARSE);
    expect(argparse?.message).toContain('<count>');
    expect(argparse?.message).toContain('abc');
    expect(unit?.kind).toBe('unsupported');
  });

  it('reports leftover tokens as W-ARGTAIL', () => {
    // complete the expression + speedStep slots, then leave two extras:
    // 'extra1' lands on the group slot, 'extra2' is the tail.
    const { unit, diags } = parse(`/${NORMAL16} "null" 0.5 extra1 extra2`);
    expect(codes(diags)).toContain(DIAG.ARGTAIL);
    const tail = diags.find((d) => d.code === DIAG.ARGTAIL);
    expect(tail?.message).toBe('ignored trailing arguments: extra2');
    expect(unit?.kind).toBe('normal'); // trailing args are ignored, not fatal
  });

  it('preserves a real group and drops the "null" sentinel silently', () => {
    const withGroup = parse('/particleex normal flame 0 0 0 1 1 1 1 0 0 0 0.1 0.1 0.1 5 10 "vy=1" 0.5 "ring1"');
    expect(withGroup.diags).toEqual([]);
    expect(withGroup.unit).toMatchObject({ kind: 'normal', group: 'ring1' });

    const sentinel = parse('/particleex normal flame 0 0 0 1 1 1 1 0 0 0 0.1 0.1 0.1 5 10 "vy=1" 0.5 "null"');
    expect(codes(sentinel.diags)).not.toContain(DIAG.GROUP);
    if (sentinel.unit?.kind === 'normal') {
      expect(sentinel.unit.group).toBeUndefined();
    }
  });
});

// ---------------------------------------------------------------------------
// conditional family
// ---------------------------------------------------------------------------

describe('conditional family parsing', () => {
  it('defaults the grid step to 0.1 and reads the predicate', () => {
    const { unit, diags } = parse('/particleex conditional flame 0 0 0 1 1 1 1 0 0 0 1 1 1 "x*x+y*y<1"');
    expect(diags).toEqual([]);
    if (unit?.kind === 'conditional') {
      expect(unit.step).toBe(0.1);
      expect(unit.predicate).toBe('x*x+y*y<1');
      expect(unit.range).toEqual([1, 1, 1]);
    } else {
      throw new Error('expected conditional unit');
    }
  });

  it('reads an explicit grid step', () => {
    const { unit } = parse('/particleex conditional flame 0 0 0 1 1 1 1 0 0 0 1 1 1 "x<1" 0.25');
    if (unit?.kind === 'conditional') {
      expect(unit.step).toBe(0.25);
    } else {
      throw new Error('expected conditional unit');
    }
  });

  it('degrades relative (~) grid ranges to W-GRel unsupported units', () => {
    const { unit, diags } = parse('/particleex conditional flame 0 0 0 1 1 1 1 0 0 0 0.5 ~ 1 1 "x<1"');
    expect(codes(diags)).toEqual([DIAG.GREl]);
    expect(diags[0]!.severity).toBe('warning');
    expect(diags[0]!.message).toContain('relative coordinates');
    expect(unit?.kind).toBe('unsupported');
    if (unit?.kind === 'unsupported') {
      expect(unit.code).toBe(DIAG.GREl);
      // buildUnit restamps every unsupported unit's text with the original
      // body so the skip comment can quote it (commands.ts buildUnit).
      expect(unit.text).toBe('particleex conditional flame 0 0 0 1 1 1 1 0 0 0 0.5 ~ 1 1 "x<1"');
    }
  });
});

// ---------------------------------------------------------------------------
// parameter family (hyphenated /particlex variants)
// ---------------------------------------------------------------------------

describe('parameter family parsing', () => {
  it('normalizes hyphenated subcommands into one family and flags tick/cpt', () => {
    const { unit, diags } = parse(
      '/particlex rgbatick-polar-parameter flame 0 0 0 1 1 1 1 0 0 0 0 6.28 "x=cos(t)" 0.5 5 10 "vy=1"',
    );
    expect(diags).toEqual([]);
    if (unit?.kind === 'parameter') {
      expect(unit.family).toBe('rgbatickpolarparameter');
      expect(unit.begin).toBe(0);
      expect(unit.end).toBe(6.28);
      expect(unit.step).toBe(0.5);
      expect(unit.paramExpr).toBe('x=cos(t)');
      expect(unit.tick).toBe(true);
      expect(unit.cpt).toBe(5);
      expect(unit.expression).toBe('vy=1'); // speedExpression slot
      expect(unit.age).toBe(10);
    } else {
      throw new Error('expected parameter unit');
    }
  });

  it('maps the subcommand text onto family flags (tick, polar, rgba)', () => {
    const plain = parse('/particlex parameter flame 0 0 0 1 1 1 1 0 0 0 0 6.28 "x=0" 0.5');
    if (plain.unit?.kind === 'parameter') {
      expect(plain.unit.family).toBe('parameter');
      expect(plain.unit.tick).toBe(false);
      expect(plain.unit.cpt).toBe(10); // default
    } else {
      throw new Error('expected parameter unit');
    }

    const rgba = parse('/particlex rgba-parameter flame 0 0 0 1 1 1 1 0 0 0 0 6.28 "x=0" 0.5');
    if (rgba.unit?.kind === 'parameter') {
      expect(rgba.unit.family).toBe('rgbaparameter');
    } else {
      throw new Error('expected parameter unit');
    }
  });

  it('treats the "null" sentinel paramExpr as undefined', () => {
    const { unit } = parse('/particlex parameter flame 0 0 0 1 1 1 1 0 0 0 0 6.28 "null" 0.5');
    if (unit?.kind === 'parameter') {
      expect(unit.paramExpr).toBeUndefined();
    } else {
      throw new Error('expected parameter unit');
    }
  });

  it('accepts single-quoted expression/speedExpression arguments end-to-end', () => {
    // Real-world MOD line: single-quoted multi-statement param expr and a
    // single-quoted tuple-assignment speed expression (spec §1.3, v1.3.3).
    const { unit, diags } = parse(
      "/particleex polarparameter minecraft:end_rod ~ ~2 ~ 1 0.95 0.89 1 0 0 0 0 6.2832 " +
        "'s1=t;s2=0;dis=2' 0.3 200 'i=0.1*sin(t/5);(vx,vy,vz)=(x*i,y*i,z*i)' 1 null",
    );
    expect(diags).toEqual([]);
    if (unit?.kind === 'parameter') {
      expect(unit.family).toBe('polarparameter');
      expect(unit.color).toEqual([1, 0.95, 0.89, 1]);
      expect(unit.speed).toEqual([0, 0, 0]);
      expect(unit.begin).toBe(0);
      expect(unit.end).toBe(6.2832);
      expect(unit.paramExpr).toBe('s1=t;s2=0;dis=2');
      expect(unit.step).toBe(0.3);
      expect(unit.age).toBe(200);
      expect(unit.expression).toBe('i=0.1*sin(t/5);(vx,vy,vz)=(x*i,y*i,z*i)');
      expect(unit.speedStep).toBe(1);
      expect(unit.group).toBeUndefined(); // trailing "null" sentinel
    } else {
      throw new Error('expected parameter unit');
    }
  });

  it('preserves a color-only compatibility header', () => {
    const { unit, diags } = parse('/particlex parameter flame 0 0 0 1 2 3 4 0 6.28 "x=0" 0.5');
    expect(diags).toEqual([]);
    if (unit?.kind === 'parameter') {
      expect(unit.color).toEqual([1, 2, 3, 4]);
      expect(unit.speed).toBeUndefined();
      expect(unit.begin).toBe(0);
      expect(unit.end).toBe(6.28);
      expect(unit.paramExpr).toBe('x=0');
    } else {
      throw new Error('expected parameter unit');
    }
  });

  it.each(['rgba-parameter', 'parameter'])('parses a speed-only %s header', (family) => {
    const { unit, diags } = parse(`/particlex ${family} flame 0 0 0 0.5 0.1 0.1 10 20 "x=1" 0.5`);
    expect(diags).toEqual([]);
    expect(unit).toMatchObject({
      kind: 'parameter', color: undefined, speed: [0.5, 0.1, 0.1],
      begin: 10, end: 20, paramExpr: 'x=1', step: 0.5,
    });
  });

  it('preserves native RGBA tick parameter headers and bare numeric expressions', () => {
    const { unit, diags } = parse('/particlex rgba-tick-parameter flame ~ ~ ~ 0.5 0.1 0.1 10 20 1 0.5 3 24');
    expect(diags).toEqual([]);
    expect(unit).toMatchObject({
      kind: 'parameter', color: undefined, speed: [0.5, 0.1, 0.1],
      begin: 10, end: 20, paramExpr: '1', step: 0.5, tick: true, cpt: 3, age: 24,
    });
  });

  it('parses a headerless parameter with begin, end and expression intact', () => {
    const { unit, diags } = parse('/particleex parameter flame ~ ~ ~ 10 20 x=t 0.5 24');
    expect(diags).toEqual([]);
    expect(unit).toMatchObject({
      kind: 'parameter', color: undefined, speed: undefined,
      begin: 10, end: 20, paramExpr: 'x=t', step: 0.5, age: 24,
    });
  });
});

describe('group remove parsing', () => {
  it.each([
    '/particlex group remove "first name|second"',
    "/particleex group remove 'first name|second' null",
    '/particlex group remove "first name|second" "null" ^ ^1 ^',
  ])('accepts unfiltered removals and preserves the original group in %s', (source) => {
    const { unit, diags } = parse(source);
    expect(diags).toEqual([]);
    expect(unit).toEqual({ kind: 'groupRemove', group: 'first name|second', text: source.slice(1) });
  });

  it.each([
    ['/particlex group remove ring', ' "age>10"', DIAG.GROUPMUT],
    ['/particleex group', ' change 0 ring "vy=1"', DIAG.GROUPMUT],
    ['/particlex group remove', '', DIAG.ARGPARSE],
    ['/particlex group remove ring', ' null ^ ~ ^', DIAG.ARGPARSE],
    ['/particlex group remove ring', ' null ~ ~ ~ extra', DIAG.ARGPARSE],
  ])('diagnoses unsupported or malformed operations following %s%s', (prefix, tail, code) => {
    const { unit, diags } = parse(prefix + tail);
    expect(unit?.kind).toBe('unsupported');
    expect(codes(diags)).toEqual([code]);
  });
});
