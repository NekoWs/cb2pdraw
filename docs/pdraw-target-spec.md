# cb2pdraw → `/pdraw` 代码生成规格（唯一真相文档）

> 状态：v1.3.7。flat 曲面仅在逐列验证原网格与边界裁剪的存活数一致后降为单层。
> 降维令 `y0` 为完整的原始高度公式，写入出生高度并保留原 Y 边界。出生高度和批次可随之改变。
> 块状 emitter 省略未读取的状态与静止轴。超长 flat 命令的多行视图在子句边界续行。
>
> v1.3.6：优化模式可移除可以证明不会命中的网格层，保留原始筛选表达式和格点坐标。读到
> 样本索引、计数、进度、随机值等身份相关数据时保留完整网格。零位移轴和未使用的参数时间绑定可省略。
> 无效坐标、非整数计数和未闭合引号以 `W-ARGPARSE` 跳过；未知函数以 `W-UNKNOWN-ID` 回退到 `0`。
> 生成的单行 `.mcfunction` 命令移除前导 `/`。
>
> v1.3.5：**词法/爆发/路由/null 修正**——① §1.3 输入词法：单字符 `&`/`|` 映射为
> 逻辑与/或 token（`translateExpr` 输出 `&&`/`||`）——MOD 表达式惯用单 `&` 连接谓词
> （如 `'(abs(y-…)<0.05)&(sqrt(x^2+z^2)<8)'`），旧词法将其当未知标识符硬错；② 形态 B 模板恒定
> `rate all max all burst instanced`——pd 文档权威的一次性爆发写法（`doc/particle-commands.md` L261），
> 旧默认 `rate 8`/tick 使 337k 格需 42k tick 才发完（超 `MAX_SIMULATION_TICKS=400`）→ 渲染空屏，
> 实证 20,069 存活粒子 + 双帧演化；③ 速度路由规则（§7.3）：speedExpression 折叠 RHS 读取粒子
> token（`dx/dy/dz/x/y/z` 等）的轴绕过 `cb_v*`，`move` 直写折叠 RHS——`update { }` 为发射器级
> 作用域禁止粒子字段（pd `doc/command-v2-design.md` §4.3）；④ **null 谓词 = 全点生成**（MOD 语义，
> wiki examples「null 表达式 = 全点生成」）：旧版把 `null` 译成未知标识符→常量 0→`where (0 != 0)`
> 剔除全部点（语义反转）；v1.3.5 跳过解析、 omit 剔除子句（形态 A 无 `where`、形态 B 无 `filter`），
> 不再发 `W-UNKNOWN-ID`；⑤ 网格端点 FP snap（`4 4 4`→`-4..4` 消除浮点尾差）。
> v1.3.4：**运动模型修正**——胶片条实测证明旧速度链全静态：`initialPosition` 在 init
> 写入之后才捕获（Kotlin `RecipeRuntime` L530），`(pos - initial.pos)` 出生瞬时恒 0；且 `dt` 为常量 1.0
> （`RecipeExpressions.kt` L355/L369，非时间增量）、frame 相位按渲染帧求值——旧模板
> `pos.<a> = pos.<a> + cb_v* * dt * 20` 帧率相关且量纲错误。**块版发射器没有 velocity 写通道**
> （校验器硬约束：tick 写入目标=state 变量 only，`emitter-block.ts` L71；frame 可写字段仅
> `pos/color/scale`，L21+L74；Kotlin `RecipeExpressions.kt` L123 `requireLocalized(frame.keys ⊆
> visualOutputs)` 同构；第一版"tick 写 `velocity.x`"方案被 ParticleViewer validate 拒绝
> `Unsupported output property`），改为双引擎原生的**state 增量累加 + frame 绝对位置写入**模型：
> tick 累加 `cb_d<a> = cb_d<a> + <速度 RHS>`，frame 写 `pos.<a> = initial.pos.<a> + cb_d<a>`
> （pd `doc/emitter-block.md` L17-21 orbit 例即此模型；出生瞬时 cb_d=0 → pos=initial，无闪现）。
> flat 形态 B 的 `move { velocity.<a> = cb_v* }` 合法且引擎原生（`emitter.ts` 输出正则 +
> `emission.ts` `applyWrites` L671-676 写 velocity；每 tick `applyWrites`→`integrate` L175-177，
> 与 Kotlin `integrate()` L559-569 同构）。§6.2 速度表 `x,y,z/dis,s1,s2` 改命令原点局部系 `pos.*`；
> `vx,vy,vz` 块版读写一律 `cb_v*` state 变量；§6.3/§7.1/§7.3/§7.4/§11-D4/D11 同步；
> v1.3.3：输入词法（§1.3）新增单引号字符串 `'...'` 为带引号 token——MOD 表达式/元组赋值
> 实参惯用单引号包裹（如 `'s1=t;s2=0;dis=2'`、`'i=0.1*sin(t/5);(vx,vy,vz)=(x*i,y*i,z*i)'`），单引号内
> 不做转义处理、`` 按字面保留；双引号行为不变；
> v1.3.2：形态 B 改为**实证核验**的 flat 语法——各 section 以空格衔接（`;` 仅允许在
> `{}` 块内作语句分隔），`look` 改裸键值 `look texture <P> color #rrggbb[#aa] glow false`（无 `rgb()`、
> 无 `alpha` 字段、`glow` 仅 `true/false`，α≠1 用 8 位 hex 编码），E 颜色写入改 `move` 块逐分量
> `color.r/g/b/a = cb_*`，§7.3 模板与核验注记同步改写；
> v1.3.1：形态 B 的 flat `filter` 公式改为**带引号**形式 `filter "<expr>"`——
> 现行 ParticleViewer 语法按字符串参数读取该公式，裸括号公式报 `issue.formula`，§7.3 已同步；
> v1.3：对齐 ParticleDrawing `4dbb2a59` / ParticleViewer `7a26b02`、`01aef68` 的统一公式命名空间与
> 原生筛选能力——① 内置常量/数学常量/配方别名/legacy 裸名**原样透传表**（§6.1）；② 用户局部变量降级为
> `let cb_var_<name>_<ver>`，从未赋值的读取回退常量 `0`，`W-UNKNOWN-ID` 收窄为“作用域内无绑定的读取”
> （§6.1/§6.3/§6.4）；③ conditional 改**原生剔除双形态**：零运动且谓词 where-legal → compose
> `draw grid … where`（形态 A）；有任何运动 → flat 单行发射器 `sample grid … filter … move`（形态 B）；
> scale-gate  emulation 与 TS 分块枚举**退役**，`W-GATED` 废弃（不再发出，目录保留），`W-GRIDBIG` 改纯性能提示。
> v1.2：以 ParticleViewer headless 校验门实证修正发射器块版式——每语句行末 `;`、单一 ` ` 续行、
> 末尾裸 `}`（无分号）；pos 写入改逐分量；速度链改 `initial.pos.*` + sqrt/pow 距离规范形；PASSTHROUGH
> 函数集收窄；`initial` 绑定 `initial.pos`；gate frame 行从速度链中提出；tick 速度 RHS 修正；
> 条件网格派生量补 `let`。）
> 本文档是 `cb2pdraw` 代码生成的**唯一权威参考**：
> 任何 codegen 行为若与本文档冲突，以本文档为准；修改生成逻辑必须先改本文档。
> 所有目标语法事实均直接核验自只读参考仓库（ParticleDrawing / ParticleViewer /
> AnotherColorBlock / ExParticle 源码），核验位置在文中逐条标注。
>
> 红线（不可协商）：
> - `D:\Backup\IDEA Projects\ParticleDrawing` 与 `D:\Backup\WebstormProjects\ParticleViewer` **严格只读**；
>   只允许读取源码与以只读方式运行 ParticleViewer 的 headless 校验器。
> - 本工程所有新文件只位于 `D:\Backup\WebstormProjects\cb2pdraw`。
> - 翻译必须基于解析后的语义单元（IR），**禁止**对原始命令行做正则字符串替换。

---

## 0. 总览

- 输入：legacy 粒子模组命令块（ColorBlock/AnotherColorBlock 的 `/particleex`，ExParticle 的
  `/particlex`），一命令一行，可带前导 `/` 与 `#` 注释。
- 输出：ParticleDrawing `/pdraw` 命令（默认 mode=`faithful`），逐单元生成。三种物理形态：
  块版发射器（多行，` ` 续行 + 末尾裸 `}`，§7.1/§7.2/§7.4）、compose 块（多行，§7.3 形态 A）、
  flat 单行发射器（单物理行，§7.3 形态 B）。
- 分层：`src/core/`（纯 TS，无 Node/DOM，可被静态页面复用）、`src/cli/`（薄 CLI）、
  `src/web/`（占位）。分词 → 解析 → IR → codegen 四段分离；诊断全程携带行号。
- API：`transpile(input: string, options?: TranspileOptions): string`；
  `transpileDetailed(...)` 额外返回 `diagnostics[]`（CLI `--json` 使用）。

## 1. 输入命令的词法与子命令归一化

