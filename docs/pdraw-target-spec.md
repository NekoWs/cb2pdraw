# cb2pdraw 代码生成规格

版本 1.4.0。目标引擎为支持统一公式命名空间、条件组合采样和原生发光模式的 ParticleDrawing。开发时以本地 ParticleDrawing 源码为准，用 ParticleViewer 核验命令与预览。两份参考仓库保持只读。涉及代码生成的行为先更新本规格，再修改编译器并重跑集成校验。

## 输入与入口

- CLI、网页和库复用 `transpileDetailed(input, options)`。`transpile()` 返回同一份可读输出。网页单行导出只折叠续行、去注释和前导斜杠。
- 输入按行解析，可选前导斜杠，空行忽略。保留注释以及既有 `pdraw`、`execute` 命令。legacy 输入的续行仍会报告 `W-CONT`。
- 支持两种命令根 `particleex` 与 `particlex`。家族名忽略大小写及连字符。解析先生成结构化单元，命令从单元重新生成。
- 表达式可用单双引号；双引号支持转义。有限数值和坐标在解析阶段验证。坐标支持绝对、相对和成组的本地坐标，原样传入目标引擎。
- 尾部 `null` 用作空表达式或无分组标记。条件命令的 `null` 放行全网格。
- 每个 legacy 拟转换单元保留源行号与原命令注释。诊断采用稳定代码并汇总到结构化结果。多组删除产生多条目标命令，计数反映实际命令条数。

| 家族 | 输入 |
| --- | --- |
| `normal` | 粒子、坐标、RGBA、速度、散布、可选总数和寿命、可选运动程序/步长/组 |
| `conditional` | 粒子、坐标、RGBA、速度、网格半径、条件程序、可选步长和寿命、可选运动程序/步长/组 |
| `parameter` 与 `polarparameter` | 粒子、坐标、RGBA 和速度、参数起止、位置程序、可选步长和寿命、可选运动程序/步长/组 |
| `rgba*` 参数族 | 原生头部使用速度，位置程序还可写 RGBA。兼容既有颜色头部写法 |
| `*tick*parameter` | 在参数步长后增加每刻样本数，缺省为 10 |
| `group remove` | 组名，无条件或显式 `null`。允许带齐全坐标的 `null` 写法 |

参数族只选择能完整读取起止值和表达式的头部布局。有竞争时优先带引号或非数字的表达式实参，其次选择原生家族布局，再兼容仅颜色、仅速度或省略头部。自定义资源、带表达式的组删除、组变更及其他未识别的家族生成诊断注释。

## 采样与发射

普通命令用 `sample count`，将非零散布降为按样本及轴分盐的 Box–Muller 高斯偏移。参数命令优先用 `sample range`，以 `sample.u` 作为位置程序的 legacy `t`；若裁剪后的浮点端点无法稳定表达所需计数，则用 `sample count` 和显式索引公式。位置程序中的裸 `u` 是归一化进度。笛卡尔位置映射到 `pos.x/y/z`；极坐标按 `dis * (cos(s2)*cos(s1), sin(s2), cos(s2)*sin(s1))` 还原。无位移轴省略。

优化模式将没有速度、运动程序、分组和跨样本状态的 `parameter` 与 `polarparameter` 转成 `compose draw curve … render points samples`。组合采样沿用原候选数，以 `起点 + 样本索引 × 步长` 还原 `t`。常量和简单采样别名直接内联，仍被坐标读取的复杂中间计算保留为 `let`。需要无限寿命或读取粒子运行时数据的位置程序继续使用发射器。

极坐标曲线使用 ParticleDrawing 的坐标函数。仰角 `s2` 可确定为零时生成 `polar(dis, s1)`，其余生成 `spherical(dis, s1, s2)`。`s1` 为从 +X 朝 +Z 的方位角，`s2` 为从 XZ 平面朝 +Y 的仰角，单位均为弧度。

条件网格使用共享正步长、局部边界及 ParticleDrawing 原生候选顺序。可静态求值、没有速度或运动程序、没有分组、有限寿命且候选数在 1,048,576 以内的条件命令使用 `compose draw grid … where`。其他条件使用 `sample grid … filter`，出生阶段写入后才筛选。条件程序按顺序执行局部赋值，最终结果为真或非零时保留当前点。

普通与非跨刻参数命令保留单刻发射意图，总数以 1,048,576 为上限。跨刻参数用 `rate <cpt> max all burst instanced` 单轮遍历，最后一批按剩余样本数收尾。跨刻参数与程序化网格支持最多 2,147,483,647 个候选；每刻发射预算最多 1,048,576。单刻意图的网格超出预算时按刻分批，并报告 `I-BURST-BATCHED`。超过样本数会产生裁剪或跳过诊断。候选大于 8,192 时报告 `W-GRIDBIG`。ParticleViewer 对每刻出生数有自己的预览预算，密集效果的预览批次可以不同。

