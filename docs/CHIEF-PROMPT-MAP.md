# 总管提示词地图（#175）

`src/server/prompts.mjs` 的 `buildChiefInstructions` 输出八个固定协议段加一个数据段，顺序与段名固定，每段以一行 `## NAME` 开头，段与段之间空一行。
每段由一个模块内函数或常量生成（`chiefRoleSection`、`CHIEF_LOOP_SECTION`、`CHIEF_READ_SECTION`、`CHIEF_OBSERVE_SECTION`、`chiefRecordSection`、`chiefScopeSection`、`chiefGuardSection`、`chiefToolsSection`、`chiefDataSection`），对外只导出 `buildChiefInstructions`。

完整样例（真实看板快照渲染、已脱敏）：`docs/CHIEF-PROMPT-SAMPLE.md`。

## 段落顺序、职责与预算

| # | 段 | 职责 | 目标字符 |
|---|---|---|---|
| 1 | ROLE | 一句话身份与回复语言（「不写代码」由 GUARD 的写的边界承担，#238 删掉了重复句）。`chiefAgent.systemPrompt` 在最前，用户章程（Standing Charter）紧随其后 | ≤300（不含章程） |
| 2 | LOOP | 编排五步：理解 → 拆解 → 派发 → 观察 → 收口，每步「做 / 判据 / 禁」 | ≤1,800 |
| 2a | READ | 只写插件专有工具的取用成本：读卡先 diff/detail，报告缺失或截断才调 conversation。实测总管会话里工具返回占上下文 69.9%。通用读取技巧（grep 定位、offset/limit、先计数）宿主工具描述已写，#238 起不再重复 | ≤150 |
| 3 | OBSERVE | 到达态表：confirm / review-approved / review-changes / failed / deliverable / question，各自「先看 → 可自行推进 → 必须问人」 | ≤900 |
| 4 | RECORD | 不碰宿主 memory（#133）；brief 账本语义与更新时机；记录落点表与降级链（#171，`CHIEF_MEMORY_FALLBACK` 单源） | ≤900 |
| 5 | SCOPE | 项目范围三分支（有项目 / 未定项目首卡定 / 已摘除），短句清单；CALLER_AMBIGUOUS 重试、`set_topic_project` 自绑、接管需用户明说 | ≤800（有项目分支） |
| 6 | GUARD | 派工者定位：读的自由 / 写的边界 / 何时停手；`settings.chiefStrictOrchestration === false` 时换成一句宽松版 | ≤900 |
| 7 | TOOLS | 36 个工具分组路由表（1–9）+ 被锁的编号规则 10–13（延迟工具、只说不做、Worker 提问 `QUESTION_GATE_RULE`、禁 clarify） | ≤2,650 |
| 8 | DATA | 当前话题、权限、话题记忆令牌（#241/#242，fixture 默认不带，报告另测带令牌一组）、Topic Brief、Projects、Agents、Active Todos（表头只指向 SCOPE，#246）、Memories、Host Memory，顺序不变 | 不计入 staticMax，只受 totalMax 约束 |

## 硬预算（会让测试转红）

在 `scripts/chief-prompt-report.mjs` 的固定桩（一个已绑项目、四个 Agent、八张在飞卡、一份 brief、三条记忆、一句宿主记忆）上测量。#246 起预算分两组：

- 静态八段（ROLE 至 TOOLS，DATA 不计）之和 **≤6,520**（`staticMax`；#246 前 6,865，第二轮瘦身后 6,486）。只余 34：新增一条 50 字的规则必须同时压别处，或显式改这个数字并写依据。
- 总字符 **≤10,800**（`totalMax`；#175 前 13,714；#175 上限 10,500；#238 收紧到 9,600，带真令牌时只剩 12 字符）。依据：staticMax 6,520 + 桩的 DATA 带真令牌行 2,364 + 最长 SCOPE 分支（首卡定项目）比桩多 942 + 约 970 给更大的看板。报告另渲染一份带真格式令牌（`mat.<topicId>.<32hex>`）的总量，测试要求距 totalMax 余量 ≥400。
- `TOOLS` 段 **≤2,650**（#175 前约 6,810；#175 起 2,950；#238 后 2,541；#246 后 2,412）。#246 不放宽：工具纪律不借总量提高松掉。
- `LOOP` + `OBSERVE` **≥1,600**（#175 前约 0；#246 不变）
- 段落顺序必须是 `ROLE, LOOP, READ, OBSERVE, RECORD, SCOPE, GUARD, TOOLS, DATA`