### 1.1 行切分
- 按行处理（`.mcfunction` 语义：一行一个命令；`` 续行在本工具的**输入**中不支持，
  出现即诊断 `W-CONT` 并按整行处理）。
- 前导空白与可选 `/` 无意义：`/particleex ...` ≡ `particleex ...`。
- `#` 开头行为纯注释，原样保留到输出头部注释区（不改写、不解释）。
- 空行跳过。识别为 pdraw 目标的行（`/^\s*\/?\s*(pdraw|execute)(\s|$)/`）**不是**本工具输入，
  原样透传并诊断 `I-PASSTHROUGH`。

### 1.2 家族注册表与归一化
根命令字面量：`particleex`（ACB）与 `particlex`（ExParticle）等价。子命令名允许
连字符分隔（ExParticle 风格）或直接拼接（ACB 风格），归一化规则：**去连字符 + 小写**。
例：`rgb-a-tick-parameter` ≡ `rgbatickparameter`。归一化后必须命中下表，否则
`W-UNSUPPORTED-FAMILY`（见 §8）。

| 归一化家族名 | 语义 | 支持 |
|---|---|---|
| `normal` | 定点批量 + 高斯散布 | ✔ |
| `conditional` | 三路网格 + 谓词筛选 | ✔ |
| `parameter` | 参数曲线（笛卡尔） | ✔ |
| `polarparameter` | 参数曲线（极坐标） | ✔ |
| `rgbaparameter` / `rgbatickparameter` | 参数曲线 + 表达式驱动颜色 | ✔ |
| `rgbapolarparameter` / `rgbatickpolarparameter` | 极坐标 + 表达式驱动颜色 | ✔ |
| `tickparameter` / `tickpolarparameter` | 跨 tick 流式参数 | ✔ |
| `image` `imagematrix` `video` `videomatrix` `text` | 运行时像素/视频/文本纹理 | ✘ 诊断+注释 |
| `custompoint` `customshape` `customcurve` 等 custom-* | 自定义变体 | ✘ |
| `globalvariable` `userfunction` `functions` `functionlist` | 全局变量/用户函数 | ✘ |
| `groupclear` `groupremove` `groupchange` `clearparticle` `clearcache` `cleargroup` | 运行时组/缓存变更 | ✘ |