优化模式在无法观察样本身份时保留原有格点并裁剪空层。满足形状和数值条件的窄曲面可改用单层候选。发射器计算每列最接近高度公式的原始离散 Y 值，随后用原条件过滤。优化仅在不跨 ParticleDrawing 批次或可保持组合采样的情况下启用。随机、样本索引、样本数、进度及无法确定依赖的程序保留网格。默认 faithful 模式保留完整候选网格。

## 公式与粒子阶段

- legacy `&` / `|` 映射为短路布尔运算。数值上下文里的布尔结果为 0 或 1。幂用 `pow`，`%` 是带符号余数。函数及重载按引擎共同支持的参数数量校验，可等价转换的旧函数使用共同实现。无法解析或转换的标识符、标量上下文中的元组等报告诊断。
- 赋值按原顺序链接，元组右侧在提交本条赋值前读取快照。旧模组记录字段的写入可被后续语句读取，记录本身不会生成粒子运动。需要复用的中间值有独立生成名称，未被最终输出读取的声明省略。
- `spawn` 写原精度初始 RGBA、出生位置和无运动程序时的初速度。`move` 使用粒子的当前局部位置、速度与颜色，初始位置从 `initial.pos` 读取。速度交给 ParticleDrawing 每刻积分。颜色通道约束在 0 到 1。
- 运动的 `t` 从每颗粒子第一次移动开始，在 0 起按运动步长递增。分数步长和会跨刻读取的变量使用 `with state`；运动程序从粒子自己的状态取值。`destroy` 交给 `kill` 并跳过出生时检查，在首次满足的运动刻真正删除。
- `random()` 按文件 seed、调用出现次序和样本索引种子化。运动随机还随该粒子的刻序变化。相同输入和 seed 产生相同输出。
- `life -1` 使用原生无限寿命。省略寿命或指定 0 时用目标默认寿命并报告 `W-AGE0`。有限寿命上限为 1,000,000。
- 参数和条件程序在旧模组里可能沿用上一采样点的表达式记录。跨样本读取当前用逐点默认值，并报告 `W-SAMPLE-STATE`。采样用 `起点 + 序号 × 步长`，旧模组逐次加步长产生的累计浮点误差可能改变临界端点。原版粒子各自的物理、默认寿命、粒子选项与贴图行为仍可能与转换结果不同。

## 外观与分组

普通资源名映射为 `particle:minecraft:<id>`；名称空间资源以 `particle:<namespace>:<path>` 引用。非原版名称空间会提示确认资源；非法名称回退到内置 `soft_dot`。使用透明颜色通道与 `glow none`。

分组按 ExParticle 的竖线规则拆分并去重，尾部空项丢弃。普通组名保留在 `cb_legacy_id_` 前缀下，其余组名用 `cb_legacy_hex_` 和 UTF-16 十六进制表示。目标名称超过 64 字符时报告 `W-GROUP`。旧 ColorBlock 版本中未转义竖线的拆分行为按现代 ExParticle 的预期规则处理。生成的 `emitter remove_selected group … where true` 移除已出生的成员，仍允许未来批次生成。ParticleDrawing 按维度查询活跃的发射器分组。

## 诊断与验证

`src/core/diagnostics.ts` 保存完整的稳定代码清单，代码只增不复用。`W-AGEINF`、`W-DESTROY`、`W-PARTICLE-STATE` 和 `W-GATED` 原有情形已经有原生实现，对应代码保留。`W-LIFECLAMP` 表示有限寿命被截断，`W-SAMPLE-STATE` 表示未复现旧模组的跨样本内存，`I-BURST-BATCHED` 表示原本一次完成的候选遍历被分到多刻。

运行 `npm test`、`npm run typecheck:web` 和 `npm run build`。将 `fixtures/sample.mcfunction`、网页预设和新增回归用例按两种模式编译。每份可读结果和去续行结果都用 ParticleViewer 的 `tools/render.ts --validate-only --command-file <文件>` 通过校验。涉及出生、运动、移除或网格裁剪的变更还应核对实际帧的粒子数量、位置与颜色。

目标行为对应 ParticleDrawing 的 `doc/composed-drawing.md`、`doc/particle-commands.md`、`doc/command-v2-design.md`、`ParticleSampling.kt` 及 `RecipeRuntime.kt`。旧命令行为以 ExParticle 的 `ParameterCommand`、`ParticleUtil`、`GroupUtil` 和 `CodeGen` 为参考。
