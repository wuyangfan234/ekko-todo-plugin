# 无限模式机制总览（#244）

本文是 #235–#243 这批机制的总入口：技能、记忆三态、令牌与身份、晋级、提示词预算，以及怎么回滚。每一层只写「是什么 / 怎么用 / 何时失效或回滚」，权威细节在各节末尾指向的文件与章节里，两边冲突时以那些文件和代码为准，并回来改本文。

「无限模式」不是一个可选的模式：它是 auto 的升级，没有模式开关（见「六、回滚与开关」）。

行号是在提交 d3920d2（#243 合入后的 main）上用 `grep -n` 实测的，代码改动后会漂移，以符号名为准。`tests/t244-infinite-mode-doc.test.mjs` 检查本文提到的每个 `docs/…md`、`src/…mjs`、`scripts/…mjs`、`tests/…mjs` 路径都存在，并检查末尾「引用索引」表里每个符号仍出现在它所标的文件里。

## 一、技能层

**是什么。** 技能是工作树里的 `.agents/skills/<dir>/SKILL.md`（frontmatter 含 `name:` 与 `description:`）。技能属于项目代码，没有全局层：要在别的项目用，只能在那个项目里再提交一份。

**怎么用。**

- 写：worker 提示词的 Execution Rules 固定带一条 `SKILL_WRITE_RULE`（`src/server/prompts.mjs:391`，由 `buildWorkerPrompt` 在 `src/server/prompts.mjs:464` 放入）。要点：值得复用的能力写成技能；本工作树里写好的技能本卡立即可用；本卡有提交时技能随同提交、与其他改动一起审查；纯文本卡不为技能单独提交。
- 读：每次派工时 `listWorktreeSkills`（`src/server/orchestrator.mjs:153`）只读每个 SKILL.md 前 4 KB 的 frontmatter（不读正文，跳过越出工作树的路径），`formatSkillIndex`（`src/server/prompts.mjs:393`）把它渲染成索引，上限 `SKILL_INDEX_MAX_CHARS` = 1600 字符（`src/server/prompts.mjs:386`）。worker 要用某个技能时自己用读文件工具读全文。
- 进 main：技能随卡提交，卡合并时就进了默认分支，此后该项目每个新工作树的技能索引里都有它。合并这一步没有单独的技能闸门（理由见 docs/CAPABILITY-PROMOTION.md「为什么技能 ①→② 不加闸门」），但从 #243 起不再是静默的：
  - 合并成功后，`mergeBuild` 比较合并前后的分支头（`readBranchTip` / `skillsChangedBetween`，`src/server/skill-ledger.mjs`），有新增或修改的技能目录时在卡时间线写一行 `本卡带入 N 个技能进 <branch>：…`（`skillsMergedTimelineText`）。
  - 总管随时可用 `get_system_config` 的 `data.teamSkills` 列出各项目默认分支上的技能与来源卡号（`listTeamSkills`，`src/server/skill-ledger.mjs:109`）。

**何时失效或回滚。** 没提交的技能随工作树清理而消失，不会进 main。已进 main 的技能，撤回就是再开一张卡删掉该目录并合并；没有自动淘汰或过期。读 git 失败时时间线不写那一行，合并照常完成。