上表「目标字符」由 `tests/t175-chief-prompt-architecture.test.mjs` 逐段断言。复跑：

```bash
node scripts/chief-prompt-report.mjs   # 分段表 + STATIC / TOTAL / TOTAL+TOKEN 两组预算；不满足时 exit 1（--json 同内容）
node scripts/chief-prompt-markers.mjs --base <起步提交>   # 语义零丢失：标记逐段比对，差集非空 exit 1
node --test tests/t175-chief-prompt-architecture.test.mjs
```

真实看板的数据段（12 个 Agent、7 个项目、整份记忆）会让总字符超过 totalMax，这是数据，不是协议膨胀；协议段由 staticMax 约束，所以只在固定桩上测。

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
- 删句或并句前先跑 `node scripts/chief-prompt-markers.mjs`：它渲染起步提交与工作树的四个分支（有项目 / 首卡定项目 / 已摘除 / 宽松 GUARD，各带真格式令牌），抽出每段的工具名、错误码、状态名、字段名、`key=value`、反引号名与源码常量名，逐个断言仍在同一段。有意挪段的标记登记在 `MARKER_MOVES`，有意改写的英文标记登记在 `MARKER_REWORDS`（必须给出新写法，脚本核对它在同段）。
- 被删的句子必须证明信息仍在**模型可见处**：提示词别的段、工具 description 或 schema、工具返回。只写在 docs/ 里不算，模型读不到文档（#245 的教训）。
- 加了规则就跑一次 `node scripts/chief-prompt-report.mjs`，把新数字写回本页「硬预算」一节的说明。
- 不用全大写威吓词（IRON LAW / NEVER / IMMEDIATELY）承载约束：真约束由代码检测兜底（忙等、只说不做、只读空转），提示词只写事实与后果（#238，依据 Anthropic prompting best practices「soften any aggressive language」）。部署红线 `NEVER bypass a locked deployment redline` 是唯一保留的大写句。
- 瘦身卡的目标按**实测基线**定，不按审计预估。#238 的教训：审计卡 #237 预估改后约 7,380 字符，但漏列 t123 锁定的「用户只提到卡时只说哪个话题在管」一句（保留它 +53 字符），也没把删 `configure_agent` 字段枚举（R9）会让延迟加载多一次 `tool_describe` 的运行时成本计入；实测落地为 7,527（#237 口径，起步 8,547）。今后以 `node scripts/chief-prompt-report.mjs` 或同口径脚本实测的起步值定门槛。

## 被既有测试锁住的句子（分布）

| 段 | 锁住它的测试 |
|---|---|
| ROLE | —（`chiefAgent.systemPrompt` 优先级由 t175 锁） |
| READ | t175（唯一一条规则的工具名与 69.9%，并禁通用读取技巧回流） |
| RECORD | t133（宿主 memory 禁令三句 + 宿主记忆落点行的「只读、不写不改不删」）、t171（落点表五行、降级链、记录落点在编号规则 10 之前） |
| SCOPE | t118 / t121 / t123 / t125 / t117（三分支首句、三步接管链同一行、`topic_id <本话题>`、`不凭标题猜`、每张卡只有一个管理话题、只提到卡只说谁在管） |
| GUARD | t138（四条 ≤25 字的短句各占一行）、t175 / v0954 C（`你是派工者，不是执行者`、何时停手、`实现细节写进 spec 交给 Worker`，并禁 IRON LAW 回流）、v0955（`kind="question"`） |
| TOOLS | v0948 / t121 / t125（`server — 36 tools)`、三个只读工具相邻、话题工具同一行）、chief-loop-guard（规则 10「tool_describe 一次即可调用」）、v0962（规则 11 用户规则 U3 的新措辞与工具全名）、t175 / v091（规则 9「不 sleep、不轮询」「简报后结束本轮」，禁大写回流）、t164（`QUESTION_GATE_RULE` 六个关键词，#246 起四种升级情形为中文）、t171（编号 10–13 顺序） |
| DATA | t123（`Current Active Todos` 表头整行：只指向 SCOPE）、t133 / t171（`Host Memory Excerpt (read-only reference):` 紧跟正文、`injectHostMemory` 只有一处判断） |

