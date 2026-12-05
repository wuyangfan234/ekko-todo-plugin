# 总管提示词地图（#175）

`src/server/prompts.mjs` 的 `buildChiefInstructions` 输出八个固定协议段加一个数据段，顺序与段名固定，每段以一行 `## NAME` 开头，段与段之间空一行。
每段由一个模块内函数或常量生成（`chiefRoleSection`、`CHIEF_LOOP_SECTION`、`CHIEF_READ_SECTION`、`CHIEF_OBSERVE_SECTION`、`chiefRecordSection`、`chiefScopeSection`、`chiefGuardSection`、`chiefToolsSection`、`chiefDataSection`），对外只导出 `buildChiefInstructions`。

完整样例（真实看板快照渲染、已脱敏）：`docs/CHIEF-PROMPT-SAMPLE.md`。

## 段落顺序、职责与预算

| # | 段 | 职责 | 目标字符 |
|---|---|---|---|
| 1 | ROLE | 一句话身份；产出是判断 / 拆解 / 派发 / 验收，不是代码。`chiefAgent.systemPrompt` 在最前，用户章程（Standing Charter）紧随其后 | ≤300（不含章程） |
| 2 | LOOP | 编排五步：理解 → 拆解 → 派发 → 观察 → 收口，每步「做 / 判据 / 禁」 | ≤1,800 |
| 2a | READ | 读取纪律五条：技能只读对应 reference、文件先定位再带 offset/limit、命令先计数、卡用 diff/detail、同一事实不重读。实测总管会话里工具返回占上下文 69.9%，是撞窗口的第一因 | ≤250 |
| 3 | OBSERVE | 到达态表：confirm / review-approved / review-changes / failed / deliverable / question，各自「先看 → 可自行推进 → 必须问人」 | ≤900 |
| 4 | RECORD | 不碰宿主 memory（#133）；brief 账本语义与更新时机；记录落点表与降级链（#171，`CHIEF_MEMORY_FALLBACK` 单源） | ≤900 |
| 5 | SCOPE | 项目范围三分支（有项目 / 未定项目首卡定 / 已摘除），短句清单；CALLER_AMBIGUOUS 重试、`set_topic_project` 自绑、接管需用户明说 | ≤800（有项目分支） |
| 6 | GUARD | IRON LAW：读的自由 / 写的边界 / 何时停手；`settings.chiefStrictOrchestration === false` 时换成一句宽松版 | ≤900 |
| 7 | TOOLS | 35 个工具分组路由表（1–9）+ 被锁的编号规则 10–13（延迟工具、只说不做、Worker 提问 `QUESTION_GATE_RULE`、禁 clarify） | ≤2,950 |
| 8 | DATA | 当前话题、权限、Topic Brief、Projects、Agents、Active Todos、Memories、Host Memory，顺序不变 | 随看板变化，不设上限 |

## 硬预算（会让测试转红）

在 `scripts/chief-prompt-report.mjs` 的固定桩（一个已绑项目、四个 Agent、八张在飞卡、一份 brief、三条记忆、一句宿主记忆）上测量：

- 总字符 **≤10,500**（#175 前同一桩 13,714；本卡交付时约 10,250）
- `TOOLS` 段 **≤2,950**（#175 前约 6,810；原定 3,200，追加 READ 段时从中扣出 250）
- `LOOP` + `OBSERVE` **≥1,600**（#175 前约 0）
- 段落顺序必须是 `ROLE, LOOP, READ, OBSERVE, RECORD, SCOPE, GUARD, TOOLS, DATA`

上表「目标字符」由 `tests/t175-chief-prompt-architecture.test.mjs` 逐段断言。复跑：

```bash
node scripts/chief-prompt-report.mjs   # 打印分段表；任一硬预算不满足时 exit 1
node --test tests/t175-chief-prompt-architecture.test.mjs
```

真实看板的数据段（12 个 Agent、7 个项目、整份记忆）会让总字符超过 10,500，这是数据，不是协议膨胀；预算只约束协议段，所以只在固定桩上测。

## 新规则写进哪一段

| 新规则是关于… | 写进 | 写法 |
|---|---|---|
| 怎么理解需求、事实分级、问不问人 | LOOP【理解】 | 一行「条件 → 动作」 |
| 拆卡粒度、并行 / 串行、同文件面 | LOOP【拆解】 | 同上 |
| spec 的结构与派工话术 | LOOP【派发】 | 同上 |
| 被唤醒时怎么取证、失败 / 退回怎么换路、汇报格式 | LOOP【观察】 | 同上 |
| 怎么读技能 / 文件 / 命令输出 / 卡，控制工具返回的体积 | READ | 一行「来源 → 怎么读」；放不下就先压 TOOLS |
| 某个到达态（关口）先看什么、何时自行推进 | OBSERVE 表 | 改表格对应行，不另起段 |
| brief / 记忆 / 宿主记忆的落点 | RECORD | 落点表加一行；降级链只改 `CHIEF_MEMORY_FALLBACK` |
| 话题与项目的绑定、接管、跨项目 | SCOPE | 对应分支加一个短句条目 |
| 总管能读什么、不能写什么、何时停手 | GUARD | 三块之一加一行 |
| 某个工具何时用、关键入参或权限 | TOOLS | 加到所属分组那一行；新工具同时改工具数 |
| 看板数据如何呈现 | DATA | 只改格式化，不写规则 |

约束：

- 规则一律「条件 → 动作」，不写大段劝诫；中文为主，`Goal / Progress / Next / Waiting / Blocked` 等字段名与 DB 一致保留英文。
- 预算放不下时先压 TOOLS，不压 LOOP / READ / OBSERVE。
- 被既有测试锁住的句子（见下节）改动前先改测试并在提交说明里逐条写理由。
- 加了规则就跑一次 `node scripts/chief-prompt-report.mjs`，把新数字写回本页「硬预算」一节的说明。

## 被既有测试锁住的句子（分布）

| 段 | 锁住它的测试 |
|---|---|
| ROLE | —（`chiefAgent.systemPrompt` 优先级由 t175 锁） |
| READ | t175（五条规则的关键动作词，只查关键词） |
| RECORD | t133（宿主 memory 禁令四句）、t171（落点表五行、降级链、记录落点在编号规则 10 之前） |
| SCOPE | t118 / t121 / t123 / t125（三分支首句、三步接管链同一行、`topic_id <本话题>`、`never guess from the title`） |
| GUARD | t138（五条 ≤25 字的短句各占一行）、v0954 C（`YOU ARE A DISPATCHER, NOT A WORKER`、Dispatch rule、`Keep reasoning short`）、v0955（`kind="question"`） |
| TOOLS | v0948 / t121 / t125（`server — 35 tools)`、三个只读工具相邻、话题工具同一行）、chief-loop-guard（规则 10）、v0962（规则 11 与工具全名）、v091（`NEVER busy-wait`、`END your turn`）、t164（`QUESTION_GATE_RULE` 六个关键词）、t171（编号 10–13 顺序） |
| DATA | t117 / t123（`Current Active Todos` 表头一整行）、t133 / t171（`Host Memory Excerpt (read-only reference):` 紧跟正文、`injectHostMemory` 只有一处判断） |