权威细节：docs/CONTRACTS.md「Capability promotion gate (#243)」的 Skills 段；docs/CAPABILITY-PROMOTION.md 第二、四节。测试：`tests/worker-skill-index.test.mjs`、`tests/t243-capability-promotion.test.mjs`。

## 二、记忆层：三域 × 三态

**是什么。** 每条记忆有一个域（`scope`）和一个审核状态（`status`）。

| 域 | 注入到哪里 | 谁能写 |
| --- | --- | --- |
| `chief`（全局） | 每一个话题的总管提示词 | 只有总管 |
| `project` | 该项目卡的 worker / 审查提示词，以及该项目话题的总管提示词 | 总管直接写（`approved`）；worker 只能写本卡项目的 `pending` |
| `agent` | 该 Agent 作为执行者或审查者时的提示词（总管的 Agent 记忆进总管提示词） | 只有总管 |

| 状态 | 含义 | 进提示词 |
| --- | --- | --- |
| `approved` | 已审（老数据与总管写的条目默认就是它） | 是（且 `enabled`） |
| `pending` | worker 写的待审条目 | 否 |
| `rejected` | 总管驳回，原文保留不删 | 否 |

**怎么用。**

- 注入口径：`db.listMemories` 带 `onlyEnabled` 时只取 `enabled = 1 AND status = 'approved'`（`src/server/db.mjs:1766`）；`collectRelevantMemories`（`src/server/orchestrator.mjs:3044`）按「总管带 `chief`、本话题项目的 `project`（含无项目 id 的）、本 Agent 的 `agent`」挑条目。所以一条项目记忆只在它的项目里可见，换到别的项目的话题就看不到。
- 索引化：提示词里只放索引（id、标题、最多 80 字摘要、`（共 N 字）`），由 `formatMemoryIndex`（`src/server/prompts.mjs:18`）渲染；要全文时调只读工具 `get_memory`。单条记忆上限仍是 4000 字。
- worker 写入：`manage_memory` 的 worker 分支只接受 `scope=project`、`scope_id` 为本卡项目，写成 `pending`、`source: 'worker'`（拒绝码 `MEMORY_SCOPE_DENIED` / `MEMORY_PROJECT_DENIED`，`src/server/mcp-tools.mjs:1572`）；worker 不能 delete / approve / reject（`MEMORY_ACTION_DENIED`），审查会话完全不能写（`MEMORY_CALLER_DENIED`）。
- 总管操作：`manage_memory` 的 `upsert` / `delete` / `approve` / `reject`，以及 `rotate_token`（第三层）、`promote`（第四层）。

**何时失效或回滚。** 停用（`enabled=false`）或删除即不再注入；`rejected` 永不注入。Agent 级开关：总管 Agent 的 `memoryEnabled === false` 时总管提示词不带记忆块（`src/server/prompts.mjs:305`），执行 / 审查 Agent 的 `memoryEnabled` 为假时派工不收集记忆（`src/server/orchestrator.mjs:6821`、`src/server/orchestrator.mjs:7114`）。worker 的 `pending` 条目由本卡审批闭环收口（#239）：审查提示词列出本卡待审条目（`formatPendingMemoryBlock`），审查者每条写一行 `MEMORY: approve <id>` 或 `MEMORY: reject <id>`（只写文本行，不调 manage_memory，审查令牌只读），结算时 `parseMemoryVerdicts` 读取并立即改状态（同一条回复内同一 id 多行以最后一行为准，跨回复以首次生效为准；缺 id、id 不存在、不属于本卡、已是终态一律不改）；未判的条目在 `mergeBuild` 或 `complete_todo` 成功时转 `approved`，卡关闭、删除、`cancel_build discard=true`、审查运行失败超过自动重派上限时转 `rejected`（行保留）；普通停止保持 `pending`。总管仍可随时手动 `approve` / `reject`，总管提示词 RECORD 段要求每轮醒来先处理待审记忆。

权威细节：docs/CONTRACTS.md「Memory index, worker write gate and review state (#236)」；docs/FIELD_REFERENCE.md「记忆 memories 的审核状态、索引注入与 worker 写入闸门（#236）」。测试：`tests/memory-scope-and-index.test.mjs`。

## 三、身份与令牌层

**是什么。** 记忆工具（`list_memories`、`get_memory`、`manage_memory`、`get_system_config` 的 `data.memories`）要知道「谁在调」。宿主只给它自己拼的 MCP 表注入 run token；Hermes 会话的 ekko-todo MCP 来自 `~/.hermes/config.yaml` 的静态条目，没有 run token，插件拿不到 `run.identity.sessionId`。所以在真实宿主上，记忆令牌是唯一的身份证据。调用方自报的 `caller_topic_id` / `scope_id` 不算证据。

判定顺序（`memoryCaller`，`src/server/mcp-tools.mjs:1343`，先命中者定）：

1. 有 `run.identity.sessionId`：话题的总管会话 → 总管；卡的审查会话 → 审查；卡的构建会话 → worker；其他 → `MEMORY_CALLER_UNKNOWN`。此时传来的 `memory_token` 被忽略。
2. 没有会话 id、带 `memory_token`：

| 令牌 | 形态 | 权限 | 有效条件 | 何时失效 |
| --- | --- | --- | --- | --- |
| 总管令牌 | `mat.<topicId>.<32 hex>` | 总管全部记忆权限 | 话题存在、未归档 | 按话题稳定（#242），新回合不换；`manage_memory` `rotate_token`、出现在 worker / 审查提示词里（泄露）、话题归档或删除时作废，下次总管起跑或唤醒铸新的 |
| 构建令牌 | `mct.<todoId>.<32 hex>` | worker 权限，仅本卡 | 卡处于 `building` | 卡离开 `building`、下一轮派工、删卡 |
| 审查令牌 | `mrt.<todoId>.<32 hex>` | 本卡只读 | 卡处于 `reviewing` | 卡离开 `reviewing`、下一次审查、删卡 |

   令牌不成立（伪造、别的卡、被新一轮替换、主体已不在运行、别的账号）时，不论哪种原因都回同一个令牌无效码（码名见 docs/FIELD_REFERENCE.md「记忆令牌（#241）」）。
3. 两样都没有 → 未验证，fail-closed：`manage_memory` 一律拒绝 `MEMORY_CALLER_UNVERIFIED`；`list_memories` / `get_system_config` 读降级（不列全局记忆和非 `approved` 条目，回复注明省略了几条，不报错）；`get_memory` 读全局记忆被拒，读已批准的项目 / Agent 记忆照常。

**怎么用。**

- 铸造与下发：`db.issueMemoryToken`（`src/server/db.mjs:2406`）。总管令牌写在总管 instructions 的 DATA 段一行（`chiefMemoryTokenLine`，`src/server/prompts.mjs:225`），直接唤醒时追加在唤醒提示末尾，上下文轮换时写进携带包（`buildChiefCarryPack`）。构建 / 审查令牌由 `armCardPrompt`（`src/server/prompts.mjs:234`）追加在本轮提示最后一行。
- 校验：`db.verifyMemoryToken` 用 sha256 常数时间比较；构建 / 审查行只存哈希，总管行另存明文以便重复下发（#242）。
- 防泄露：发往 worker / 审查会话的每段提示先经 `redactMemoryTokens`（`src/server/memory-token.mjs:26`）把令牌换成 `[已撤下的记忆令牌]`；其中的总管令牌当即作废，卡时间线记一行（不含令牌）。
- 用户直打的回合：不经插件，没有 instructions 也没有唤醒，所以没有新令牌。总管用会话里最近出现的那枚总管令牌；#242 起它在后续起跑后仍有效。
- 写进文档、spec、提交或测试的令牌一律用占位形态 `mat.<topicId>.<32 hex>`，不写真实值。

**何时失效或回滚。** 疑似泄露时总管调 `manage_memory` `action: "rotate_token"`（回复不带新令牌，`data.nextDelivery: 'next_chief_launch'`）；卡令牌靠结束或重派本轮。已知盲区（docs/CONTRACTS.md「#242 Chief memory token: stable per topic」的 Not covered）：插件只为一次普通起跑建的会话、从没被唤醒或轮换过，如果宿主不把 instructions 留在会话历史里，之后用户直打的回合看不到令牌，记忆写入会被拒（`MEMORY_CALLER_UNVERIFIED`），不会被放行。等宿主给 Hermes 的 MCP 条目注入 run token 后，第 1 级判定生效，令牌仍作为第 2 级保留，本层无需改动。

权威细节：docs/CONTRACTS.md「Memory capability tokens: the gate holds without a host session id (#241)」及其下「#242 Chief memory token: stable per topic」「合入后真实宿主验证清单」；docs/FIELD_REFERENCE.md「记忆令牌（#241）」。测试：`tests/t241-memory-token-gate.test.mjs`、`tests/t242-chief-token-stable.test.mjs`。

## 四、晋级层：卡内 → 项目级 → 全局

**是什么。** 硬原则：任何进入全局层的东西，必须有一次可审计的显式动作，并留下一条可见记录（谁、何时、从哪张卡、什么理由）。没有影子期、试运行期或自动晋升。

| 晋升 | 触发 | 记录 |
| --- | --- | --- |
| 技能：卡内 → 项目（main） | 卡合并（`merge_build` / 看板合并），不加新闸门 | 卡时间线「本卡带入 N 个技能进 …」；`get_system_config` `data.teamSkills` |
| 记忆：`pending` → 项目 `approved` | 总管 `manage_memory` `approve` | `status` 变 `approved`，`sourceTodoId` 指向来源卡 |
| 记忆：项目 → 全局 `chief` | 只有总管：`manage_memory` `action: "promote"` + 必填 `reason`（1–200 字） | 新全局行带 `promotedFrom` / `promoteReason` / `promotedBy` / `promotedAt`；总管话题一条系统消息；来源卡时间线同一行 |

**怎么用。** `promote` 的源必须是 `scope='project'` 且 `approved`；pending 不能跳级直升全局；原项目记忆保留不变；重复晋升被拒（`MEMORY_ALREADY_PROMOTED`）。实现：`manage_memory` 的 promote 分支（`src/server/mcp-tools.mjs:1529`）与 `db.promoteMemory`（`src/server/db.mjs:1861`，同一事务内查重与插入）。

**何时失效或回滚。** 撤回全局记忆 = 删除那条全局行，项目记忆不受影响；没有自动降级。撤回技能 = 删目录的卡。#243 已合入 main（d3920d2）；审查判定驱动的记忆转正（#239）与界面展示（#240）尚未落地。

权威细节：docs/CAPABILITY-PROMOTION.md（设计、晋升矩阵、刻意不做的清单）；docs/CONTRACTS.md「Capability promotion gate (#243)」；docs/FIELD_REFERENCE.md「记忆晋升 promote 与团队级技能列举（#243）」。测试：`tests/t243-capability-promotion.test.mjs`。

## 五、提示词预算层

| 位置 | 预算 | 出处 |
| --- | --- | --- |
| 总管 instructions 总长 | #246 起两组硬上限：静态八段之和 `CHIEF_HARD_BUDGETS.staticMax` = 6520（DATA 不计），总长 `totalMax` = 10800；TOOLS 段 ≤2650；LOOP+OBSERVE ≥1600 | `scripts/chief-prompt-report.mjs` 的 `CHIEF_HARD_BUDGETS` |
| 总管 instructions 实测 | fixture 渲染 STATIC 6486、TOTAL 8685，带真格式话题令牌 8858（#246，`node scripts/chief-prompt-report.mjs`）；DATA 段随看板变化 | docs/CHIEF-PROMPT-MAP.md |
| 记忆索引 | 默认 3200 字符（`formatMemoryIndex`）；总管 instructions 与携带包 3600；worker 1800；审查 1200 | `src/server/prompts.mjs:18`、`:316`、`:357`、`:440`、`:629` |
| 技能索引 | 1600 字符 | `src/server/prompts.mjs:386` |
| AGENTS.md / CLAUDE.md | 审查提示词内嵌全文，上限 2400 字符，超出截断并注明；`inspect_project_repo` 给总管 1600 字符；worker 提示词自 #235 起只给路径与字数的指针，不内嵌正文 | `src/server/orchestrator.mjs:108`、`:2649`、`:130` |

**怎么用。** 改总管提示词后跑 `node scripts/chief-prompt-report.mjs`，超限即失败；同时按 docs/CHIEF-PROMPT-MAP.md 更新段落表。AGENTS.md 要保持在 2400 字符内（本仓约定 ≤1500 字节），否则审查者只看到被截断的前半段。

**何时失效或回滚。** 预算是常量，没有配置开关；放宽需要改代码并在 docs/CHIEF-PROMPT-MAP.md 写明理由。

## 六、回滚与开关

本批机制（#235 技能索引、#236 记忆三态与写入闸门、#241 记忆令牌、#242 稳定令牌、#243 晋级）**没有模式开关**，`plugin.json` 的 `configSchema` 里也没有任何控制它们的布尔项（d3920d2 实测：configSchema 现有的布尔项都属于别的机制，如 `deferRunEnd`、`refusedToolLoopStop`、`testGateAutoFix`、`retentionEnabled`）。回滚靠 `git revert` 对应合并提交并重载插件：

| 机制 | 回滚后的数据行为 |
| --- | --- |
| #236 记忆三态 | `memories.status` / `source_todo_id` 列留着不用；回滚后 pending / rejected 行会被当成普通记忆注入，回滚前先处理掉 |
| #241 记忆令牌 | `memory_tokens` 表留着不用；回滚后无会话 id 的调用重新被当成总管放行（即 #241 修掉的洞重新打开） |
| #242 稳定令牌 | 回滚到 #241 时忽略 `token_value` 列，恢复每次起跑换令牌 |
| #243 晋级 | 四个来源列被忽略，晋升来的行变成普通全局记忆；时间线记录保留 |
| #239 记忆审批闭环 | 无新列；已转正 / 驳回的行保持其 `status`；回滚后审查提示词不再列待审条目、`MEMORY:` 行不再被读、合并与关卡不再改状态，pending 只能总管手动审批 |

能在运行中关掉的只有 Agent 级的 `memoryEnabled`（关掉该 Agent 的记忆注入，见第二层），它不是本批机制的开关。

## 七、引用索引

测试按这张表检查：每行的符号必须仍出现在所标文件里。行号是 d3920d2 的快照，仅供定位。

| 符号 | 位置 | 层 |
| --- | --- | --- |
| `SKILL_WRITE_RULE` | `src/server/prompts.mjs:391` | 技能 |
| `formatSkillIndex` | `src/server/prompts.mjs:393` | 技能 |
| `SKILL_INDEX_MAX_CHARS` | `src/server/prompts.mjs:386` | 技能 / 预算 |
| `listWorktreeSkills` | `src/server/orchestrator.mjs:153` | 技能 |
| `listTeamSkills` | `src/server/skill-ledger.mjs:109` | 技能 / 晋级 |
| `skillsMergedTimelineText` | `src/server/skill-ledger.mjs:61` | 技能 / 晋级 |
| `formatMemoryIndex` | `src/server/prompts.mjs:18` | 记忆 |
| `onlyEnabled` | `src/server/db.mjs:1766` | 记忆 |
| `collectRelevantMemories` | `src/server/orchestrator.mjs:3044` | 记忆 |
| `MEMORY_PROJECT_DENIED` | `src/server/mcp-tools.mjs:1573` | 记忆 |
| `memoryCaller` | `src/server/mcp-tools.mjs:1343` | 令牌 |
| `MEMORY_CALLER_UNVERIFIED` | `src/server/mcp-tools.mjs:1517` | 令牌 |
| `rotate_token` | `src/server/mcp-tools.mjs:1520` | 令牌 |
| `issueMemoryToken` | `src/server/db.mjs:2406` | 令牌 |
| `verifyMemoryToken` | `src/server/db.mjs:2431` | 令牌 |
| `chiefMemoryTokenLine` | `src/server/prompts.mjs:225` | 令牌 |
| `armCardPrompt` | `src/server/prompts.mjs:234` | 令牌 |
| `redactMemoryTokens` | `src/server/memory-token.mjs:26` | 令牌 |
| `memory_token` | `src/server/mcp-tools.mjs:1347` | 令牌 |
| `promoteMemory` | `src/server/db.mjs:1861` | 晋级 |
| `MEMORY_ALREADY_PROMOTED` | `src/server/mcp-tools.mjs:1544` | 晋级 |
| `CHIEF_HARD_BUDGETS` | `scripts/chief-prompt-report.mjs:18` | 预算 |
| `readRepoGuidelines` | `src/server/orchestrator.mjs:108` | 预算 |
| `readRepoGuidelinePointer` | `src/server/orchestrator.mjs:130` | 预算 |

## 八、维护

- 改了本文涉及的任一机制（技能、记忆、令牌、晋级、预算），同一张卡里改本文对应一层，并把「引用索引」里变动的行号重新 `grep -n` 一遍。
- 本文没有写、需要总管人工维护的部分：全局（`chief`）与 Agent 域记忆只能由总管写；worker 只能写本卡项目的 `pending`，转正靠审查判定、合并或总管 `approve`（#239），进全局靠总管 `promote`。本文本身不进任何提示词，入口是 AGENTS.md 的指针（审查提示词内嵌 AGENTS.md，worker 提示词给 AGENTS.md 路径）和 docs/CONTRACTS.md 顶部的索引行。
