/**
 * Preset command sources for the web workbench.
 *
 * Every preset is plain legacy MOD input (`/particleex`, `/particlex`) that the
 * core transpiler accepts. Preset lines are taken from shapes that already pass
 * the ParticleViewer headless-validation gate (fixtures/sample.mcfunction and
 * probes/*.mcfunction), so every preset compiles with 0 errors.
 *
 * Pure module — no DOM, no Node APIs (importable from Vitest).
 */

export interface Preset {
  /** Stable identifier (also used as the toolbar button key). */
  id: string;
  /** Short label shown on the toolbar button. */
  label: string;
  /** One-line description shown as the button tooltip / preset hint. */
  hint: string;
  /** MOD source lines (newline-joined). */
  source: string;
}

export const PRESETS: Preset[] = [
  {
    id: 'curve',
    label: '时间曲线 · 半径调制',
    hint: 'r=2+0.8*sin(5*t) 用户局部变量 + 参数曲线（sample.*/time.* 命名空间公式）',
    source:
      '/particlex parameter flame 0 5 0 1 1 1 1 0 0 0 0 6.283185307179586 "r=2+0.8*sin(5*t);x=r*cos(t);y=r*sin(t)" 0.5 40',
  },
  {
    id: 'velocity',
    label: '速度粒子 · 条件双形态',
    hint: '形态 A 原生 culling + 形态 B flat filter 链（cb_v* 速度种子、move 块）',
    source: [
      '/particleex conditional flame 0 5 0 1 1 1 1 0 0 0 3 3 3 "x*x+y*y+z*z<9" 0.5 40',
      '/particlex conditional blaze 0 0 0 1 1 1 1 0 0 0 4 4 4 "x*x+y*y<16" 0.5 60 "vy = sin(t) * 0.2" 0.05',
    ].join('\n'),
  },
  {
    id: 'color-alpha',
    label: '颜色 / Alpha 变化',
    hint: 'cr/alpha 随时间写入（rgba-parameter / rgba-polar-parameter 家族）',
    source: [
      '/particlex rgba-parameter flame 0 5 0 1 1 1 1 0 0 0 0 6.283185307179586 "cr=sin(t);alpha=0.8" 0.5 40',
      '/particlex rgba-polar-parameter flame 0 5 0 1 1 1 1 0 0 0 0 6.283185307179586 "dis=2;cr=0.5;alpha=0.9" 0.5 40',
    ].join('\n'),
  },
  {
    id: 'mixed',
    label: '多行混合',
    hint: 'normal + parameter + conditional + 注释直通（Mode B 会剥离注释）',
    source: [
      '/particleex normal flame 0 5 0 1 1 1 1 0.1 0.1 0.1 0.2 0.2 0.2 30 40',
      '/particlex parameter flame 0 5 0 1 1 1 1 0 0 0 0 6.283185307179586 "x=2*cos(t);z=2*sin(t)" 0.5 40',
      '/particleex conditional flame 0 5 0 1 1 1 1 0 0 0 3 3 3 "x*x+y*y+z*z<9" 0.5 40',
      '# 注释行原样直通（Mode B 单行化时剥离）',
    ].join('\n'),
  },
  {
    id: 'tick-gravity',
    label: 'Tick 参数 · 重力抛体',
    hint: 'speedExpression "vy=-9.8*t+1" 动态速度链（cb_mt 推进,块版 tick 状态差分积分、frame 绝对位置回写)',
    source:
      '/particleex tickparameter flame 0 5 0 1 1 1 1 0 0 0 0 6.283185307179586 "x=cos(t);z=sin(t)" 0.5 5 40 "vy=-9.8*t+1"',
  },
];

/** Look up a preset by id (returns undefined for unknown ids). */
export function getPreset(id: string): Preset | undefined {
  return PRESETS.find((p) => p.id === id);
}