### 1.3 _argument 词法
- Token 以空白分割；双引号字符串 `"..."`（内部 `\"` `\` 转义）为单 token，去引号后作为
  string 实参；单引号字符串 `'...'`（内部**无**转义，`` 按字面保留）同为单 token 并去引号——
  MOD 表达式/元组赋值实参惯用单引号包裹；其余为裸 token。数字按 JS `Number()` 解析（支持 `1e3`、`-0.5`、`.5`）。
- `pos`/`at` 坐标：恰好 3 个 token，**逐 token 原样透传**（数字、`~`、`~1`、`^` 等均可），
  仅当需要参与编译期计算（如 conditional 网格）时把非 `~`/`^` 的 token 解析为 double；
  含相对坐标时网格计算不可行 → `W-GRel` 降级（见 §7.3）。

### 1.4 各家族实参顺序（最终核验版）
顺序与默认值直接来自 ACB `command/particlep/*.java` 的 Brigadier 链
（`NormalCommand` / `ParameterCommand` / `ConditionalCommand`；ExParticle 同构）：

- `normal <particle> <pos3> <color4: r g b a> <speed3: vx vy vz> <range3: rx ry rz>
  [count int 0..2147483647 def 1] [age int -1..2147483647 def 0]
  [speedExpression string def "null"] [speedStep double def 1.0] [group string def "null"]`
- `conditional <particle> <pos3> <color4> <speed3> <range3> <expression string>
  [step double ≥ulp(0) def 0.1] [age int def 0] [speedExpression def "null"]
  [speedStep def 1.0] [group def "null"]`（**无 cpt**）
- `parameter|polarparameter|rgbaparameter|rgbapolarparameter
  <particle> <pos3> [<color4>] [<speed3>] <begin double> <end double> <expression string>
  [step def 0.1] [age def 0] [speedExpression def "null"] [speedStep def 1.0] [group def "null"]`
  （可选 color/speed 缺省时：非 rgba 路径以白色 1.0 生成；cpt 固定 10 但不生效）
- `tickparameter|tickpolarparameter|rgbatickparameter|rgbatickpolarparameter`
  同上链，但在 `step` 之后插入 `[cpt int def 10]`，随后 `[age] [speedExpression] [speedStep] [group]`。
- 字符串字面量 `"null"` 是 expression / speedExpression / group 的**空哨兵**（Java 侧
  `expression != null && != "null"` 才生效）。

## 2. MOD 运行时语义摘要（翻译依据）

来源：`ClientNetworkHandler.normal/conditional/parameter`、`ParticleUtil.spawnParticle/
spawnTickParticle/TickParticleTask`、`ParticleMixin.customMove`、`ParticleStruct`。

1. **normal**：`count` 次循环；每粒子位置 `(x,y,z) + (g(direct分量)*range分量)`，
   `Random.nextGaussian()*dx`（Box-Muller 高斯，std=range）；速度向量 (vx,vy,vz) 交给
   原版粒子物理；`age>0 → setLifetime(age)`；`age==-1 → setLifetime(Integer.MAX_VALUE)`；
   `age==0 → 不设 lifetime`（原版粒子类型默认寿命）。
2. **conditional**：三重循环 `cx=-dx..dx step`、`cy=-dy..dy step`、`cz=-dz..dz step`
   （浮点累加循环，计数≈`floor(2r/step)+1` 每轴）；预置 `data.x/y/z = cx/cy/cz`，
   `s1=atan2(cz,cx)`，`s2=atan2(cy,hypot(cx,cz))`，`dis=hypot3`；`invoke()!=0` 才生成，
   位置 `(x,y,z)+(cx,cy,cz)`。
3. **parameter（非 tick）**：循环 `t=begin..end step`；仅预置 `data.t=t`（新结构体：
   x,y,z,dis,s1,s2=0；cr,cg,cb,alpha 缺省 1.0——RGBA 家族表达式未写颜色时的缺省白色，
   假设已在 §11 登记）；`invoke()` 后：polar → `d = dis*(cos s2*cos s1, sin s2, cos s2*sin s1)`，
   非 polar → `d=(x,y,z)`；rgba 家族用 `data.cr/cg/cb/alpha` 作渲染色，非 rgba 用头部色。
4. **parameter（tick）**：`TickParticleTask` 每客户端 tick 生成 `cpt` 个样本
   （t 跨 tick 持久，`t<=end` 内），每样本独立粒子、独立 lifetime/速度表达式。
5. **speedExpression（customMove 路径）**：首 tick 预置中心 `cx,cy,cz` 与初始偏移
   `dx,dy,dz,ddis,ds1,ds2`；每 tick：`vx/vy/vz=NaN`，`x,y,z = 当前位置-中心`，
   `cr,cg,cb,alpha = 当前渲染色`，`dis,s1,s2 = 当前极坐标`，`t = moveT`，随后
   `moveT += step`，执行表达式；`destroy!=0` → **立即移除**；之后若任一速度分量非 NaN：
   `setPos(prev)` 后 `move(nanToZero 各分量)`（**覆盖式**运动，非累加）；渲染色恒由
   `data.cr/cg/cb/alpha` 回写。表达式内对 x/y/z/s1/s2/dis/ddis/ds1/ds2/t 的写入
   **只记录字段值，不产生运动**（运动只经由 vx/vy/vz）。
6. **group**：生成时把粒子登记进 MOD 运行时组；`group change/clear/remove` 与
   `clearparticle`/`clearcache` 为运行时变更命令，`/pdraw` 无等价物 → 只解析、警告、
   输出注释（§8），**绝不**扁平化成 compose 段。

## 3. 目标子集：phased emitter 块

### 3.1 命令形态（核验：ParticleViewer `src/command/emitter-block.ts`、`parse.ts`）
```
pdraw particle emitter <name> at <x> <y> <z> {
    emit burst count <N> ;            // 或 emit stream rate <R> max <M>
    life <L> ticks ;                  // 可选，1..1_000_000
    init  { ... } ;                   // 可选；出生期
    state { ... } ;                  // 可选；状态变量声明（本工具仅速度表达式路径使用）
    tick  { ... } ;                  // 可选；每粒子 tick
    frame { ... } ;                  // 可选；每帧
    look  { ... } ;                  // 可选；外观默认
}
```
规则（全部已核验）：
- 七个 phase 各至多出现一次（`setOnce`）；`emit` 动作**必需**；相位顺序任意
  （预扫描 `declaredNames()` 先行收集 init `let` 名与 state 变量名）。
- `emit burst count N`：N ∈ [1, MAX_EMISSION_RATE]；`emit stream rate R max M`：
  R ∈ [1, MAX_EMISSION_RATE]，M ∈ [1, MAX_TICK]。phased emitter 强制 `mode: instanced`。
- **init**（`readPhase(phase, names=inputs, outputs=visual, declarations=false)`）：
  语句 `let <ident> = <formula>`（ident 不得与输入/状态名冲突；且**不得与任何 state 阶段
  变量同名**——实证 emitter-block.ts L120：init let 名命中 state 变量名 → `issue.name`）
  + 视觉输出写入
  `pos`/`pos.x|y|z`/`color`/`color.r|g|b|a`/`scale`（`color.a` 与 `color` 不判重）。
- **state**（`declarations=true`，outputs=[]）：语句为 `<ident> = <formula>`（**无 `let` 关键字**；
  实证：目标无需先前声明，赋值即声明——design skill 骨架 `state { px = 0; }` 与本工程探针均通过），
  ident 必须是合法标识符且不在已有输入中；每个键至多一次。state 变量可被 tick/frame 读写；
  init `let` 亦可被 state/tick/frame 读取（实证）。
- **tick**（names=activeInputs, outputs=state 变量名）：只能写已声明的状态变量，`<key> = <formula>`。
- **frame**（names=activeInputs, outputs=visual）：视觉输出写入，同 init 白名单。
- **look**（`readPaint`）：`color=`/`alpha=`（映射 `color.a`）/`scale=`/`let`、
  `glow none|normal|additive`、`texture` 与 `style` 互斥。frame 写入覆盖 look Same-key 默认。
- 同一 phase 内同名输出/变量**至多一次**（setOnce）→ codegen 用版本化名字实现多写。
- 语句以 `;` 结束；块内允许 `//` 注释；文件级 `#` 注释只能在顶层命令之外。
- 公式环境（核验 `src/command/formula.ts`）：常量 `PI E TAU HALF_PI QUARTER_PI DEG2RAD
  RAD2DEG true false`；函数含 `abs acos asin atan atan2 ceil cos cosh exp floor log log10
  max min pow round sign sin sinh sqrt tan tanh trunc ln random noise fbm int float bool
  norm map_range remap ease_* clamp mix lerp fract mod step smoothstep length normalize
  dot cross rotateY rotateZ rand hash vec vec2 vec3 vec4 color rgb`；`log` 为自然对数
  （与 Java `Math.log` 一致，直接映射）；`rand(seed)` 为 mulberry 确定性随机；
  `hash(seed,salt)` → [0,1)；成员访问 `.x/.y/.z/.length`（数组/vec）。
- 文件续行格式（实证 shape-probe）：除最后一行外每行**恰好一个** ` ` 结尾（校验器
  `splitCommands` 以空格连接续行行）；块体最后一行是裸 `}`——**无分号、无续行**
  （`}；` 结尾报 `issue.unexpected` "Unexpected argument"）；`#` 注释只能在命令外顶层。

### 3.2 参数化粒子贴图（核验 `src/assets/texture-reference.ts`）
- 合法引用词法：`particle:<ns>:<id>`（ns 可省略→`minecraft:`）。MOD 粒子 id：
  - 裸 id 且匹配 `[a-z0-9_.-]+` → `particle:minecraft:<id>`；
  - 带命名空间且整体匹配 identifiers 正则 → `particle:<ns>:<id>` 透传；
  - 词法非法 → 回退 `particledrawing:builtin/soft_dot` + `W-TEXTURE`。
  未知命名空间的存在性风险在集成校验环中验证（§10.3），若校验器报错则统一回退
  soft_dot 并在本文档 §11 登记偏差。

## 4. IR 定义（`src/core` 类型）

```ts
type Family =
  | 'normal' | 'conditional'
  | 'parameter' | 'polarparameter' | 'rgbaparameter' | 'rgbapolarparameter'
  | 'tickparameter' | 'tickpolarparameter' | 'rgbatickparameter' | 'rgbatickpolarparameter';

interface SpawnCommon {
  particle: string;                 // 原始粒子 id（未归一）
  pos: [string, string, string];    // 原样透传的 3 个坐标 token
  color4?: [number, number, number, number];  // 缺省 = 按家族规则
  speed3?: [number, number, number];          // 缺省 0,0,0
  age: number;                     // 0 | -1 | >0
  speedExpression?: string;        // "null" 哨兵已剔除
  speedStep: number;               // def 1.0
  group?: string;                  // "null" 哨兵已剔除（仅诊断）
}

interface NormalUnit extends SpawnCommon { kind: 'normal'; count: number; range3: [number,number,number]; }
interface ConditionalUnit extends SpawnCommon { kind: 'conditional'; range3: [number,number,number]; expr: string; step: number; }
interface ParameterUnit extends SpawnCommon {
  kind: 'parameter-family'; polar: boolean; tick: boolean; rgba: boolean;
  begin: number; end: number; expr: string; step: number; cpt: number;
}

type Unit =
  | { kind: 'command'; line: number; raw: string; unit: NormalUnit | ConditionalUnit | ParameterUnit }
  | { kind: 'unsupported'; line: number; raw: string; reason: string; hint?: string }
  | { kind: 'passthrough'; line: number; raw: string }
  | { kind: 'comment'; line: number; raw: string };

interface Diagnostic { line: number; code: string; severity: 'warning' | 'info'; message: string; }
interface TranspileOptions { mode?: 'faithful' | 'optimized'; seed?: number; }
```

## 5. 三条铁律与路径决策

- **铁律 A（双 `t`）**：位置参数 `t`（`begin..end` 按 `step` 采样）与运动 `t`
  （`moveT`，从 0 起每粒子 tick 加 `speedStep`）是**结构不同的因子**，永不共用变量：
  前者编译为 init 期 `let cb_t = ...`（或流式索引式），后者编译为 state 变量 `cb_mt`。
- **铁律 B（命名空间保护）**：所有用户可见派生名一律 `cb_` 前缀 + 版本后缀
  （`cb_vx_2` 等）；引擎自有名（`pos`、`color`、`i`、`n`、`u`、`rand01`…）只读不抢注；
  用户表达式中出现的裸标识符若与引擎名冲突，同样映射到 `cb_` 名（_fields 表见 §6.2_）。
- **铁律 C（静态优先乐观抽取）**：仅当表达式分析**证明**安全（所有读取在编译期可解析为
  常量/可静态枚举）时才走静态批量路径；任何不可证明情形升级到动态粒子路径
  （state/tick/frame），绝不静默降级为错误常量。

决策树（每命令）：
```
有 speedExpression？ ──是──▶ 动态链（init 静态部分 + state + tick + frame）
        │否
位置是否依赖可变历史（conditional 谓词 / 网格）？ ──是──▶ 原生剔除网格双形态（§7.3）
        │否
batch/static 默认路径（§7.1/§7.2/§7.4）
```

## 6. 表达式翻译规则

### 6.1 操作符 / 函数映射（MOD → pdraw 公式）
| MOD | pdraw | 说明 |
|---|---|---|
| `a & b` / `a && b` | `a && b` | 布尔与 |
| `a \| b` / `a \|\| b` | `a \|\| b` | 布尔或 |
| `a ^ b` | `pow(a, b)` | pdraw 公式不用 `^` 作幂 |
| `log(x)` | `log(x)` | 两侧均为自然对数 |
| `random()` | `rand(<seedExpr>)` | **种子化**：`rand(i*K + <occurrenceSalt>)`，K=大素数 7919，盐按出现序递增；保证可复现（偏差登记 §11-D1） |
| `round/log10/abs/sqrt/min/max/floor/ceil/exp/sin/cos/tan/asin/acos/atan/atan2/pow` | 同名直译 | 两侧语义一致 |
| `PI` / `E` | `PI` / `E` | pdraw 内置常量（透传表见下） |
| `%` | `%` | 取模 |
| 比较/三元/括号 | 原样 | `== != < > <= >= ? :` |
| 元组 `(a,b,c)` | 逐分量展开 | 见 §6.3 |
| 未知标识符 | 见下方三分规则 | 写入→`cb_var` 降级；读取→`0`+`W-UNKNOWN-ID`；内置/legacy→透传 |

**标识符三分规则（v1.3，对齐统一公式命名空间）**——核验：ParticleViewer `7a26b02`
（`src/command/formula.ts` 常量/别名表）+ ParticleDrawing `4dbb2a59`：
- **写入目标**（赋值 LHS）→ 一律降级为 `let cb_var_<name>_<ver> = <RHS>;`（§6.3），**不告警**。
  即使目标名是内置常量名（如 `PI=3`）也降级——引擎拒绝 `let` 覆盖保留名，降级后既通过校验
  又保留 MOD 赋值/读取语义（赋值后的读取改绑 `cb_var_PI_<ver>`）。
- **读取**，若该名字在语句表内从未被赋值、且不属于下述透传集 → 编译期常量 `0` +
  `W-UNKNOWN-ID`（每名字告警一次）。v1.2 及之前的“原样透传”废止——透传裸名会使校验器
  硬失败（`Could not parse the formula near “r”` 类错误）；`0` 回退保证输出 100% 可校验。
- **内置/legacy 名原样透传**（不绑定、不告警）：
  - 固定常量：`PI, E, TAU, HALF_PI, QUARTER_PI, DEG2RAD, RAD2DEG, true, false`；
  - 数学常量：`math.pi / math.e / math.tau / math.halfPi / math.quarterPi / math.deg2rad / math.rad2deg`；
  - 配方别名：`sample.ordinal / sample.count / sample.u`、`time.ms / time.s / time.deltaTicks`、
    `particle.ageTicks / particle.lifeTicks / particle.progress / particle.scale / particle.glow / particle.light`；
  - legacy 裸名：`i, n, u, t, dt, age, life, progress, time`（校验器零错误接受；编辑器仅标 deprecated）。
  注意：透传仅在**没有更具体的绑定**时生效——§6.2 字段绑定表（如静态上下文 `t → cb_t`）优先；
  语句表内赋值过的名字优先绑 `cb_var_*`。flat 发射器的 `aliases` 表只是**输出目标名**归一化
  （`src/command/emitter.ts` `outputName()`），不构成读取作用域——裸 `r`/`x` 读取在目标侧依然非法，
  降级是强制的。
- 透传可调用集合 = 双引擎函数表交集（Kotlin `RecipeExpressions.kt` L807 FUNCTIONS ∩ web
  `formula.ts`）。`length/normalize/dot/cross/rotateY/rotateZ/lerp/cosh/sinh/tanh/trunc/
  log10` 为 web-only 函数或 Kotlin 成员-only 方法 → **移出透传集**（只会新增 `W-UNKNOWN-ID`
  警告，输出文本不变；引擎侧仍可能报错，警告已预警）。
- `mix` 保留：Kotlin 对恰好 3 实参的裸 `mix` 重写为 `lerp` 方法；web `mix` 仅 2/4 实参。
  3 实参用法在 ParticleViewer（web 引擎）校验即失败 → fixture 与用户示例避免 3 实参 `mix`（D12）。

### 6.2 字段绑定表（按上下文）
**静态位置表达式**（parameter 家族 pos-expr、conditional 谓词）：
| 字段 | 绑定 |
|---|---|
| `t` | parameter 家族：`cb_t`（init `let cb_t = begin + step * i;`，i 为发射序号）；conditional 谓词：**常量 `0`**（出生瞬时；§7.3 两形态同） |
| `i` | 引擎输入 `i`（发射序号 0..N-1；flat/compose 网格语境 = 采样序号，x 最快，与 MOD 枚举序一致） |
| `x,y,z,dis,s1,s2,dx,dy,dz,ds1,ds2` | parameter 家族：编译期常量 `0`（新结构体缺省）；conditional 谓词：形态 A → `sample.pos.*` 成员/规范形，形态 B → `pos.*`/规范形（§7.3） |
| `cr,cg,cb,alpha` | 头部颜色常量（rgba 家族缺省 1.0,1.0,1.0,1.0）；若语句表内先前已写入 → 内联该写入表达式 |
| `age,life` | 常量（age 实参）/ 引擎输入 `life` |
| `vx,vy,vz,destroy,cx..cz` | 编译期常量 0（静态上下文不产生运动） |
| 内置/legacy 名 | 原样透传（§6.1 透传集；无更具体绑定时） |
| 用户局部名 | 语句表内已赋值 → `cb_var_<name>_<ver>`（§6.3）；从未赋值 → `0` + `W-UNKNOWN-ID` |

**速度表达式**（customMove 上下文，动态链；parameter 家族 → 块版 tick/frame，§7.4；
conditional 家族 → flat `update`，§7.3 形态 B，**作用域更窄**，见 §7.3）：
| 字段 | 读取绑定 | 写入目标 |
|---|---|---|
| `t` | `cb_mt`（state） | 只读（每 tick 重置；写入→忽略+`W-RO-T`） |
| `x,y,z` | `pos.x`/`pos.y`/`pos.z`（命令原点局部系——与 §7.3 形态 B 网格偏移、pd `doc/emitter-block.md` frame 例的锚点局部系同系；v1.3.4：旧绑定 `(pos.x - initial.pos.x)` 出生瞬时恒 0——Kotlin 在 init 写入后才捕获 `initialPosition`（RecipeRuntime L530），速度链因此死亡，胶片条实证） | 只记录（`W-REC-X`：写入不产生运动） |
| `dis,s1,s2` | 与 `x,y,z` 同系（v1.3.4）：`dis = sqrt(pow(pos.x,2) + pow(pos.y,2) + pow(pos.z,2))` 规范距离（双引擎合法集；`length(...)` 为 web-only，不用）；`s1 = atan2(pos.z, pos.x)`；`s2 = atan2(pos.y, sqrt(pow(pos.x,2) + pow(pos.z,2)))` | 只记录 |
| `initial` | 裸 `initial` → 绑定 `initial.pos`（vec3 读） | — |
| `dx,dy,dz,ddis,ds1,ds2,cx,cy,cz` | 首 tick 常量偏移（=生成时偏移，通常 0） | 只记录 |
| `cr,cg,cb,alpha` | 当前渲染色：若本表达式写过该键→内联；否则 frame 端 `color` 直读 | tick 内合成最终写；frame 端 `color = rgb(...)`/`color.a = ...` |
| `vx,vy,vz` | 块版读=`cb_v*` **state 变量**（更新前值，并行赋值语义；块版无 velocity 写通道，寄存器概念退役）；形态 B 读=`cb_v*` 变量（RHS 含粒子 token 的轴例外→折叠 RHS 直写 `move`，v1.3.5 路由规则，§7.3） | 两形态同：写 `cb_v*` state 变量（每键**最后一次写入**生效，读取处与积分行内联复制折叠 RHS）；形态 B `move` 每 tick 复制到引擎速度寄存器（粒子 token 轴直写折叠 RHS） |
| `destroy` | — | frame `scale = (<expr> != 0) ? 0 : 1;` + `W-DESTROY`（近似：不可见而非移除） |
| `age,life` | 引擎输入 | 只读 |

**运动模型（v1.3.4，旧 D11 决议）**：两形态分踞引擎原生通道——
- **flat 形态 B**：`move` 写 `velocity.<a>`（合法输出键），每 tick `applyWrites` 后引擎积分
  `velocity += acceleration; position += velocity`（web `src/preview/emission.ts` L166+L175-177，
  Kotlin `RecipeRuntime.integrate()` L559-569 含 writesX 守卫，同构）；速度单位 = blocks/tick = MOD。
- **块版形态 A**：发射器**无 velocity/acceleration 写通道**——tick 写入目标仅 state 变量
  （`emitter-block.ts` L71 `readPhase(phased.tick, …, state, …)`；Kotlin 同构），frame 可写字段仅
  `pos/color/scale`（L21 `visual`；Kotlin `RecipeExpressions.kt` L123）。运动模型 = pd
  `doc/emitter-block.md` L17-21 orbit 例的推广：**state 增量累加 + frame 绝对位置写入**——
  tick 每刻累加 `cb_d<a> = cb_d<a> + <速度 RHS>`（并行语义：RHS 读更新前值，积分用当 tick
  新速度=RHS 内联），frame 每渲染帧写 `pos.<a> = initial.pos.<a> + cb_d<a>`（`initial` 在 init
  写入后捕获——RecipeRuntime L530 / emission.ts L549——出生瞬时 cb_d=0 → pos=initial，无闪现）。
  tick 按刻（20Hz）推进、frame 只读状态不推进模拟（doc L29），与 MOD 每 tick 积分语义一致。
`acceleration` 缺省 0（两形态）；`dt` 为**常量 1.0**（Kotlin `RecipeExpressions.kt` L355/L369，
非时间增量）——旧模型 `frame { pos.x = pos.x + cb_vx * dt * 20; }` 帧率相关且量纲错误，v1.3.4 退役。

### 6.3 赋值语义
- MOD 普通赋值是**并行赋值**：所有 RHS 先以旧环境求值，再统一绑定。翻译：
  - 字段名目标（`vx`、`x` 等 §6.2 表内名）→ 按字段语义处理（位置写入/速度键 `cb_v*` state 变量），
    派生名用建议语义名 `cb_<语义>_<ver>`；
  - **用户自定义名**（`r`、`u2` 等非字段名）→ 一律 `let cb_var_<name>_<ver> = <RHS[旧env]>;`
    （`cb_var_` 前缀 = 铁律 B），随后环境绑定 `name → cb_var_<name>_<ver>`；
    再写同名 → 版本 +1（`cb_var_r_2`）。块版语境为 init/tick `let`；conditional 形态 B
    语境为 `with variable cb_var_<name>_<ver> 0` 种子 + `update` 写入（§7.3）。
  - 内置常量名作赋值目标（`PI=3`）同样降级 `cb_var_PI_<ver>`（§6.1），不告警。
  pdraw `let` 作用域内顺序累积，此翻译精确保持并行语义。
- 元组赋值 `(vx,vy,vz) = ((random(),random(),random())-0.5)*t/100`：
  解析为 LHS 元组 × RHS 元组逐分量配对（分量数不等 → `W-TUPLE-ARITY` 诊断，
  按最短配对并告警）；RHS 元组算术逐分量映射。
- 速度键受 setOnce 限制：对同一键的多次写入在**编译期**折叠为最后一次写入
  （RHS 内联复制读取点语义），块版 tick 中每速度键恰一行 `cb_vx = <finalRhs>;` state 写入
  （积分行 `cb_dx = cb_dx + <同一 finalRhs>` 内联同文本，保证用当 tick 新速度——并行语义下
  积分行若读 `cb_vx` 变量会取到更新前值）；形态 B 为 `cb_vx = <finalRhs>` 变量 + `move` 复制，§7.3。
- NaN 语义：MOD 速度 NaN 轴 → `nanToZero`=0。pdraw 翻译：未写轴的积分行即
  常量 0（见 §7.4），无需运行时 NaN 处理。

### 6.4 命名卫生
- 派生名格式 `cb_<语义>_<版本>`；语义名取字段名或 `off/v/t/keep` 等短名；
  用户自定义名一律 `cb_var_<name>_<ver>`（§6.3），与建议语义名空间天然不冲突。
- 发射器名：`cb_<family>_<行号>`（如 `cb_normal_3`），全长唯一由行号保证。

## 7. 各家族 codegen 模板

坐标 `<POS>`=3 个原样 token；`<P>`=粒子引用（§3.2）；数字用最短往返格式（§9）。

### 7.1 normal（批量 + 高斯 + 可选速度）
```
# [cb2pdraw] line <N>: particleex normal ...
pdraw particle emitter cb_normal_<N> at <POS> {
    emit burst count <N_count>; \
    life <L>; \                              // 规则见下；age==0 时省略本行
    init { pos.<axis> = pos.<axis> + <gauss(std, sample.index, seed)>; }; \
    [speedExpression 存在：]
    state { [cb_vx = 0; cb_vy = 0; cb_vz = 0;] cb_dx = 0; cb_dy = 0; cb_dz = 0;
            [cb_var_<name>_<ver> = 0;] [cb_mt = 0;] }; \
    [speed3≠0 或 speedExpression 存在：]
    tick { [cb_vx = <E 折叠最终 RHS>;] cb_dx = cb_dx + <速度 RHS x>; \
           [cb_vy = <同>;] cb_dy = cb_dy + <同 y>; [cb_vz = <同>;] cb_dz = cb_dz + <同 z>; \
           [E 用户局部写入;] [cb_mt = cb_mt + <speedStep>;] }; \
    [运动或颜色/destroy 写入存在：]
    frame { [pos.x = initial.pos.x + cb_dx; pos.y = initial.pos.y + cb_dy; pos.z = initial.pos.z + cb_dz;]
            [color = rgb(<r>, <g>, <b>); color.a = <a>;]
            [scale = ((<destroy'>) != 0) ? 0 : 1;] }; \
    look { texture <P>; color = rgb(<r>, <g>, <b>); alpha = <a>; glow none; };
}
```
- `gauss(std, i, salt) = sqrt(-2 * ln(max(rand(i*7919 + salt), 1e-12))) * cos(2 * PI * rand(i*7919 + salt+1)) * std`。
  每轴使用 `seed + 2*axisIndex`，标准差为 `0` 的轴省略写入。
  （Box-Muller；salt = 轴序号+1；std==0 的分量省略该 let，对应逐分量行写常量 0——
  三条 `pos.<a> = pos.<a> + ...` 行恒在，D13）。
- `count == 0` → 跳过整条命令 + `W-COUNT0`（注释保留原命令）。
- `count > 1048576` → 截断至上限 + `W-COUNTCLAMP`。
- speed3 / 种子规则（v1.3.4）：`speedExpression` 存在 → 未写轴的积分行 = 常量 0
  （MOD customMove 语义：一旦写速度轴，setPos(prev) 覆盖原版速度；未写轴 nanToZero=0
  且恒 0）；`speedExpression` 缺省 → 积分行 = speed3 逐轴常量（tick 累加 cb_d* +
  frame 绝对位置写入，匀速直线运动，偏差 §11-D4）；此情形 state 仅需 `cb_dx/cb_dy/cb_dz = 0`
  三条种子（无 cb_v*、无 cb_mt、无用户局部）。

### 7.2 parameter 家族（8 变体统一）
样本数 `N = max(1, floor((end - begin) / step) + 1)`（浮点累加循环的等价闭式；
`step <= 0` → `W-NSTEP` 跳过；`end < begin` → `W-REVERSE` 跳过并注释）。
```
pdraw particle emitter cb_<family>_<N> at <POS> {
    emit burst count <N>; \                              // tick 变体：emit stream rate <cpt> max <N>
    life <L>; \
    init { let cb_t = <begin> + <step> * i; \
           <pos-expr 语句表翻译（§6.3 版本化 let）>; \
           pos.x = pos.x + <ox>; pos.y = pos.y + <oy>; pos.z = pos.z + <oz>; \
                                                        // polar: <o?> = (d)*cos(s2)*cos(s1) 等，同逐分量形式
           [rgba 家族：color = rgb(<cr_v>, <cg_v>, <cb_v>); color.a = <alpha_v>;] }; \
    [speedExpression 存在：state/tick/frame 同 §7.1]; \
    look { texture <P>; [非 rgba：color = rgb(<r>, <g>, <b>); alpha = <a>;] glow none; };
}
```
- 表达式未写 x/y/z（非 polar）或未写 dis/s1/s2（polar）→ 省略 pos 写入 + `W-NOPOS` info。
- rgba 家族：非 rgba 的头部颜色仍写入 look（`W-RGBA-IGNORED` info：颜色由表达式驱动，
  头部色仅作缺省——MOD rgba 路径 spawnTickParticle 传 1,1,1,1，与缺省一致）。
- tick 变体假设：stream 模式下 `i` 为**全流发射序号** 0..max-1（与 MOD 样本序一致）；
  该假设登记 §11-D6，集成校验只验证 parse/expand，语义假设在文档明示。

### 7.3 conditional（原生剔除网格，v1.3 双形态）
v1.3 起 conditional 不再用“全生成 + scale-gate 隐藏”模拟（§11-D5 已解决）：目标引擎原生支持
出生期剔除，未过谓词的单元**根本不生成**（与 MOD 计数等价）。编译器**不再在 TS 内枚举单元、
不再分块**——网格枚举完全交给引擎原生采样；每条 conditional 恰好生成**一个**命令。
按运动与谓词合法性选择两种形态：

**网格对齐（两形态通用）**：MOD 从 `-range` 开始逐步推进至 `+range`，
每轴以 `floor(2*range/step + 1e-9) + 1` 估算单元数，x 最快。目标命令以相同起点和步长
枚举，终点对齐到最后一个格点，保留浮点精度。优化模式可在以下条件下裁去空层：
`abs(axis - 常数) < eps`（含 `<=`）只命中单一格点层、表达式不观察样本身份、
而且裁剪不会合并跨 tick 的 flat 爆发。输出保留原谓词与原格点的坐标。显式曲面逐列核对存活点数，满足 §7.3 的条件时可降维。
总单元数 `G = ∏ nx_i`：
- `G > 10,000,000` → 拒绝该命令（原行注释 + `W-GRIDHUGE`），防病态 range/step 组合爆炸；
- `G > 8192` → `W-GRIDBIG`（**info，纯性能提示——不再分块**，v1.2 的 8192 分块机制退役）；
- 相对坐标（`~`）参与网格计算 → `W-GRel`：无法定 bounds → 整条降级为注释 + warning。

flat 速度表达式中，先赋值后读取的局部量按语句顺序代入当前粒子的公式。
只有在首次赋值前读取的局部量需要发射器状态槽。会抛出域错误的子表达式留在原谓词分支内，
避免被 eager `let` 提前求值。

**谓词翻译 `<pred'>`（两形态共用规则）**：按 §6.2 静态表绑定——形态 A 坐标 →
`sample.pos.x/y/z` 成员访问、`dis → sqrt(pow(sample.pos.x,2)+pow(sample.pos.y,2)+pow(sample.pos.z,2))`、
`s1 → atan2(sample.pos.z, sample.pos.x)`、`s2 → atan2(sample.pos.y, sqrt(pow(sample.pos.x,2)+pow(sample.pos.z,2)))`、
`i → sample.index`；形态 B 坐标 → `pos.x/y/z`（出生位置 = 网格单元相对偏移，锚点即命令位置）、
`i → i`（引擎原生采样序号，x 最快，与 MOD 枚举序一致）、`t → 0`。
`length()` 禁用（§11-D12，web-only）→ 距离一律 sqrt/pow 规范形。顶层已是比较 → 括号直包
`(<pred'>)`；否则追加 `!= 0` → `(<pred'> != 0)`。

**形态 A —— compose + `where`（零运动且谓词 where-legal）**：条件 = speed3 全 0 **且**无
speedExpression **且**谓词不含时钟/随机引用（compose `where` 静态规则：禁 `t`/`time.*`、禁
`random()`；核验：`src/command/compose.ts` `selectionPrerequisites` L665-738）**且**
`G ≤ 1,048,576`（compose 选择上限）。任一不满足 → 形态 B：
```
# [cb2pdraw] line <N>: particleex conditional ...
pdraw particle compose cb_cond_<N> at <POS> { \
  draw grid from <fx> <fy> <fz> to <tx> <ty> <tz> step <step> \
    where ((<pred'>)) render points { \
      look { texture <P>; color = rgb(<cr>, <cg>, <cb>); alpha = <a>; glow none } \
    } \
  life <L> \
}
```
（compose 语法核验：`src/command/compose.ts` L218-226 网格、`examples/compose-grid-where.mcfunction`
标准形；`where` 作用域恒有 `sample.index/ordinal/u/count`，`sample.pos.*` 仅直接成员访问。）

**形态 B —— flat 单行发射器 + `filter`（有任何运动，或谓词非 where-legal）**：
```
pdraw particle emitter cb_cond_<N> at <POS> sample grid from <fx> <fy> <fz> to <tx> <ty> <tz> step <step> filter "<pred'>" [with variable cb_vx 0 with variable cb_vy 0 with variable cb_vz 0] [with variable cb_cr <cr> with variable cb_cg <cg> with variable cb_cb <cb> with variable cb_ca <a>] [with variable <cb_var_*> 0]... with variable cb_mt 0 [update { <E 翻译，仅纯量 RHS 写 cb_v*>; cb_mt = cb_mt + <speedStep>; }] [move { [color.r = cb_cr; color.g = cb_cg; color.b = cb_cb; color.a = cb_ca;] velocity.<a> = cb_v<a>（纯量 RHS 轴）或 = <含粒子 token 的折叠 RHS 直写>（v1.3.5 路由规则）; [scale = ((<destroy'>) != 0) ? 0 : 1;] }] look texture <P> color #<rrggbb|rrggbbaa> glow none [life <L>] rate all max all burst instanced
```
（flat 语法核验——v1.3.2 实证修正：`src/command/emitter.ts` section 分派 L89-97、`filter` 的公式
**必须带引号**（`filter "<expr>"`，readFormula 按带引号字符串读取；裸括号公式会报 `issue.formula`，
参照 `test/preview.test.ts:20` 的 `filter "mod(i, 2) == 0"`；v1.3.1 修正）；**各 section 以空格衔接**
——`;` 仅允许在 `{}` 块内作语句分隔（数值参数后的游离 `;` 直接硬错，探针 d1）；
`with variable <name> <num>` L221-228、`update` 目标 ⊆ 已声明变量（输出字段报 `issue.variable`；
`spawn`/`move`/`both` 块才可写输出字段 L149-171）且**必须晚于 `with variable` 出现**（公式作用域按
流序构建）；flat `look` 为**裸键值 section**（`readLook` 'emitter' 上下文，
`src/command/appearance.ts` L120-181）：`texture <P> color <named|#rrggbb|#rrggbbaa> glow <true|false>`
——无 `rgb()`、无 `alpha` 字段；`parseHexColor` 接受 6 或 8 位 hex（`src/command/colors.ts` L135-139，
α 以 8 位 `#rrggbbaa` 编码）；`glow` 经 `input.flag()` **仅消费 `true/false`**（`src/command/input.ts`
L226-230——裸 `none` 不被消费 → 后续 token 悬空硬错）；颜色公式替代形 `color expr <formula>`
（`appearance.ts` L158-159 `colorFormula`）——公式语言 `rgb()`/α 语义未核验，v1.3.2 不采用；
`burst <mode>` 调 `input.finish()` L287-296 → **必须是最后一个 section**；flat `life <N>` 裸整数、
0 非法 L184-187。）
- **一次性爆发语义（v1.3.5）**：模板恒定输出 `rate all max all burst instanced`
  （`rate all`/`max all` 在 `burst` **之前**——`readEmitterMode` 在 `burst` 后即时消费 mode
  token，`... burst rate all instanced` 会令 `instanced` 悬空硬错，探针实证）。pd 文档权威定义：
  「`burst` 遍历一轮采样，可以跨多刻。用 `rate all max all` 按采样数设置这两个值」
  （`doc/particle-commands.md` L261；`doc/command-v2-design.md` L414；官方例 L215/229/239 同型）。
  MOD `/particleex` 命令执行瞬间生成全部匹配点，默认 `rate 8`/tick 的涓流（337k 格需 42k tick，
  远超预览/校验窗口）违背该语义且导致 ParticleViewer 渲染空屏；`rate all max all` 使种子集
  每 tick 全量尝试、burst 在 ceil(G/limit) tick 内完成。实证：337k 格 Sombrero 波纹
  （20,069 存活粒子/65,536 上限）validate ok + 双帧渲染随时间演化。
- **单物理行**：ParticleViewer 的 mcfunction 读取器把 ` ` 续行拼接为一条逻辑命令；单行命令
  无需续行。golden 语法测试对该形态按正则精确豁免（以 `pdraw particle emitter` 开头、
  `burst <mode>` 结尾的单行）。
- **静态速度**（无 speedExpression，speed3 非全 0）：`move` 内联 speed3 逐轴常量
  `velocity.x = <V>; velocity.y = <V>; velocity.z = <V>;`（引擎每 tick 积分，v1.3.4；
  旧 `pos.<a> = pos.<a> + <V> * dt * 20` 每 tick 放大 20 倍且帧率相关，退役）；
  全 0 但谓词非 where-legal → 省略 `move` 段。
- **动态速度**（speedExpression 存在）：种子**空格衔接**——`with variable cb_vx 0 with variable cb_vy 0
  with variable cb_vz 0`（speedExpression 存在时种子=0，§7.4 规则沿用；speed3 让位）→ 颜色种子（E 写颜色
  时四个 `cb_cr/cb_cg/cb_cb/cb_ca` 全量种子 = 头部常量）→ 用户局部变量种子（`cb_var_*` 0，§6.3）→
  `with variable cb_mt 0` **最后**（先于 `update`，作用域按流序构建）；
  `update { <E 翻译>; cb_mt = cb_mt + <speedStep>; }`——E 在前、t 推进在后（与 MOD `data.t = moveT` 先行
  一致）；E 写的每个速度键在 update 内恰一行（折叠为最后一次写入，禁止自赋值）；
  `move` 每 tick 每粒子把变量复制到速度寄存器：`velocity.x = cb_vx; velocity.y = cb_vy;
  velocity.z = cb_vz;`（三轴恒在，种子已声明；引擎每 tick 积分，v1.3.4）。**update 是发射器级作用域 `{t, dt, time, variables, lets}`**
  （核验：`src/command/emitter.ts` L149-161 + `src/preview/emission.ts` `emitterClock`
  L581-586——无 `pos`/`i`/`age`/`life`/颜色输入）：
  - E 读 `t` → `cb_mt`（变量，可读）；E 速度键写入 → `cb_v*` 变量；
  - E 颜色键写入 → `cb_cr/cb_cg/cb_cb/cb_ca` 变量（四个全量种子 = 初始渲染色常量），`update` 只写
    E 实际写的分量；颜色变化**手写进 `move` 块逐分量** `color.r/g/b/a = cb_*`（仅已写分量）——
    flat `look` 只收裸键值（无 `rgb()`、无 `alpha` 字段），且 `update` 目标 ⊆ 已声明变量（输出字段
    报 `issue.variable`，只有 `spawn`/`move`/`both` 块可写输出字段）；逐分量写法同时避免
    `color =` 与 `color.a =` 混写触发的 `issue.duplicate`。look 端保留**静态头部 hex 色**
    （α≠1 用 8 位 `#rrggbbaa`）作为出生帧回退；
  - E 读取 update 作用域外标识符（`x,y,z,dis,s1,s2,dx..cz,age,life,progress,initial,color`
    等）→ 编译期常量 `0` + `W-UNKNOWN-ID`（作用域缺失回退，§8；发射器级 `cb_mt` 时间线
    ≡ MOD 每粒子 `moveT`，因 burst 同 tick 生成全部粒子）。
- **速度路由规则（v1.3.5）**：按轴检查 speedExpression 该键**折叠后最终 RHS**是否读取
  粒子 token（正则 `initial\.pos|particle\.|pos\.[xyz]`）。读取 → 该轴绕过 `cb_v*` 层，
  `move { velocity.<a> = <折叠 RHS 直写>; }`（`dx/dy/dz` 绑定 `initial.pos.*`、`x/y/z` 绑定
  `pos.*`、`particle.*` 周期量绑定 `particle.*`，§6.2 绑定表），update 内**无**该轴 `cb_v<a> =`
  行——依据 pd `doc/command-v2-design.md` §4.3：`update { }` 为发射器级单遍求值，作用域仅
  声明变量 + `time.*`，**禁止**读粒子字段；粒子级阶段（`move`/`both` 等）才见 `pos.*`/
  `initial.pos.*`/`particle.*`。纯量 RHS 轴维持 `cb_v<a>` 变量 + `update` 写入 + `move` 复制。
  用户局部变量 RHS 含粒子 token → 种子 `0` + `W-PARTICLE-STATE`（每名字去重一次；
  `update` 作用域无粒子输入，直写会硬错）。实证：Sombrero 行 `vy=0.5*exp(...(sqrt(dx²+dz²)
  −0.06·t−0.03)...)` → `velocity.y` 直写 `initial.pos.x/z` 表达式，validate ok，双帧渲染
  波纹随时间演化。
- **null 谓词 = 全点生成（v1.3.5）**：谓词实参为裸 `null`（大小写不敏感、允许首尾空白）时
  MOD 语义 = 无条件生成全部网格点（ColorblockViewer wiki `examples.md` 实心方块例注
  「null 表达式 = 全点生成」）。旧实现把 `null` 当未知标识符 → 常量 `0` + `W-UNKNOWN-ID` →
  形态 A `where (0 != 0)` / 形态 B `filter "(0 != 0)"` 剔除**全部**点——语义反转（该剔除
  恰与全点生成相反）。修正：codegen 在 `parseExpression` **之前**检测字面 `null`，跳过
  谓词解析与 `collectIds`/`hasRandom`（恒静态、恒全点 → 其余资格判定不变）；形态 A 的
  `draw grid ... where (...)` 省略 `where` 子句（compose `where` 本就可选），形态 B 省略
  `filter` section（emitter section 表中 `filter` 可选）；两种形态均不再发 `W-UNKNOWN-ID`。
  实证：wiki 实心方块模板（`conditional minecraft:flame 0 0 0 ... 4 4 4 null 0.5`）由
  全点剔除 → 完整 9³ 网格发射；批量 validate `expandedPoints` 1196 → 6109、`ok:true`。
- **destroy 写入**：`move { scale = (<destroy'> != 0) ? 0 : 1; }` + `W-DESTROY`（近似同 §7.4）。
- life/age 规则同 §7.5（flat/compose 用裸 `life <N>`，无 `ticks`）。
- 引擎硬上限：采样数 > 2,147,483,647 引擎拒绝（`G > 1e7` 已先拒，正常不可达）。

### 7.4 speedExpression 动态链（与 7.1/7.2 组合）
- `state { [cb_vx = 0; cb_vy = 0; cb_vz = 0;] cb_dx = 0; cb_dy = 0; cb_dz = 0;
  [cb_var_<name>_<ver> = 0;] [cb_mt = 0;] }`（v1.3.4 修订：块版无 velocity 写通道，
  速度寄存器 = `cb_v*` **state 变量**（仅 speedExpression 存在时声明——E 可能读写）；
  `cb_d*` = 位置增量累加器（恒定声明）；state 段在 tick 段存在时必在（tick 写入目标
  必须已声明，否则 `issue.output`）；无运动且无用户局部时整段省略）
- `tick { [cb_vx = <E 最终 RHS>;] cb_dx = cb_dx + <速度 RHS x>; [cb_vy = <同>;]
  cb_dy = cb_dy + <同 y>; [cb_vz = <同>;] cb_dz = cb_dz + <同 z>;
  [E 用户局部写入;] cb_mt = cb_mt + <speedStep>; }`——每轴两行相邻：E 写的轴先折叠写
  `cb_vX`（禁止自赋值——no-op 丢更新语义），再积分 `cb_dX = cb_dX + <同一折叠 RHS 文本>`
  （积分行**内联 RHS 而非读 `cb_vX` 变量**——并行语义下 tick 全部行 RHS 读更新前值，
  读变量会慢一拍；内联即当 tick 新速度，与 MOD move→积分顺序及引擎 flat 路径
  applyWrites→integrate 同构）；E 读 `vx,vy,vz` 内联为 `cb_v*`（更新前值）；未写轴积分行
  = 常量 0（有 E→§7.1 规则；无 E→speed3 逐轴常量）；语句顺序：速度/积分行在前、E 用户
  局部写入次之、t 推进行最后（E 读到的是旧 `cb_mt`，与 MOD `data.t = moveT` 先行一致）。
- `frame { [pos.x = initial.pos.x + cb_dx; pos.y = initial.pos.y + cb_dy; pos.z = initial.pos.z + cb_dz;]
  [color = rgb(...); color.a = ...;] [scale = (<destroy expr> != 0) ? 0 : 1]; }`
  （v1.3.4 修订：frame 写**绝对位置**=出生位置+累计增量（pd `doc/emitter-block.md` orbit 例
  同模型；`initial` 在 init 写入后捕获，出生瞬时 cb_d=0 → 无闪现；frame 只读 state 不推进
  模拟，按渲染帧求值——位置由 tick 累加、渲染只镜像，帧率无关）；无运动且无颜色/destroy
  写入时省略整段）
- **gate frame 行机制 v1.3 退役**：旧版“无 speedExpression 的裸 conditional 也要门控”
  的 `frame { scale = cb_keep; color.a = color.a * cb_keep; }` 不再发出——conditional
  剔除已改原生 filter/where（§7.3），无 `cb_keep` 概念。本节约束仅适用于块版
  速度链（parameter/normal 家族 customMove）；conditional 家族动态链见 §7.3 形态 B
  （flat `update` 版，作用域更窄）。
- 积分通道二分（v1.3.4 修订，旧 D11 决议关闭）：**块版**=手动 state 累加（tick `cb_d*` +
  frame 绝对写入，上面两行）；**flat 形态 B**=引擎每 tick 积分 move 写入的
  `velocity.<a>`（emission.ts L166 applyWrites → L175-177 integrate，Kotlin integrate()
  L559-569 同构）。速度单位=blocks/tick=MOD move 语义；`dt` 为常量 1.0（RecipeExpressions
  L355/L369），非秒，旧 `dt * 20` 手动积分退役（§6.2 运动模型段）。
- 颜色组件回退：E 未写的 cr/cg/cb/alpha 组件 = **编译期已知的初始渲染色常量**
  （精确值，非近似——未写组件永不被 E 改变；初始色按 §2 各家族规则：头部色或
  rgba 家族 1,1,1,1 或 pos-expr 写入结果）。
- 速度表达式中写 x/y/z/s1/s2/dis/t 等：只记录忽略 + `W-REC-*`（每命令汇总一条）。

### 7.5 life 规则（全家族）
| age | 输出 | 诊断 |
|---|---|---|
| `age > 0` | 块版 `life <age> ticks;`；flat/compose `life <age>`（裸） | — |
| `age == -1` | 同上，数值 `1000000` | `W-AGEINF`（MOD 用 Integer.MAX_VALUE，pdraw 上限 1e6） |
| `age == 0`（缺省） | 省略 life 行 | `W-AGE0`（MOD 用原版粒子类型默认寿命；pdraw 缺省 80 ticks） |

语法核验：块版发射器 `life <int> ticks;`；flat 发射器与 compose 用裸 `life <int>`
（flat：`src/command/emitter.ts` L184-187，取值 0..1000000 且 **0 非法**——故 age=0
必须省略 life 行而非输出 `life 0`）。

## 8. 不支持命令与诊断目录

不支持命令的输出策略：**只输出 `#` 注释行**（注明原命令、家族、最接近的手工 `/pdraw`
等价物提示），不输出任何可执行 no-op——保证校验器 100% 零错误（注释不是命令）。

| code | severity | 触发 | 消息要点 |
|---|---|---|---|
| `W-UNSUPPORTED-FAMILY` | warning | 家族不在 §1.2 支持表 | 家族名 + 建议 |
| `W-COUNT0` / `W-COUNTCLAMP` | warning | normal count | 跳过 / 截断 |
| `W-NSTEP` / `W-REVERSE` | warning | step≤0 / end<begin | 跳过 |
| `W-GRIDBIG` | info | 单元数 > 8192 | 纯性能提示（v1.3 起不分块，单命令生成） |
| `W-GRIDHUGE` | warning | 单元数 > 1e7 | 拒绝该命令（原行注释） |
| `W-GRel` | warning | 相对坐标进网格 | 降级注释 |
| `W-GATED` | ~~warning~~ | ~~conditional 门控~~ | **v1.3 废弃，不再发出**：原生 filter/where 剔除后无门控偏差；按 §12 目录保留条目 |
| `W-AGE0` / `W-AGEINF` | warning | life 规则 | 见 §7.5 |
| `W-TEXTURE` | warning | 粒子 id 词法非法回退 | soft_dot 替身 |
| `W-PID` | warning | 命名空间非 minecraft | 存在性待校验 |
| `W-GROUP` | warning | 生成带 group 实参 | 运行时无组登记 |
| `W-GROUPMUT` | warning | group change/clear/remove、clearparticle、clearcache | 无 /pdraw 等价物 |
| `W-UNKNOWN-ID` | warning | 表达式标识符在当前作用域无绑定 | **读取** → 编译期常量 `0`（每名字告警一次；v1.3 收窄：不再原样透传，透传会使校验器硬失败；覆盖“从未赋值”与“目标作用域不含该绑定”两种情形，§6.1/§7.3）；**写入** → `cb_var` 降级不告警（§6.3）；未知函数调用同样告警并回退到 `0`（§11-D12） |
| `W-TUPLE-ARITY` | warning | 元组分量数不匹配 | 最短配对 |
| `W-REC-X` 等 | warning | 速度表达式写只读/记录字段 | 写入被忽略 |
| `W-RO-T` | warning | 速度表达式写 t | 忽略 |
| `W-DESTROY` | warning | destroy 写入 | 近似为不可见 |
| `W-NOPOS` | info | 位置表达式未写位置字段 | 粒子停在 pos |
| `W-RGBA-IGNORED` | info | 非 rgba 家族写了颜色字段 | 颜色仍用头部色 |
| `W-RANDOM` | info | 使用 random() | 已种子化（每文件一次） |
| `I-PASSTHROUGH` | info | 行本身是 pdraw/execute 命令 | 原样透传 |
| `W-CONT` | warning | 输入含 `` 续行 | 按整行处理 |
| `W-ARGTAIL` | warning | 尾部多余 token | 忽略并列出 |
| `W-POSARITY` | warning | 坐标 token ≠ 3 | 跳过命令 |

## 9. 数字与坐标格式
- 计算值用 JS `String(n)`（最短往返）；`-0` 归一为 `0`；整数不带小数点。
- 透传 token（坐标、粒子 id）逐字符保留。
- 表达式内常量字面量保留源文本（词法 token 原样），仅操作符/函数按 §6.1 重映射。

## 10. 验收标准
1. **Vitest**（`tests/`）：表达式解析（操作符/元组/并行赋值/NaN 折叠）、命令解析
   （ACB/ExPaper 双风格、缺省、哨兵）、各家族 codegen 快照、别名归一化、诊断目录
   全覆盖、golden fixture（`fixtures/sample.mcfunction` 全家族转换）。
   v1.3 新增用例：
   - **用户局部变量**：`r=...;x=r*cos(t)` 类语句 → `let cb_var_r_1 = ...;` 且后续读取
     绑定 `cb_var_r_1`（探针 `probes/petal-ring.mcfunction`，校验必须 `{"ok":true}`）；
   - **内置名透传**：未赋值读取 `PI`/`TAU`/`math.pi` 原样输出（不得降级为 `0`）；
     内置名作赋值目标（`PI=3`）→ `cb_var_PI_<ver>`；
   - **未知读取回退**：从未赋值的名字读取 → `0` + `W-UNKNOWN-ID`（每名字一次）；
   - **conditional 形态 A**：零运动 + where-legal 谓词 → compose `draw grid … where`
     （探针 `probes/conditional-forms.mcfunction`），无 `cb_keep`/无 `W-GATED`；
   - **conditional 形态 B**：有运动（静态速度内联 `move`；动态速度 `with variable` +
     `update` + `burst instanced` 收尾）→ flat 单行 `sample grid … filter`，无 `cb_keep`。
2. **CLI**：`cb2pdraw <input.mcfunction> [-o output.mcfunction] [--mode faithful|optimized]
   [--json]`；stdin 支持（`-` 或无文件参数）；`--mode optimized` 启用状态精简及无损单层网格裁剪。
3. **集成校验（非协商，真实重跑）**：对**每个**生成的 `.mcfunction`（golden fixture 输出、
   `probes/` 全部探针、回归用例输出）在 ParticleViewer 目录真实运行 headless 校验器：
   `npm run --silent validate -- --command-file "<绝对路径>"`（单行 JSON：
   `{"ok":true}` / `{"ok":false,"error":{...}}`，失败 exit 1；输出噪声大时管道
   `Select-Object -Last N` 取尾行）。要求 **100% `{"ok":true}` + exit 0**
   （`drawCount: 0` 是正常态——validate-only 不展开粒子）。校验流程：
   a. 形状探针先行：`probes/shape-probe.txt` 覆盖实证点——头部 `{` / 单一 ` ` /
      每语句 `;` / 末尾裸 `}` / 逐分量 pos 写入 / init `let` / state 裸赋值 /
      init-let 与 state 变量同名冲突 / 三元式 / `%` `floor` `atan2` `dt` `PI`
      `rand(seed)` `ln` / look 词 / stream+state+tick+frame——任何一项失败即修正
      模板后重跑；
   b. v1.3 形态探针：`probes/conditional-forms.mcfunction`（compose-where + flat-filter）、
      `probes/petal-ring.mcfunction`（局部变量）、`probes/expr-scope.mcfunction`
      （透传/回退）逐一过校验门；
   c. 校验器对未知 texture 引用的严重级别以实测为准（决定 §3.2 回退策略是否收紧）。
4. 每次 codegen 变更后必须重跑第 3 步；最终交付物附校验输出摘要。

## 11. 已知偏差清单（faithful 模式，全部向用户可见）
- **D1 随机数**：MOD `random()` 为非种子 `Random`；输出使用 `rand(seed)` 种子化，
  同一输入可复现，轨迹分布一致但具体抽样不同。
- **D2 高斯**：normal 散布用 Box-Muller 种子化近似 `nextGaussian()`。
- **D3 age=0 寿命**：MOD 不设 lifetime（原版按粒子类型）；pdraw 缺省 80 ticks。
- **D4 speed3 物理**：原版粒子重力/阻力不建模；speed3 翻译为逐 tick 恒速增量
  （块版：tick 累加 `cb_d*` + frame 绝对位置写入；flat 形态 B：`move` 写速度寄存器、
  引擎每 tick 积分匀速直线运动；customMove 情况下由速度表达式逐轴接管，
  未写轴常量种子，误差极小）。
- **D5 conditional 计数（v1.3 已解决）**：~~MOD 不生成未过谓词的单元；pdraw 生成全部
  但缩为 0 透明（视觉等价；计数不等价）~~ → v1.3 原生剔除：形态 A `where` 静态裁剪、
  形态 B 出生期 `filter`，未过单元**根本不生成**，计数与 MOD 等价。`filter` 在出生
  时刻求值：静态谓词与 MOD 完全一致；含 `t` 引用的谓词 `t` 绑定 `0`（出生瞬时），
  与旧 gate 行为一致。
- **D6 stream `i` 语义**：假设 pdraw stream 发射器的 `i` 为全流序号（0..max-1），
  与 MOD tick 样本序一致；集成校验只覆盖 parse/expand。
- **D7 destroy**：近似为 `scale=0 + 透明`（不可见而非立即移除）。
- **D8 组语义**：生成命令的 group 实参被忽略（无运行组）；组变更命令无等价物。
- **D9 表达式缺省色**：RGBA 家族假设 `cr/cg/cb/alpha` 结构体缺省 1.0（白色），
  与 spawnTickParticle rgba 重载的 1,1,1,1 一致。
- **D10 贴图存在性**：非 minecraft 命名空间贴图引用按词法透传，存在性以集成校验为准。
- **D11 帧率积分（v1.3.4 已解决）**：~~frame 端速度积分乘 `dt * 20`（dt 单位为秒）~~ →
  胶片条实证：`dt` 为常量 1.0、frame 相位按渲染帧求值、`(pos - initial.pos)` 读取出生瞬时
  恒 0，旧模型帧率相关且量纲错误。第一版修正（tick 写 `velocity.x/y/z`）又被校验器拒绝——
  块版发射器 tick 写入目标仅 state 变量（`emitter-block.ts` L71）、frame 可写仅
  `pos/color/scale`（L21+L74；Kotlin `RecipeExpressions.kt` L123 同构），velocity 非块版
  写通道。最终模型：**块版** = state 增量累加 `cb_d<a>`（tick 每刻）+ frame 绝对位置写入
  `pos.<a> = initial.pos.<a> + cb_d<a>`（pd `doc/emitter-block.md` L17-21 orbit 例同模型，
  帧率无关）；**flat 形态 B** = `move` 写 `velocity.<a>`（合法，`applyWrites` L671-676）+
  引擎每 tick 积分（emission.ts L175-177 ≡ Kotlin integrate() L559-569）。实证门：
  ParticleViewer validate + filmstrip（§10.3）。
- **D12 透传函数集收窄**：`length/normalize/dot/cross/rotateY/rotateZ/lerp/
   cosh/sinh/tanh/trunc/log10` 移出透传集（web-only 函数或 Kotlin 成员-only 方法；
   移出后 `W-UNKNOWN-ID` 警告 + 原样输出，引擎侧仍可能报错，警告已预警）。
   `mix` 保留：Kotlin 支持裸 3 实参 `mix`（重写为 `lerp`），web `mix` 仅 2/4 实参——
   3 实参用法在 ParticleViewer（web 引擎）校验失败，fixture 避免。
- **D13 根 pos 写入未实证**：codegen 一律逐分量 `pos.<a> = pos.<a> + ...`
   （init/frame 双相位实证合法）；根 `pos = pos + vec(...)` 与 skill 风格根
   `pos = vec3(...)` 不采用。

## 12. 维护约定
- 本文档是 codegen 唯一真相：新增家族/修改模板/新增偏差 → 先改本文档（版本号 +1），
  再改代码，再重跑 §10.3 校验。
- 诊断 code 稳定：只增不改不复用；废弃 code 标注 deprecated 但不删除。