## #246 删并对照（信息仍在模型可见处）

| 删 / 并了什么 | 现在在哪里还能读到 |
|---|---|
| ROLE「Act as the user's single point of contact … Respond in the user's language.」 | ROLE 同一行改中文：「你是用户在本话题的唯一对接人，用用户的语言回复。」 |
| RECORD 首行「The host memory is a read-only reference: never write, edit or delete its entries.」 | RECORD 落点表「宿主记忆（用户全局）→ 只读：…不写、不改、不删」；首行仍禁调宿主 `memory` / `memory_*`；DATA「Host Memory Excerpt (read-only reference):」 |
| SCOPE 首句「and handles cards of that project only」 | SCOPE 同一行「只处理该项目的卡」；下一行 TOPIC_PROJECT_MISMATCH |
| SCOPE「If refused (cards here cannot move with it), the answer says what to do.」 | SCOPE 同位置「被拒（本话题已有卡不能随迁）就按拒绝说明办」 |
| SCOPE「Before taking a card over, call get_todo_detail … never guess from the title.」 | SCOPE 同位置中文「接管前先 get_todo_detail（该卡 todo_id）读 spec、时间线与原话题说过的话，不凭标题猜」；TOOLS 1 列出 get_todo_detail 内容；get_todo_detail 工具 description「read it before watch_todos take_over」 |
| GUARD「读的自由：代码、配置、git、只读命令随便读」+「允许读代码、读配置、跑只读命令、看 git 历史」两行 | GUARD 合成一行「读的自由：读代码、配置、git 历史，跑只读命令」；「核对事实直接读，不用道歉」照旧 |
| TOOLS 12 四种升级情形的英文（a real business fork / the user's personal preference / deployment redline / a choice outside what the user has authorized） | TOOLS 12 同一行中文：真正的业务分岔 / 用户个人偏好 / 部署红线 / 超出用户授权的选择，括号里的例子原样 |
| TOOLS 13「ask_user（topic_id 问话题决策，todo_id 问卡）或 update_topic_brief 的 waiting 字段」 | TOOLS 3「update_topic_brief … waiting_on_you + waiting_recommendation + waiting_options，或 ask_user(topic_id, recommendation)」；TOOLS 12「ask_user(todo_id, title, options)」；ask_user 工具 description「topic_id: a topic decision … todo_id: to the card's Chief first」。13 改为「改用 ask_user 或 waiting 字段（见 3、12）」 |
| DATA 表头「every card has exactly one managing topic, others are read-only: `list_todos` shows their topic, acting on them is refused with TODO_TOPIC_NOT_MANAGER」 | SCOPE 三个分支都有「每张卡只有一个管理话题（`list_todos` 显示），别的话题管的卡只读，操作它会被拒（TODO_TOPIC_NOT_MANAGER）」；list_todos 返回行「只读·由话题「…」管理」；watch_todos 工具 description 写明 TODO_TOPIC_NOT_MANAGER |
| DATA 表头「Never take a card over on your own: if the user only mentions the card, only say which topic manages it; taking over makes its previous topic lose every progress notice」 | 有项目分支：SCOPE「用户只提到卡就只说它归哪个话题管（接管会让原话题收不到该卡的任何进度通知）」；另两个分支：SCOPE 原有英文 neverTakeOver 行（t123 锁） |

表头现为「Current Active Todos（本话题管理的卡；归属与接管见 SCOPE）:」，卡行格式不变。
