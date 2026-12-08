# SDK v1 字段与边界手册

本文与 STUDIO_CTX.md（能力）、STUDIO_RETURNS.md（回传流程）、HOST_API.md（业务参数）一起阅读。
类型由 sdk/src/index.ts 导出。`?` 表示可以不提供；可空必须明确写 `null`，不等于缺失。
公开 JSON 不允许 undefined；可选字段不用时省略，不写 `{ field: undefined }`。
本版本收紧错误回传的运行时校验：原先被丢弃/转换的非法 JSON、非法枚举、缺少必填字段和多余的
宿主协议字段会报错。正确遵循 SDK v1 类型的插件不需要修改协议版本；旧代码应修正后重新构建。

## 通用数据规则

| 项 | 类型与约束 | 含义/默认/失败 |
| --- | --- | --- |
| Json | null、boolean、有限 number、string、稠密数组、普通对象 | 对象键是字符串；禁止函数、symbol、BigInt、循环引用、Date、二进制、getter、稀疏数组；先检查再序列化，不做静默类型转换 |
| 大小 | 每次序列化最多 2,000,000 UTF-8 字节 | 包含 JSON 结构字符；超出抛出错误。存储还检查整个命名空间记录的总大小 |
| 嵌套 | 最多 32 层 | RPC、存储、Agent 回传和 SDK Schema 均有限制；拆分业务记录而非依赖无限嵌套 |
| 标识符 | 1–80 字符，`^[a-z][a-z0-9._-]{0,79}$` | 插件、Agent 局部 ID、工具、RPC、命令、动作、定时任务与视图使用；禁止 `..` 和 constructor/prototype/__proto__ |
| 时间戳 | Unix epoch 毫秒，number | `timestamp`、`deadlineAt`；不是秒，不是相对时长。宿主业务原始接口另有单位时见 HOST_API.md |
| Dispose | `() => void / Promise<void>` | 清理函数应可安全释放资源；通过 lifecycle 登记后宿主保证只调用登记句柄一次 |
| 错误 | 抛出 Error，异步接口 reject | 不用返回假成功；失败工具使用明确的 ToolResult。管理/普通调用最长 120 秒，Agent 单轮最长一小时并受父任务取消 |

## 六种上下文的字段

所有字段以当前上下文生命周期为界；不能保存句柄，在调用结束后继续使用。
字段在下表未标 `?` 时会存在，但所关联的服务仍可能因权限或环境不可用而 reject。

| 字段 | 类型/存在条件 | 来源、语义与约束 |
| --- | --- | --- |
| plugin | 只读 PluginManifest；PluginContext、ClientContext | 当前插件已校验清单，不是宿主全局插件目录 |
| identity | 只读 PluginIdentity；所有上下文 | 宿主绑定的真实调用者；启动/定时任务使用激活管理员，回调中动态绑定当前调用者 |
| identity.userId | number，必有 | Studio 账号 ID；不能用前端传入的任意账号 ID 替换 |
| identity.profile | string，必有 | 当前资源 Profile，宿主 API 固定绑定它，不允许切换 |
| identity.sessionId? | string | 与当前调用绑定的会话；独立页面/管理操作通常没有，不能假设总存在 |
| identity.runId? | string | 当前宿主运行 ID；AgentRunContext 必有，AgentSessionContext 不保证本轮 ID |
| identity.runtime? | string | 发起调用的运行时标识，例如 ekko-agent、hermes 或 Coding Agent ID；开放字符串，不是权限或稳定枚举 |
| identity.surface? | string | 入口来源，例如 ui、chat、group-chat、workflow、api、schedule、页面 slot 或业务事件 source；开放字符串，不能据此提权 |
| identity.workspace? | string | 当前会话已绑定的工作区；无会话/工作区时缺省。Agent 优先使用 paths.workspaceDir |
| identity.agentId | string；三个 Agent 上下文必有 | 完整 `plugin:<pluginId>/<agentId>`，不是局部注册 ID |
| config | 只读 JSON 对象；普通/前端/运行上下文 | 插件全局配置，按 configSchema 应用默认值；后端可见 secret，前端会删去 secret 字段；不能当成用户私有设置 |
| signal | AbortSignal，必有 | 所属生命周期的取消信号；取消后停止后续工作，已发送到外部系统的动作不保证回滚 |
| paths.dataDir | string；PluginContext | 绝对路径，插件私有稳定目录，重载/升级/卸载保留，不把数据写到安装版本目录 |
| paths.runtimeDir | string；AgentSession/Run | 此原生 Agent 会话的绝对运行目录，可保存原生会话文件 |
| paths.workspaceDir | string；AgentSession/Run | 实际会话工作区绝对路径；与 runtimeDir 含义不同 |
| host | HostApi；Plugin/Run/Client | 八个业务模块及受限 request，字段见 HOST_API.md；每次按真实身份授权 |
| extensions | PluginExtensions；PluginContext | 注册 agents/tools/commands/hooks/actions/rpc/http；具体注册字段见下文 |
| state | PluginState；Plugin/Run/Client | 显式存储作用域，下文说明隔离边界；AgentRun 一定有 agentSession |
| events | on(pattern, listener)；Plugin/Client | 业务观察；需要 events；精确名称、`*` 或 `.*` 前缀。不是修改原业务的钩子 |
| scheduler | every(id, intervalMs, action, input?)；Plugin | 需要 automation，apply 期间登记；intervalMs 是 1000–2147483647 毫秒的安全整数；input 默认 {}，action 必须已注册；同一任务不重叠，重启不补跑 |
| log | info/warn/error(message, data?)；Plugin/Agent | message 为字符串，截断到 4000 字符；data 是可选 JSON；最近 200 条日志，不能记录凭证 |
| lifecycle | add(dispose)、acquire(factory)；所有上下文 | acquire 返回 Promise<Dispose>，异步获取期间若取消会立即清理；与所属上下文一同结束 |
| permissions | readonly PluginPermission[]；Run | 实际 manifest 权限，不是运行环境支持项 |
| features | readonly string[]；Run | 环境支持项 api/events/tools/commands/automation，Ekko 可能再含四种 hook；不能代替权限判断 |
| session.get | `() => Promise<Json>`；Run | 当前 sessionId 的宿主快照；无绑定会话时 reject，需 api.read |
| workspace.read/write | read(path)、write(path,content)；Run | 只作用于当前会话工作区；path/content 是字符串，需要绑定会话和工作区及 api.read/write，仍执行宿主路径检查 |
| tools.call | (name,input) => Promise<ToolResult>；Run | name 是 `插件id/工具名`，input 是 JSON 对象，需要 tools 和目标工具的输入契约 |
| messages.notify/emit | Run | notify(message,level='info')；emit(type,data,{audience}?)，需要 ui，audience 默认 caller，可选 plugin 广播所有本插件账号/Profile 页面 |
| locale? | string；Client | 当前界面语言代码；切换语言重新挂载，不假定固定语言集合 |
| view / slot | string；Client | view 是清单视图 ID；slot 为 page/settings/workspace/agent-settings，动态侧栏为 workspace-sidebar |
| location.path/query | string / 字符串或字符串数组对象；Client | 当前宿主路由与查询；不构成授权身份，不包含登录 token |
| data | Json；Client | 视图调用方提供的页面数据，未提供为 null；没有隐含固定业务字段，插件需声明/校验自己依赖的结构 |
| rpc.call | (name,input?) => Promise<Json>；Client | name 是本插件 RPC 名，input 缺省变为 null；失败 reject，不自动重试 |
| messages.on | (type,listener) => Dispose；Client | 接收插件自定义消息；与 events 的 business 通道分开 |
| ui | Client | notify(message,level)、confirm(message)、prompt(message)、navigate(path)、selectModel(options?)、selectWorkspace(options?)；confirm 返回 boolean，prompt 返回 string 或取消时 null；navigate 是宿主路径 |
| mode? | scoped/global；AgentManagement | 只有宿主绑定管理模式时提供；不得假设存在 |
| progress | ({message,percent?}) => void；AgentManagement | message 为状态文本；percent 是可选进度提示，当前宿主仅记 message 日志，不保证显示百分比，不是完成回执 |
| mode | scoped/global；AgentSession/Run | 会话绑定模式，改变后按新实例隔离；不增加权限 |
| resumeState? | AgentCheckpoint；AgentSession | 声明 resume 时可能注入已有检查点；首次运行缺省，插件负责版本兼容与恢复 |
| deadlineAt | number；AgentRun | 本轮 Unix 毫秒截止时间，取消可能提前发生；不是剩余毫秒数 |
| output.emit | (AgentEvent) => Promise<void>；AgentRun | 标准事件流，Promise 提供背压；字段在 STUDIO_RETURNS.md，不自行伪造宿主终态 |
| mcpServers | 只读 `Record<name,Record<string,Json>>`；AgentRun | 本轮受管 MCP 的引擎适配配置；无服务为空对象。按条目实际提供的 command/args/env 或 URL/headers 映射到引擎；值是传输相关的开放 JSON，不保证每个条目有全部键。凭证本轮结束失效，不能写日志/前端/永久配置 |
| interactions | AgentRun | approve({operationId,title,details,input?})；clarify({question,choices?})；字段见下文 |
| attachments | AgentRun | resolve(assetId) 返回 assetId/name/mediaType/localPath/size（字节，number）；read 返回 Uint8Array；assetId 必须属于当前授权附件。文件/图片是必需输入能力，不能静默丢弃 |
| model | AgentRun | 根据 mode 区分的联合类型，见下文，不是原始上游凭证 |

### 存储与页面选择器

state.plugin 是整个插件共享；state.user 按账号；state.profile 按账号/Profile；state.session 再按会话，
无绑定会话时不提供。state.agentSession 仅 AgentRun 保证存在，按 Agent、账号、Profile、会话、模式分区。
每个存储有 namespace(...segments)、get(key)、set(key,value)、delete(key)、keys()。
namespace 是累计命名空间，最多 16 段，每段 1–256 字符；key 是 1–256 字符且不能是保留键。
get 不存在时返回 undefined（此本地返回不属于传输 JSON）；set 成功返回 void。读改写需自己串行化。
前端存储需 storage.client，它允许访问插件全部数据，不是账号级数据授权机制；私有数据应走 RPC。

ui.selectModel 的 options 仅有可选 current:{provider,model}，两项都是字符串。
选择后返回必填 profile/provider/model 三个字符串，及可选 apiMode；后者可为 chat_completions、
codex_responses、anthropic_messages、bedrock_converse、codex_app_server。取消为 null，错误 reject。
选择器不保存配置、不发模型请求，不回传 key 或供应商地址。

ui.selectWorkspace 的 options 仅有可选 current:string，缺省或空字符串表示未选择；上限 4096 字符，不允许 NUL。
确认返回 `{profile:string,workspace:string}`：profile 由宿主绑定，workspace 为去除首尾空白的非空目录字符串。
目录树及收藏/最近项提供宿主路径，手动路径沿用现有目录输入；此选择器不创建目录，路径有效性和访问权限
仍由后续使用它的宿主业务方法检查。空选择不能确认；取消或关闭返回 null，参数错误或重复打开 reject。
页面上下文失效会关闭选择器，并由页面桥接以页面已关闭错误终止未完成请求，与其他页面 API 一致。
不自动修改插件配置或现有会话。收藏/最近目录属于当前账号，非 Profile；显式收藏立即保存，最近使用仅在确认后记录。
选择器本身无需插件额外声明 api.read/api.write；插件后续通过 host API 使用所选路径仍须声明相应权限。

## Studio 读取的清单与注册数据

### plugin.json

| 字段 | 必填与类型 | 约束与默认 |
| --- | --- | --- |
| id/name/version/apiVersion | 必填 string/string/string/1 | id 遵循标识符规则；name 非空且最多 160 字符；version 是精确 x.y.z，可带预发布后缀，须与 package.json 一致 |
| server/client | 至少一项，string | 包内相对 .js/.mjs 成品路径，禁止绝对路径及 ..；server 导出 apply，client 导出 mount；安装不构建源码 |
| permissions | 必填字符串数组，可空 | api.read、api.write、tools、commands、events、hooks、automation、ui、storage.client、agents、browser.cdp、http、compression；旧 capabilities 不接受 |
| description? | string | 非空，最多 4000 字符 |
| i18n? | Record<BCP47,PluginTranslation> | 旧插件可省略；新版 SDK 项目必须 PLUGIN_LOCALES 全部语言的 name/description、所有 views 标题及显式导航标题；按完整语言、基础语言、英文、原字符串回退 |
| author? | {name:string,url?:string} | name 非空最多 200 字符，url 规则同下 |
| repository/homepage/documentation/issues/changelog? | string | HTTP(S) URL，无账号密码，最多 2048 字符 |
| license? | string | 非空最多 200 字符 |
| keywords? | string[] | 最多 20 项，每项非空最多 40 字符 |
| icon? | string | 包内相对 PNG/JPEG/WebP/GIF 或 base64 data URL；文件最大 256 KB，图标字段最多 350000 字符；不接受任意 SVG/越界路径 |
| configSchema? | Schema | 根必须 object；字段语义见 Schema 表；未声明时 config 是普通全局 JSON 对象 |
| dependencies? | Record<pluginId,version> | 其他 Studio 插件的精确版本，不是 npm 库；依赖必须先启用 |
| mcp? | {name:string} | 需 tools；名称 1–64 字符，字母开头，仅小写字母数字下划线连字符；默认共享 ekko-studio-plugins；独立名称不可占用宿主前缀或已安装名称 |
| views? | PluginView[] | 最多 50 项，无重复 id；每项 id/title/slot 必填，title 非空最多 160；slot 为 page/settings/workspace/agent-settings |
| views[].icon/order? | string / 安全整数 | workspace/agent-settings 必须有宿主命名 icon；其他允许合法图片；order 为 -10000…10000 |
| navigation? | {main?:Entry[],settings?:Entry[]} | 每组最多 50 项；main 仅注册候选入口，用户须在头像菜单的「导航栏设置」手动添加；省略不产生对应入口 |
| Entry.viewId/icon | 必填 string | 指向已声明且在本组不重复的视图；icon 不可省略，main/settings 均接受命名图标或合法图片 |
| Entry.title/order? | string / 安全整数 | title 默认视图标题，非空最多 160；order 为 -10000…10000 |
| workspace? | {sidebar:string} | sidebar 是独立动态侧栏视图 ID，不得与 views 中的 ID 相同，且必须已有 workspace 页面 |

### Schema

type 必填，为 object/array/string/number/integer/boolean/null。title、description 是可选说明文本；
插件自己的 contracts/plugin.json 则强制每个结构和字段都有 description（两种检查不能混同）。
properties 是字段名到 Schema 的映射；required 是 properties 中字段名数组，省略等于不要求；
additionalProperties=false 拒绝额外字段，未设时允许。items 描述数组元素；enum 限定 JSON 候选值。
minimum/maximum 为含边界数值；minLength/maxLength 为 JavaScript 字符串长度；maxItems 限数组项数。
default 是缺省配置值，只有配置归一化会填入，不会自动替工具参数或业务契约填值。
secret=true 从前端配置移除；前端未提交该字段时保存旧密钥，显式空字符串是新值，不代表自动保留。
不支持 $ref/oneOf/anyOf/pattern 等未列关键字。宿主 Schema 根必须 object，最大深度 32。

### 注册定义

| 注册 | 必填数据与回调 | 可选字段/行为 |
| --- | --- | --- |
| tools | name、description、inputSchema、execute(input,run) | readOnly:boolean 默认 false；只有显式 true 才标为只读，返回 ToolResult |
| commands | name、description、execute(args,run) | args 为原始参数字符串，返回 JSON 或 void（宿主归一为 null） |
| actions | name、description、inputSchema、execute(input,run) | 需 automation；返回插件自定 JSON，供工作流消费 |
| rpc | register(name,handler(input,run)) | input 为 JSON，返回 JSON；输入/输出/存储业务结构写 contracts/plugin.json 并调用校验辅助函数 |
| hooks | name、handler(value,run) | priority 默认 0，有限 number，升序；四种 hook 见能力指南，返回 value?/deny?；deny 时拒绝，不能更换工具名称 |
| http | name，onRequest/onResponse 至少一项 | 需 http；priority 默认 0，有限 number，请求升序、响应逆序，同优先级按插件 ID 和 name；返回 Dispose |
| agents | AgentDefinition，见下表 | 需 agents，只能 apply 时注册；重复局部 ID 拒绝，返回完整 ID 与异步 dispose |

### HTTP 进程内结构

| 结构 | 字段与约束 |
| --- | --- |
| PluginHttpInterceptor | name 为局部标识符；priority 可选有限 number 默认 0；onRequest(request,http)/onResponse(response,http) 至少一项 |
| PluginHttpRequest | method 为 HTTP token；url 为 `/path?query`，禁止绝对 URL、空白、反斜杠及片段；headers 为小写键的 string/string[] 字典；body 为已解析数据或 undefined |
| PluginHttpResponse | status 为 100–999 整数；headers 字典必填可空；body 字段必填，接受 Koa JSON/text/Buffer/Readable/null/undefined |
| PluginHttpContext | originalUrl 为最初路径；request 为当前请求快照；identity 仅在鉴权后可用，含 userId/profile/surface:http；signal 随连接断开、插件释放或 30 秒回调超时取消 |

这些对象仅在后端进程内传递，不进入 RPC JSON 校验或前端桥接。onRequest 返回 void 继续，
返回完整 PluginHttpResponse 短路；onResponse 原地修改并返回 void。流式与已提交响应边界见 STUDIO_CTX。

## Agent 字段字典

| 结构 | 字段与约束 |
| --- | --- |
| AgentDefinition | id（局部标识符）、name/vendor（非空，最多 160）、agentApiVersion:1、getStatus、management、modes、features、runtime 必填；description/icon 可选字符串 |
| management | settings/checkUpdate/upgrade/remove/supportsAutoUpdate 均可选；upgrade 要求 checkUpdate，supportsAutoUpdate 要求两者；无支持函数默认 false |
| modes | global/scoped 至少一个；global.listModels 必需；scoped.protocols 是非空数组，只能含 chat_completions/codex_responses/anthropic_messages |
| features | surfaces 非空数组，只能含 chat/group-chat/workflow/api；streaming/resume 为必填 boolean；图片文件不是开关 |
| runtime.createSession | 返回含 run、dispose 的实例；resume=true 时 checkpoint 必需；同实例串行运行 |
| AgentRunInput | input:AgentContent[] 本轮输入；history:AgentMessage[] 不含本轮；instructions:{kind,text}[]，kind=system/role/task/workspace；options 为引擎自定义 JSON 对象，当前宿主通常传 {} |
| AgentMessage | role=system/user/assistant/tool，content 为内容块数组；toolCallId? 是工具关联 ID，不是新运行 ID |
| AgentContent | text 分支必填 type:'text'/text:string；image/file 分支必填 type/assetId/name/mediaType 字符串且后三项非空。附件凭 assetId 经宿主授权，不传任意本地路径作为附件 |
| scoped model | provider/model/apiMode/baseUrl/token 必填字符串；apiMode 取 scoped.protocols 支持值；reasoningEffort? 字符串；contextWindow/outputLimit 为必填 number 或 null（未知），表示 token 容量；token 是短期宿主代理凭证 |
| global model | model?/reasoningEffort? 字符串，缺省使用插件原生默认；不注入 scoped 凭证 |
| approve 输入 | operationId/title/details 为必填字符串，input? 为 JSON；返回 outcome=approved/denied/cancelled/timeout，只有 approved 允许继续操作 |
| clarify 输入 | question 必填字符串，choices? 字符串数组；返回 answered+text，或 dismissed/cancelled/timeout，不以超时当默认答案 |
| AgentStatus | installed:boolean、version:string 必填；未安装可用空 version；source/path/error? 必须为字符串，表示安装来源、本地路径和诊断。缺省不是 null |
| AgentSettingsTarget | viewId:string 必填，本插件 agent-settings 视图；query? 为字符串键值对象，不得用作权限身份 |
| AgentUpdateInfo | currentVersion/latestVersion:string、updateAvailable:boolean 必填；message?:string；维护前宿主会重新检查版本，不自动接受过期结果 |
| 升级输入/输出 | 输入 version/expectedVersion:string 必填；输出 installedVersion:非空 string，message?:string；安装后的 getStatus.version 必须等于目标版本 |
| AgentModelCatalog | status/source/scope/models 必填；status=ready/empty/not_installed/auth_required/unsupported/timeout/error；source 是来源说明字符串；scope=available（可用目录）/configured（已配置）/builtin（引擎内置）；message?:string |
| AgentModel | id:非空 string、name:string 必填；provider/resolvedModel? 字符串，分别为提供商与解析后的模型 ID；isDefault/hidden? boolean；contextWindow/maxOutputTokens? 非负安全整数（token 数）；reasoningEfforts? 字符串数组 |
| AgentRunResult | content:AgentContent[]、finishReason:stop/length/tool_limit 必填；usage?/checkpoint? 可选；content 是完整最终回复，不仅是最后一段增量 |
| usage | inputTokens/outputTokens 必填，可为 null 或非负安全整数；cacheReadTokens? 同规则；costUsd? null 或非负有限数，单位美元；isEstimated:boolean 必填。未知数量用 null，不编造 0 |
| AgentCheckpoint | schemaVersion 必填正安全整数；data 必填 JSON（允许 null），不允许缺失；插件负责格式迁移。resume=false 时也可回传，但宿主不注入恢复状态 |

宿主拥有的上述返回对象拒绝未声明字段；开放业务 JSON（options、data、工具 result 等）则按其业务契约校验。
模型目录 ready 表示已取得可选目录，empty 表示目录为空，not_installed 表示原生引擎未安装，
auth_required 表示需要原生登录，unsupported 表示不支持目录查询，timeout/error 表示查询失败，message 用于可读原因。
流事件六种分支的必填字段见 STUDIO_RETURNS.md；每个事件在交付前校验，未知 type、非法 phase、缺失字段会 reject。

## 业务事件与实时会话

PluginEvent 必填 id/type/timestamp/identity/data；channel? 为 business/message，缺省按 business；
audience? 为 caller/plugin。data 是随事件类型变化的开放 JSON，不是所有事件都包含 content/delta/state。
业务观察的 data.subject 标识对象，data.delta 为文本增量，data.summary 为摘要，data.state 为运行快照；
订阅者必须按 type 判断和校验依赖字段，再通过 HOST_API.md 的历史接口补齐完整数据。
宿主在交付业务事件前递归省略对象中值为 undefined 的可选字段，保留有效 null，不修改原始事件；
数组中的 undefined、稀疏数组及其他非法 JSON 仍会拒绝。此规则不放宽插件输入、返回值或自定义消息的严格 JSON 校验。
自定义 message 的 data 由插件自己的 events 契约定义；不能在 events.on 上等待 messages.emit 的消息。

SessionEvent 必填 event:string、session_id:string，其他字段沿用核心聊天协议。
message.delta 的 delta 为增量字符串；run.completed 的 output 为完整回复；run.failed 的 error 为错误信息；
resumed 是恢复快照，可能含运行/队列/历史状态，不能当作一个增量拼接。
transport.connected/disconnected/error/closed 是连接状态，reason/error（若有）是字符串；
控制方法 run/stop/resume/queue/interactions 的 Promise<void> 只确认分发，终态由事件确认。
queue.insert/cancel 接收已存在 queueId，不接收新消息；approve 接收 approvalId/choice，clarify 接收 clarifyId/response。
connect 的 sessionId 是 1–256 字符的已授权会话 ID，普通单聊用 sessions.connect，BOT 用 bots.connect。
close 仅释放订阅，stop 才停止运行；断线不缓存重放指令，恢复后按快照和历史重建页面。

PluginTranslation 的 `name` 非空最多 160，`description` 非空最多 4000；`views` 是已声明 viewId 到非空标题（最多 160）的映射。
`navigation.main/settings` 是本侧栏已声明 viewId 到非空标题（最多 160）的映射，只在入口独立指定 title 时必需；不改变入口位置或图标。
最多 32 个语言，拒绝无效或重复 BCP 47 代码、未知字段与不存在的视图/入口引用。SDK `validatePluginI18n(manifest, {required:true})` 用于新项目检查，宿主默认接受无 i18n 的旧插件。
`localizePluginManifest(manifest, locale)` 返回显示副本；不修改源清单，旧清单原样返回。

PLUGIN_LOCALES 是 Studio 与 SDK 共用的只读语言清单，当前包含 en/zh/zh-TW/ja/ko/fr/es/de/pt/ru/ar/tr。required:true 必须覆盖每一种语言的全部显示字段；默认校验允许旧插件仅提供部分语言，仍拒绝无效字段和引用。resolvePluginLocale(locale, available?) 返回完整语言、基础语言、英文中第一个可用项。

## Ekko ToDo 插件自有字段（非宿主 SDK）

以上各节是 Studio 维护的 SDK 手册；本节只登记本插件自己的工具输出字段，完整行为见 docs/CONTRACTS.md。

### Agent 冷却分级 modelCooldownMinutes / quotaCooldownMinutes（#212、#214）

两列：`agents.model_cooldown_minutes INTEGER NOT NULL DEFAULT 60`（#212）与 `agents.quota_cooldown_minutes INTEGER NOT NULL DEFAULT 10080`（#214）。都由 `ensureColumn` 增列：已有行分别取 60（原先固定的 1 小时）与 10080（7 天）。回滚到 #214 之前的版本时 `quota_cooldown_minutes` 被忽略，额度失败回到按普通冷却计时；回滚到 #212 之前两列都被忽略、恢复固定 1 小时。

| 字段 | 类型 | 含义 |
|---|---|---|
| modelCooldownMinutes | integer | 普通失败冷却，单位分钟，范围 0–43200（30 天；#214 之前上限 1440），0 = 不冷却，默认 60。作用于 `config_cooldowns.category` 不是 `quota_spent` 的记录（限流、认证、模型下线、上游 5xx、网络、参数不兼容、空响应）。 |
| quotaCooldownMinutes | integer | 额度耗尽冷却，单位分钟，范围 0–43200，默认 10080（7 天）；0 = 沿用 modelCooldownMinutes。只作用于 `quota_spent` 记录（配额 / usage limit / plan limit / spending limit / billing / balance / credit exhausted，例如周额度打满）。 |

两者共同的规则：某套模型配置真实失败并发生切换（`recordConfigFailure` 写入 `config_cooldowns`）后，按这条记录的类别取窗口，在窗口内：①构建、审查、总管话题起跑都从第一套不在冷却中的配置起跑，并写一行 `failover` 时间线（总管写进话题系统消息；额度记录写「处于额度耗尽冷却期（N 分钟）」，其余写「处于故障冷却期（N 分钟）」）；②故障切换（`selectNextFallbackConfig`）跳过它。全部配置都在冷却时按原顺序从首选起跑，不阻塞、不判失败。只有本次 run_build 调用传入的 config_id 算显式（#213），冷却中也照用并留一行提示；卡上与话题上的 activeConfigId 只是上次所用配置的记录。读出时缺省或非数字分别按 60 / 10080；写入时四舍五入并夹到 0–43200；新建缺省 60 / 10080，更新时不传则保持原值。入口：save-agent / quick-configure-chief RPC 的 `modelCooldownMinutes` / `quotaCooldownMinutes`，MCP `configure_agent` / `configure_chief` 的 `model_cooldown_minutes` / `quota_cooldown_minutes`（回执带「失败冷却=N分钟 · 额度冷却=M分钟」）。

快照 `agents[].cooldowns[]`（只读，服务端算好，界面不再复刻规则）：

| 字段 | 类型 | 含义 |
|---|---|---|
| configId | string | 模型配置 id（`modelConfigs[].id`） |
| failedAt | integer | 记录失败的时刻，epoch 毫秒 |
| category | string | 失败类别（`classifyModelFailure`），`quota_spent` 用额度窗口 |
| errorText | string | 失败原文，最多 500 字 |
| windowMs | integer | #214：这条记录适用的窗口，毫秒（额度或普通冷却；0 = 不冷却） |
| untilMs | integer | #214：冷却到期时刻 = failedAt + windowMs，epoch 毫秒；不晚于当前时间即不在冷却中 |

解除（#214）：

- 手动：RPC `clear-agent-cooldowns` 输入 `clearAgentCooldownsInput`：`id`（必填，Agent id）+ `configId`（可选）。传 configId 只删这一套的记录、其余照旧冷却；不传 = 删该 Agent 全部记录（#214 之前的行为）。没有记录的 configId 什么都不删。返回 stateSnapshot。MCP `release_agent_cooldown`：`agent`（必填，id 或准确名称）+ `config_id`（可选，不传 = 全部），需要 `canConfigureAgents`；回执列出解除的每一套（标签、config_id、原冷却至 MM-DD HH:mm），`data.released[]` = `{ configId, label, category, untilMs, wasCooling }`；找不到 Agent 或该 Agent 没有这个 config_id 回 `ok:false`、`data.code: 'NOT_FOUND'`。`list_agents` 每个 Agent 下多出每套配置一行：`config_id`、首选 / 备选序号、模型，冷却中时加「额度耗尽冷却至 / 失败冷却至 MM-DD HH:mm」。
- 成功即解冻：某套配置真实跑出成功时只删它自己的记录，并留一行「本轮 <配置> 成功，解除其冷却记录」：构建一轮有产出（HEAD 或工作树相对本轮基线有变化、文字交付送验收、方案轮给出方案）用卡上的 `activeConfigId`，写卡时间线；审查给出结论（通过或需修改；无结论与审查失败不算）用审查起跑时选中的审查者配置，时间线行带「审查：」前缀；总管话题回合以一条有文字的助手回复结束，用话题 `activeConfigId`，写话题系统消息。失败轮、空转轮、取不到快照或基线的轮次不解冻。

界面：Agent 设置里两个输入框「失败冷却（分钟）」「额度耗尽冷却（分钟）」（0–43200，额度那一格写明 0 = 沿用普通冷却）；每套冷却中的配置在「冷却中 / 额度冷却」标签旁显示「冷却至 MM-DD HH:mm」并带「解除」按钮（只清这一套）；横幅「当前有 N 套配置在冷却中，最晚冷却至 MM-DD HH:mm（北京时间），到期自动恢复」带「全部解除」。时间一律 Asia/Shanghai、24 小时制（`src/shared/shanghai-time.mjs`）；是否冷却按服务端给的 `untilMs` 判断，到期后页面自动重绘（定时器按最近的到期时刻，至少每小时一次），无需操作。

### 档案 documents 与三个 RPC（#215）

> 名称说明：#215 引入时界面名为「文库」，#224 起统一改名为「档案」；路由 key、RPC 名、`documents` 表与 `data-testid` 均未改。

只增不改：新表 `documents` 与 RPC `list-documents` / `get-document` / `delete-document`，不进 get-state 快照、不参与保留期清理，旧库启动时自动建空表，无迁移、不升版本。

表字段（按 run.identity 的 user_id + profile 分区）：

| 字段 | 类型 | 必填 / 默认 | 含义 |
|---|---|---|---|
| id | string | 必填 | `doc-…`，主键 |
| todoId（todo_id） | string | 默认 `''` | 来源任务卡；同卡同 kind 只有一行（部分唯一索引，仅 todo_id 非空时），再次产生时原位更新 |
| projectId（project_id） | string | 默认 `''` | 归档时卡片所属项目；项目删除后保留原值 |
| agentId / agentName | string | 默认 `''` | 归档时执行 Agent 的 id 与名称 |
| kind | string | 必填 | `plan` 方案轮的实施方案；`deliverable` 文字交付 / 随构建结果送验收的文字报告（全文）；`report` 代码轮收尾报告（卡上那份，上限 3000 字）；`review` 审查结论行 + 审查意见全文；`draft` 空转 / 失败轮留下的实质文字（像报告且去空白 ≥ 200 字），界面标「未交付草稿」。其他值被拒（`Unknown document kind`） |
| status | string | 派生，不存列 | `draft`（kind 为 draft）或 `final`（其余） |
| title | string | 必填 | 卡片标题 + 后缀：方案「（方案）」、收尾报告「（收尾报告）」、审查「（审查）」、草稿「（草稿）」，交付无后缀；最多 300 字 |
| text | string | 默认 `''` | 正文（Markdown），最多 200,000 字符；只在 get-document 返回 |
| chars | integer | 默认 0 | 完整正文的字符数（UTF-16 单位），截断时也是原长 |
| truncated | boolean（库里 0/1） | 默认 false | 原文超过 200,000 字符、只存了前 200,000 时为 true |
| baseDir（base_dir） | string | 默认 `''` | 相对图片路径的基准目录（绝对路径）。归档时取正文点名且在工作树或仓库里存在的第一个 `.md` 所在目录（写成 `project.repoPath` 下的路径），否则 `project.repoPath`；无项目为 `''`。只在 get-document 返回；卡未合并、该目录只在工作树里时返回工作树里的同一目录 |
| createdAt / updatedAt | integer | 必填 | epoch 毫秒；原位更新时 createdAt 保持首次归档时间、updatedAt 刷新，列表按 updatedAt 倒序 |

- 写入点（统一走 `archiveDocument`，全部 try/catch，失败只记日志 `Library archive failed`，不影响卡片结算）：①文字交付结算（完整回复，不是卡上截到 20000 字的 `evidence.deliverable`）②随构建结果送验收的文字报告 ③方案轮方案 ④代码轮收尾报告 `workerReport`（3000 字上限）⑤审查结论（Agent 记为审查者）⑥空转 / 失败轮的草稿（自动重跑之前写入）。
- 删除：只有 `delete-document` 单条删除；删卡、删项目、保留期清理都不删档案行（此时 get-document 的 `card.exists` 为 false）。

相对图片路径：阅读面板渲染前用 `rewriteDocImages(html, baseDir)`（`src/shared/doc-image-path.mjs`，逐个调用 `resolveMarkdownImageSrc(src, baseDir)`）归一化一次：`http(s)://`、`data:` 原样；`/` 开头的绝对路径原样；`file://` 去前缀；`./x.png`、`x.png` 拼 baseDir 后规范化，结果必须仍在 baseDir 内（`../../etc/passwd`、上一级、同前缀兄弟目录一律拒绝），拒绝或无 baseDir 时显示占位「图片无法显示：原路径（原因）」。解析成功的图片写成 `data-local-src`，经 `read-local-file`（照旧受允许 / 拒绝目录策略约束）加载，内联图与灯箱读同一个 `data-local-path`，不再二次拼接。

RPC：

- `list-documents` 输入 `documentsListInput`（全部可选，null / 省略 = 第一页全部）：`query`（≤200 字，服务端对 title 或 text 做参数化 LIKE，`%` `_` `\` 按字面匹配）、`kind`（`all` 默认 / `plan` / `deliverable` / `report` / `review` / `draft`）、`projectId`（`''` = 全部）、`before` + `beforeId`（上一页返回的 `nextBefore` / `nextBeforeId`，keyset，不用 OFFSET）、`limit`（默认 50，范围 1–200，越界被契约拒绝）。输出 `documentsListOutput`：`items`（只含上表除 text 外的字段，模型 `additionalProperties: false`）、`total`（同一筛选条件的总数，与翻到第几页无关）、`nextBefore` / `nextBeforeId`（仅还有更早的行时出现）。
- `get-document` 输入 `{ id }`，输出 `{ document: {…含 text}, card: { exists, phase?, title? } }`；id 不存在或属于别的用户 / profile 时报 `Document not found: <id>`。
- `delete-document` 输入 `{ id }`，输出 `{ deleted }`：删掉一行为 true，id 不存在为 false（什么都不改）。

界面：侧栏「运行记录」下方「档案」小图标（`btn-open-library`），进入全屏视图；类型筛选 全部 / 方案 / 交付 / 收尾报告 / 审查 / 草稿；阅读面板走 `renderChatMarkdown`（DOMPurify 净化）渲染到 `.ot-doc-md`（`.ot-lib-doc` 作用域内，与聊天的 `.ot-md` 规则分开）（h1 1.35rem / h2 1.15rem / h3 1rem、引用竖线浅底、表头底色与斑马纹、任务列表对齐、行高 1.7、桌面 76ch 居中、手机 100%），每个代码块右上角「复制」（1.5 秒内显示「已复制」），代码不换行可横向滚动；正文去空白 ≥ 3000 字时按 h1–h3 生成目录（宽屏右侧一栏，手机或 ≤1100px 收进「目录」按钮弹出的底部面板）；打开文档滚动回顶部，Esc 关闭；按北京时间日界分组 今天 / 昨天 / 本周（周一起）/ 本月 / 更早，时间 `MM-DD HH:mm`（24 小时制）。手机端阅读面板全屏，左上角返回列表。

记忆已更新提示（仅页面）：相邻两次真实快照的记忆签名（`id:updatedAt:enabled`）变化，且不是本页刚发起的保存 / 删除（进行中及结束后 2 秒内）时，弹「记忆已更新：<标题>（<范围>）」，多条合并为「记忆已更新：N 条」；只删除不提示；遵守 `settings.notifyPopup`。最近 10 分钟内被更新的记忆在「持久记忆库」标题旁显示「记忆已更新」徽标、该行显示「刚更新」，点击徽标或看过该页签后离开即清除。

### create_todo 工具输出 data

| 字段 | 类型 | 含义 |
|---|---|---|
| id | string | 新卡片 ID；必有 |
| number | integer | 卡片在所属项目内的编号，从 1 起；必有 |
| phase | string | 新卡片阶段，建卡后为 todo；必有 |
| topicId | string | 卡片的管理话题 ID；必有 |
| topicResolvedBy | string | 话题的确定方式：explicit、caller-session、caller-tool、active-run、chief-topic、unattended；必有 |
| topicRedirectedFrom? | string | 调用方话题 ID；仅当调用方话题不属于卡片项目、卡片被转到该项目话题时出现，无默认值 |
| topicBoundProjectId? | string | #118（0.9.74 起）：本次调用把调用方话题绑定到的项目 ID；仅在「调用方话题从未决定过项目、且由其总管经 create_todo 工具建第一张卡」那一次出现，此时 topicId 即调用方话题、topicRedirectedFrom 不出现；其余情况省略，无默认值。旧版本没有该字段，读取方按缺省处理；不是输入字段，create-todo RPC 的输出（stateSnapshot）不含它 |
| acceptanceCount | integer | #192：本次写到卡上的验收清单条数，0–8；没传 acceptance 时为 0；必有 |
| acceptanceMissing? | boolean | #192：只在「总管在 AUTO 话题建卡且没传 acceptance」时出现，值为 true；其余情况省略 |

### 卡片 evidence 上的验收清单（#192）

存在已有的 `todos.evidence_json` 里，不新增列、不迁移。旧卡没有这些键，读取方按缺省处理；回滚到旧版本时这些键被忽略。

| 字段 | 类型 | 含义 |
|---|---|---|
| acceptance? | string[] | 验收清单，1–8 条，每条 4–300 字（空白压成一个空格后计，重复项去掉）。来源只有 create_todo / update_todo 的 `acceptance` 输入；update_todo 只能补或改，不能清空。缺省 = 没有清单，完成与合并不做逐条核对 |
| acceptanceMissing? | boolean | 总管在 AUTO 话题建卡没给清单时写 true；之后 update_todo 补清单时写 false。缺省等同 false。为 true 且卡上没有清单时，AUTO 话题里总管的 complete_todo / merge_build 一律被拒（`ACCEPTANCE_MISSING`，卡上什么都不写），先用 update_todo 补清单才能继续；用户手动完成或合并不受影响；#192 之前建的卡没有这个键，不受影响 |
| acceptanceResults? | object \| null | 最近一次总管逐条核对的结果，形状 `{ at, by, total, passed, items }`：at 为毫秒时间戳；by 固定为 `chief`；total 为清单条数；passed 为通过条数；items 为 `[{ item, text, result, evidence }]`，item 是从 1 起的序号，text 复制自清单原文，result 为 `pass` 或 `fail`，evidence 最多 1000 字。全部通过或「全部覆盖但有未通过」时写入；缺条目时不写。每轮派发构建与 update_todo 改清单时置为 null |

输入 `acceptance_results`（complete_todo、merge_build 的可选入参）：`[{ item: integer 1–8, result: 'pass' \| 'fail', evidence: string 1–1000 }]`。只有「调用方是总管 + 卡上有清单或标了 acceptanceMissing + 话题开着 AUTO」三条同时成立时才检查：标了 acceptanceMissing 且没有清单 → `ACCEPTANCE_MISSING`，什么都不写；缺失、序号越界或重复、没覆盖全部条目 → `ACCEPTANCE_INCOMPLETE`，什么都不写；全部覆盖但有 fail → `ACCEPTANCE_FAILED`，写 acceptanceResults 与一行时间线，卡停在原关口；全部 pass → 写结果后继续完成或合并。用户在看板上完成或合并不检查。完整行为见 docs/CONTRACTS.md「Acceptance checklist（Todo #192）」。

### set_topic_project 工具输出 data

#121（0.9.77 起）。总管把自己所在话题绑定/改绑到某个已登记项目；仅 MCP 工具，没有同名 RPC。旧版本没有该工具，无迁移。

| 字段 | 类型 | 含义 |
|---|---|---|
| topicId | string | 被绑定的话题 ID，即调用方自己所在的话题；成功时必有 |
| projectId | string | 话题现在所属的项目 ID；成功时必有 |
| previousProjectId | string | 调用前话题所属的项目 ID；话题原先没有项目时为空字符串 ''；成功时必有 |
| changed | boolean | 本次调用是否改了话题的项目；目标项目与当前项目相同时为 false，此时不写任何行、不发系统消息；成功时必有 |

被拒绝时不做任何写入。身份与归档类拒绝（#201 起按「身份 / 作用域拒绝的返回形状」一节返回 ok: true、data 为 { refused: true, code }，不含上表字段）：CALLER_AMBIGUOUS（无法确定调用方：未带会话身份，既没有「恰好一个总管会话按工具名开着本工具」，也没有宿主核实 topic_id 所指话题的总管会话正在运行）、NOT_TOPIC_CHIEF（调用方不是总管会话，或 topic_id 不是调用方自己所在的话题）、TOPIC_ARCHIVED（话题已归档）。执行类失败仍是 ok 为 false、不含 data：PROJECT_NOT_FOUND（project_id 为空或不是已登记项目）、TOPIC_HAS_OTHER_CARDS（话题已有项目，且其中有不属于目标项目的卡片）。拒绝时不做任何写入，content 给出原因与下一步。输入：topic_id（必填，1–120 字符）、project_id（必填，至多 120 字符）、reason（可选，至多 500 字符，默认空，写进话题系统消息）。

### get_todo_detail 工具输出 data

#125（0.9.81 起）。只读：接管别的话题的卡之前，读这张卡的任务书、时间线，以及各话题里针对这张卡的消息；仅 MCP 工具，没有同名 RPC，不写任何数据。旧版本没有该工具，无迁移。输入：todo_id（必填）；caller_topic_id（可选，仅在被 CALLER_AMBIGUOUS 拒绝后填自己话题的 id）。

| 字段 | 类型 | 含义 |
|---|---|---|
| id / number / title / kind / phase | string / integer / string / string / string | 卡片 ID、项目内编号、标题、类型、阶段；必有 |
| gateOwner / gateKind | string | 卡片当前在等谁、等什么；必有 |
| projectId / projectName | string | 所属项目 ID 与名称；项目已不存在时 projectName 为空字符串 ''；必有 |
| agentId / reviewerId | string | 构建 Agent、审查 Agent 的 ID；未指定时为空字符串 ''；必有 |
| tags | string[] | 标签；没有时为空数组；必有 |
| withPlan | boolean | 是否先出计划再动手；必有 |
| createdAt / updatedAt | integer | 建卡、最近更新时间，毫秒时间戳；必有 |
| spec | string | 任务书全文；至多 20000 字符（与建卡上限相同）；空任务书为 ''；必有 |
| specLength | integer | 库里任务书的实际长度，单位字符；必有 |
| specTruncated | boolean | 库里任务书超过 20000 字符时为 true（写入上限之前存下的旧卡才可能），此时 spec 是前 20000 字符；否则 false；必有 |
| managingTopic | object 或 null | 管理话题（todos.topic_id）：{ id, title, archived }；卡片没有话题或话题已不存在时为 null；必有 |
| timeline | object[] | 时间线事件 { time（毫秒时间戳）, event, actor }，旧在前新在后，至多最近 50 条；必有 |
| timelineTotal | integer | 卡片上存着的时间线事件总数（存储本身至多 80 条）；必有 |
| timelineTruncated | boolean | timelineTotal 大于返回条数时为 true；必有 |
| topicMessages | object[] | 话题消息中 todo_id 等于本卡的记录，按时间升序，至多最近 40 条；每条 { id, topicId, topicTitle（话题已不存在时为 ''）, kind（按存储值：human / chief / system）, text（至多 2000 字符）, textLength（实际长度，字符）, textTruncated, createdAt（毫秒时间戳）}；没有时为空数组；必有 |
| topicMessagesTotal | integer | 针对本卡的话题消息真实总数；必有 |
| topicMessagesTruncated | boolean | topicMessagesTotal 大于返回条数时为 true；必有 |
| question? | object | 仅当卡片正在等用户答复时出现：{ title, why, options: [{ label, recommended }] }；否则省略，无默认值 |
| lastError? | string | 仅当卡片有最近错误时出现；否则省略，无默认值 |

边界：topicMessages 只含 todo_id 等于本卡的消息，话题里的普通聊天（todo_id 为空）和别的卡的消息一律不返回；接管之后，原话题里针对本卡的消息仍会返回（各自带 topicId）。被拒绝时不返回卡片内容：TOPIC_PROJECT_MISMATCH（调用方总管的话题不属于卡片的项目，或话题没有项目）与 CALLER_AMBIGUOUS（无法确定调用方）#201 起按「身份 / 作用域拒绝的返回形状」一节返回 ok: true、data 只有 { refused: true, code }；NOT_FOUND（卡片不存在或 todo_id 为空）仍是 ok 为 false、不含 data。同项目的任何话题都可以读，不要求是管理话题。content 是同一份内容的可读摘要（标题行、管理话题、任务书全文、时间线、针对本卡的对话），不是 JSON。

### 记忆 memories 的审核状态、索引注入与 worker 写入闸门（#236）

存储列（`memories` 表）：

| 字段（存储 / 快照） | 类型 | 必填 | 默认值 | 含义 |
| --- | --- | --- | --- | --- |
| `status` / `status` | `'approved' \| 'pending' \| 'rejected'` | 是 | `'approved'` | 审核状态。只有 `enabled = 1 AND status = 'approved'` 的条目进入提示词（`listMemories({ onlyEnabled: true })` 是总管、执行、审查三条注入的唯一来源，`formatMemoryIndex` 再过滤一次）。`rejected` 保留原文、不物理删除，但提示词、`get_memory` 和 worker 的 `list_memories` 都看不到。 |
| `source_todo_id` / `sourceTodoId` | string，≤120 | 是 | `''` | 写入它的执行会话所属卡片 id；非 worker 写入为 `''`。 |
| `source` / `source` | `'user' \| 'chief' \| 'host-import' \| 'worker'` | 是 | `'user'` | 新增 `worker`：执行会话通过 `manage_memory` 写入。 |

兼容与迁移：老库启动时由 `ensureColumn` 补两列，`ADD COLUMN ... DEFAULT` 让存量行变为 `approved` / `''`；第二次启动列已存在，不写任何东西，也不改 `updated_at`。不需要升 schema 版本。保存（upsert）不带 `status` 时沿用已存值，所以界面或总管编辑一条待审记忆不会让它自动转正；新建不带 `status` 时为 `approved`（用户与总管写入，与以前相同）。#240 起 RPC `save-memory` 可带 `status`（只接受 `approved` / `rejected`，`pending` 被契约拒绝）：记忆库里的「批准 / 驳回」按钮只发 `{ id, status }`，这是用户本人的审核决定；不带 `status` 的保存仍沿用已存值，编辑、置顶、开关都不会让待审条目转正。该 RPC 本来就能直接新建已批准条目，所以这不是新增的绕过口；Agent 侧的转正仍只走 `manage_memory`（#236 调用方规则未改）。`saveMemoryInput` 的 `required` 改为空（审核调用不带标题与正文），新建时标题与正文仍必填（`db.upsertMemory` 报 `Memory title and content are required`）。

`status` 的自动迁移（#239，只改 `status` 与 `updated_at`，不新增列，不碰 #243 的 `promoted_*` 四列）：审查回复里独占一行的 `MEMORY: approve <id>` → `approved`、`MEMORY: reject <id>` → `rejected`（仅限 `sourceTodoId` 为本卡且仍为 `pending` 的行；缺 id、id 不存在、属于别卡、已是终态一律不改；同一条回复内同一 id 多行以最后一行为准，跨回复以首次生效为准）；审查未判的 `pending` 在 `mergeBuild` 或 `complete_todo` 成功时 → `approved`，卡关闭、删除、`cancel_build discard=true`、审查运行失败超过自动重派上限时 → `rejected`（行保留，不会自动恢复，需总管手动 `approve`）；普通停止不改。细则见 docs/CONTRACTS.md「Memory approval loop (#239)」。

提示词里的记忆是索引：每条一行 `- [置顶|类别](全局|项目|Agent) <id> <标题>: <摘要>…（共 N 字）`，摘要为内容折叠空白后的前 80 个码点（`MEMORY_INDEX_SUMMARY_CHARS`），N 为全文码点数；置顶在前，其余按 `updated_at` 倒序；超出各提示词的字数预算（总管 3,600、执行 1,800、审查 1,200）即停止。末行提示用 `get_memory` 读全文。单条内容上限 4,000 字符不变。

调用者识别只看宿主给本次调用设置的 `run.identity.sessionId`，不采信 `caller_topic_id`、`scope_id` 等自报字段：

| 会话证据 | 判定 | `manage_memory` | `get_memory` / `list_memories` |
| --- | --- | --- | --- |
| 本账号、本 profile 某话题的 `chief_session_id` | 总管 | 不变；可 `approve` / `reject` | 全部 |
| 某卡的 `review_session_id`（先于 build 判定） | 审查 | 拒绝 `MEMORY_CALLER_DENIED` | 只读本卡项目的项目记忆（含无项目 id 的）与本卡 Agent 的记忆（Agent = `todo.reviewerId`，为空则不放行 Agent 记忆） |
| 某卡的 `build_session_id` | 执行（worker） | 只能写 `scope=project`，`scope_id` 强制为本卡项目，`status=pending`，`source=worker`，不置顶；只能改本卡写入且仍待审的条目；不能删除、审批 | 只读本卡项目的项目记忆（含无项目 id 的）与本卡 Agent 的记忆（Agent = `resolveAgentId(todo.agentId \|\| 项目 ownerAgentId)`，为空则不放行） |
| 有 sessionId 但不属于以上（含他账号 / 他 profile） | 未知 | 拒绝 `MEMORY_CALLER_UNKNOWN` | 拒绝 `MEMORY_CALLER_UNKNOWN` |
| 没有 sessionId，带有效 `memory_token`（#241） | 按令牌：总管令牌 → 总管；构建令牌 → 该卡执行；审查令牌 → 该卡审查 | 同上对应行 | 同上对应行 |
| 没有 sessionId，`memory_token` 无效（#241） | 无效 | 拒绝 `MEMORY_TOKEN_INVALID` | 拒绝 `MEMORY_TOKEN_INVALID`（`get_system_config` 的 `data.memories` 为空） |
| 没有 sessionId，也没有 `memory_token`（#241，原「不识别」） | 未验证 | 一律拒绝 `MEMORY_CALLER_UNVERIFIED` | 不列全局（chief）记忆和非 `approved` 条目，回复注明省略了几条；`get_memory` 读全局记忆拒绝 `MEMORY_CALLER_UNVERIFIED` |

拒绝码：`MEMORY_SCOPE_DENIED`（scope 为 chief / agent，或 `get_memory` 读本卡项目以外的条目）、`MEMORY_PROJECT_DENIED`（scope_id 不是本卡项目，或卡没有项目）、`MEMORY_ACTION_DENIED`（worker 删除、审批，或改不属于本卡的待审条目）、`MEMORY_CALLER_DENIED`、`MEMORY_CALLER_UNKNOWN`、`MEMORY_CALLER_UNVERIFIED`（#241）、`MEMORY_TOKEN_INVALID`（#241）。拒绝时什么也不写，返回 `ok: true, data.refused: true, data.code, error: <code>`，`content` 以 `[<code>] ` 开头（与 #201 同形，不计入 MCP 熔断）。`get_memory` 对停用、待审、驳回或不存在的 id 一律返回 `ok: false, error: 'MEMORY_NOT_FOUND'`，不区分是哪一种。

#### 记忆令牌（#241）

工具入参 `memory_token`（`list_memories`、`get_memory`、`manage_memory`、`get_system_config`）：string，可选，≤200 字符，无默认值。只在宿主没给 sessionId 时看；有 sessionId 时忽略。

| 令牌 | 形状 | 铸造时机 | 下发位置 | 有效条件 | 权限 |
| --- | --- | --- | --- | --- | --- |
| 总管令牌 | `mat.<topicId>.<32 位小写 hex>` | #242：话题没有有效令牌时才铸造（首次起跑、`rotate_token` 之后、泄露作废之后、#241 留下的无明文行）；其余起跑（带 instructions 的回合、失败切换重试、直接唤醒、上下文轮换）复用同一枚 | instructions 的 DATA 段一行（`chiefMemoryTokenLine`）；直接唤醒没有 instructions，附在唤醒提示末尾；上下文轮换出的新会话写在携带包里 | 话题存在、同账号同 profile、未归档，且未被 `rotate_token` / 泄露作废 | 总管 |
| 构建令牌 | `mct.<todoId>.<32 位小写 hex>` | 每次 `startBuild` 起跑（卡已写成 `building` 之后） | 执行提示词末尾一行 | 卡处于 `building`，且是该卡最新一枚 | 本卡执行（#236 worker 规则） |
| 审查令牌 | `mrt.<todoId>.<32 位小写 hex>` | 每次审查起跑（卡已写成 `reviewing` 之后） | 审查提示词末尾一行 | 卡处于 `reviewing`，且是该卡最新一枚 | 本卡审查（只读） |

存储表 `memory_tokens`（#241 新表，`CREATE TABLE IF NOT EXISTS`；#242 加列 `token_value`）：

| 列 | 类型 | 必填 | 含义 |
| --- | --- | --- | --- |
| `kind` | `'chief' \| 'build' \| 'review'` | 是 | 令牌种类；与 `owner_id` 组成主键 |
| `owner_id` | string，≤120 | 是 | 话题 id（chief）或卡 id（build / review） |
| `user_id` / `profile` | integer / string | 是 | 所属账号与 profile；校验时必须与调用一致 |
| `token_hash` | BLOB（sha256，32 字节） | 是 | 令牌哈希；校验只比哈希 |
| `token_value` | string，默认 `''` | 是 | #242：总管行存令牌本身（话题稳定令牌要能再次下发）；构建 / 审查行恒为 `''`。#241 建的表启动时由 `ensureColumn` 补列（默认 `''`），其总管行没有值，下一次总管起跑铸一枚新的，此后稳定 |
| `issued_at` | integer，毫秒 | 是 | 铸造时间 |

失效与清理：卡的阶段离开 `building` / `reviewing` 时 `db.updateTodo` 删对应行；总管调 `manage_memory` 的 `rotate_token`（#242）、话题归档（`updateTopic({ archived: true })`）、删话题、删卡时删行；工具每次仍按阶段 / 归档再判一次。派给执行或审查会话的提示词先过 `redactMemoryTokens`：其中的任何记忆令牌换成 `[已撤下的记忆令牌]`，其中的总管令牌和别的卡的令牌当即作废，卡时间线写一行（不含令牌本身）。

`manage_memory` 的 `action` 取值（#242 新增 `rotate_token`）：`upsert` / `delete` / `approve` / `reject` / `rotate_token`。`rotate_token` 无其他入参，只有总管（总管会话或有效总管令牌）能调；执行会话 / 构建令牌 → `MEMORY_ACTION_DENIED`，审查 → `MEMORY_CALLER_DENIED`，无证据 → `MEMORY_CALLER_UNVERIFIED`，令牌无效 → `MEMORY_TOKEN_INVALID`。成功返回 `ok: true`，`data: { rotated: true, topicId: string, nextDelivery: 'next_chief_launch' }`，回复里不带新令牌；话题写一行系统消息。旧令牌立即失效，新令牌在下一次总管起跑或唤醒时铸造并下发；在那之前，用户直接在会话里发话的回合写不了记忆。

用户直接在会话里发话的回合（不经插件，没有 instructions 也没有唤醒）：传会话里最近出现的那枚总管令牌；#242 起它在下一次起跑后仍有效。

#### 记忆晋升 promote 与团队级技能列举（#243）

设计见 docs/CAPABILITY-PROMOTION.md。`manage_memory` 的 `action` 新增 `promote`：把一条已批准的项目记忆复制成一条新的全局（`scope='chief'`）记忆，这是进入「全局」层的唯一动作。

入参：

| 字段 | 类型 | 必填 | 默认值 | 含义 |
| --- | --- | --- | --- | --- |
| `action` | `'promote'` | 是 | — | 晋升 |
| `memory_id` | string，≤120 | 是 | — | 源记忆 id（项目记忆） |
| `reason` | string，去首尾空白后 1–200 字符（按码点计） | 是 | — | 为什么它应成为所有话题的规则；原样（去首尾空白）存进新行 `promoteReason` |
| `memory_token` | string | 宿主无 sessionId 时必填 | — | 总管令牌（#241/#242 规则不变） |

权限与拒绝（按判定顺序；拒绝时什么也不写，返回形状同 #201：`ok: true, data.refused: true, data.code, error: <code>`）：

| 条件 | 结果 |
| --- | --- |
| 执行会话 / 构建令牌 | `MEMORY_ACTION_DENIED` |
| 审查会话 / 审查令牌 | `MEMORY_CALLER_DENIED`（既有） |
| 不认识的 sessionId | `MEMORY_CALLER_UNKNOWN`（既有） |
| 令牌无效 | `MEMORY_TOKEN_INVALID`（既有） |
| 无 sessionId 也无令牌 | `MEMORY_CALLER_UNVERIFIED`（既有） |
| 缺 `memory_id` | `ok: false, error: 'INVALID_INPUT'` |
| `reason` 缺省、空串或只有空白 | `MEMORY_PROMOTE_REASON_REQUIRED` |
| `reason` 超过 200 字符 | `MEMORY_PROMOTE_REASON_TOO_LONG` |
| 源记忆不存在 | `ok: false, error: 'MEMORY_NOT_FOUND'` |
| 源记忆 `scope` 不是 `project`（chief / agent） | `MEMORY_PROMOTE_NOT_PROJECT` |
| 源记忆 `status` 不是 `approved`（pending / rejected） | `MEMORY_PROMOTE_NOT_APPROVED` |
| 已存在一条 `promoted_from` = 源 id 的全局记忆 | `MEMORY_ALREADY_PROMOTED`，`data.existingId` = 那条全局记忆 id；不覆盖其理由 |

重复晋升是**明确拒绝**，不是幂等成功：调用方能分清「这次写了」和「早就有了」。那条全局记忆被删除后，同一源记忆可以再次晋升（新理由、新记录）。源记忆的 `enabled` 不检查：停用的已批准项目记忆也可晋升，新全局行默认启用。

成功：`ok: true`，`data: { memory: <新全局记忆>, promotedFrom: <源 id> }`。新行：新 id，`scope='chief'`、`scopeId=''`，`category` / `title` / `content` 取自源，`status='approved'`、`enabled=true`、`pinned=false`、`source='chief'`、`sourceTodoId` 取自源（worker 写入的源即其卡 id，总管写入的源为 `''`）。源行一个字节都不改（不删、不改 scope、不改 `updated_at`）。可见记录：总管话题写一条系统消息，源记忆带 `sourceTodoId` 时该卡时间线写同一行：`项目记忆「<标题>」(<源 id>)（出自 #N）已晋升为全局记忆 <新 id>，理由：<reason>`。

存储列（`memories` 表，`ensureColumn` 幂等补列，存量行取默认值；不升 schema 版本）：

| 字段（存储 / 快照） | 类型 | 必填 | 默认值 | 含义 |
| --- | --- | --- | --- | --- |
| `promoted_from` / `promotedFrom` | string，≤120 | 是 | `''` | 晋升来源的项目记忆 id；`''` = 不是晋升来的 |
| `promote_reason` / `promoteReason` | string，≤200 | 是 | `''` | 晋升理由 |
| `promoted_by` / `promotedBy` | string | 是 | `''` | 执行晋升的总管所在话题 id（「谁批准进全局」） |
| `promoted_at` / `promotedAt` | integer，毫秒 | 是 | `0` | 晋升时间 |

快照里这四个键只出现在晋升来的行上，其余记忆的形状与 #236 完全相同。之后总管 `upsert` 改写那条全局记忆（标题、内容、置顶、停用）不改动这四列。回滚到 #242 时四列被忽略，晋升来的行变成普通全局记忆。

`get_system_config` 的 `data.teamSkills`（只读，每次调用从 git 读）：

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `projectId` / `projectName` | string | 项目 |
| `branch` | string | 读取的分支 = 项目默认分支（空时 `main`） |
| `error` | string | `''`，或读不到的原因（`branch <x> not found`、`no repository or branch`）；分支上没有 `.agents/skills` 时为 `''`、`skills` 为空 |
| `skills[]` | array，≤200，按目录名排序 | `refs/heads/<branch>` 上每个 `.agents/skills/<dir>/SKILL.md`（必须是文件；直接放在 `.agents/skills/` 下的文件不算技能） |
| `skills[].dir` | string | 目录名 |
| `skills[].name` | string | frontmatter `name`，缺省为 `dir` |
| `skills[].description` | string，≤300 | frontmatter `description`，缺省 `''`；正文从不读取 |
| `skills[].sourceCard` | integer \| null | 来源卡号：分支主线上首次加入该文件的提交（插件写的合并提交 `feat(ekko-todo): #N …`，或快进时卡自己的提交）主题里的 `#N`；没有时再看最初创建该文件的提交；都没有为 `null`，不猜 |
| `skills[].sourceCommit` | string | 分支主线上首次加入它的提交（12 位短 sha），读不到为 `''` |

`content` 多一行 `Team skills (<总数>): <项目名>@<分支>[<dir>←#N, …]; …`，没有时为 `Team skills (0): none`。

合并时间线：合并成功、且这次合并让默认分支上 `.agents/skills/<dir>/**` 有新增或修改的文件（`git diff --name-only --diff-filter=AM <合并前分支头> <合并后分支头>`；删除不算）时，在「已合并至 …」那一行之后写一行 `本卡带入 N 个技能进 <分支>：<目录名、…>`（最多列 20 个，超出写「等（另 K 个未列出）」），actor `system`。不带文件内容、不带令牌。读不到 git 时不写这一行，合并本身不受影响。

### 身份 / 作用域拒绝的返回形状（#201）

总管工具判定「调用方是谁、能不能动这张卡 / 这个话题」时的拒绝，不再算工具报错。宿主 MCP 桥（hermes-web-ui/bin/plugins.mjs）按 `isError: !result.ok` 标错，Hermes 对同一 MCP 服务连续 3 次报错会暂停整个服务约 60 秒（只读工具也被拒），所以这类拒绝改为 ok: true。适用的 code（loop-guard.mjs 的 POLICY_REFUSAL_CODES）：CALLER_AMBIGUOUS、NOT_TOPIC_CHIEF、TOPIC_ARCHIVED、TOPIC_PROJECT_MISMATCH、TODO_TOPIC_NOT_MANAGER。不新增存储字段，无迁移；回滚到 0.9.93 即恢复旧形状（ok: false + error，content 无方括号前缀）。

| 字段 | 类型 | 含义 |
|---|---|---|
| ok | boolean | 恒为 true：调用被拒但不是工具故障；什么都没做 |
| content | string | 以 `[<code>] ` 开头（方括号、大写 code、一个空格），后接原来的中文原因与下一步；必有 |
| error | string | 与 data.code 相同，仅为兼容按 error 读的旧读者；是否失败以 ok 为准 |
| data.refused | boolean | 恒为 true；只在拒绝时出现，正常结果不带这个字段 |
| data.code | string | 上列 5 个 code 之一；必有 |
| data.topicScopeReason | object | 仅 list_todos 对「有作用域原因的话题」的拒绝才带，结构同 stateSnapshot.topics[].topicScopeReason；可省略 |

真正的执行失败不变：ok 为 false，error 为 NOT_FOUND、PROJECT_NOT_FOUND、TOPIC_HAS_OTHER_CARDS、COMPLETE_REFUSED、ACCEPTANCE_*、MERGE_* 等，或抛错。插件自己的重试守卫按同一前缀识别拒绝（policyRefusalTextOf：裸文本、Hermes 的 `{"result": "<text>"}`、外面再包一层 `<untrusted_tool_result …>` 都认；只有开头是上列 code 才算）：同一工具同一拒绝连续 3 次仍停轮（#173），同参数连续 2 次仍提示（#178）。

### caller_topic_id 的采信条件（#108、#163、#201）

caller_topic_id（可选字符串，至多 120 字符；list_todos 与所有带 todo_id 的工具都有；create_todo 没有）在调用未带会话身份时生效，带会话身份时忽略。两种证据之一成立才采信：

- 按名（#108）：该话题的总管会话正按本工具的名字开着本工具（openToolCalls，120 秒内）。另一个会话按名开着本工具时，以按名证据为准，不再问宿主。
- 声明 + 宿主核实（#201）：内存里的证据定不下来时，插件每次调用问一次宿主「该话题的总管会话此刻是否在运行」（sessions.connect → resumed.isWorking，700 ms 截止，再退到 sessions.get；同账号、Profile、会话的答复缓存 1500 ms，仅在内存）。只有宿主答「在运行」且话题同账号同 Profile、未归档、在插件里标记为运行中、chiefSessionId 正是被核实的会话时才采信（resolveChiefCaller 的 tier 为 host-confirmed）；包了一层 tool_call、或同时有多个总管在运行，都不影响。宿主答「没在运行」、不支持查询、超时、连接已结束（unknown）、话题不存在或不属于本账号 / Profile、话题没有总管会话：一律拒绝（CALLER_AMBIGUOUS），拒绝正文括号里写明宿主的答复。

采信后照常检查项目归属与管理话题。残留限制：宿主只能确认「该话题的总管在运行」，不能确认「就是它在调用」；同账号同 Profile 下两个都在运行的总管互填对方话题 id 时，按被填的话题判定，只能动那个话题管理的卡。

### 只读卡片查询不因调用方不明而拒绝（#202）

适用 get_todo_detail、get_todo_diff、get_todo_conversation（带 todo_id 且只读的三个工具）。调用未带会话身份时：

- 判定调用方不看 caller_topic_id：没有候选（不是总管调用）→ 放行；多个候选 → 只要有一个属于卡片所在项目就放行，都不属于时回 CALLER_AMBIGUOUS；只有一个候选 → 照常按项目归属判定（别的项目的话题回 TOPIC_PROJECT_MISMATCH）。
- caller_topic_id 照收（默认 ''），不参与判定，也不问宿主；填的 id 不是本账号本 Profile 的话题（不存在、跨账号、跨 Profile）或是归档话题时仍拒（CALLER_AMBIGUOUS）。
- 带会话身份时规则不变。写入、改状态的工具（message_todo、complete_todo、run_build、run_review、merge_build、update_todo、watch_todos 等）仍按上一节 fail-closed。
- 没有新增字段与存储，无迁移；list_todos 的多项目歧义规则不变。

### 卡片上存储的提问 question（#134，0.9.85 起新增 askedFrom）

存于 todos.question_json，随 stateSnapshot 的 todos[].question 与 get-todo-detail 返回；写入时浅合并，没有新增列，无迁移。get_todo_detail / list_todos 工具输出里的 question（title、why、options）不变。

| 字段 | 类型 | 含义 |
|---|---|---|
| active | boolean | 是否正在等用户答复；默认 false；必有 |
| version | integer | 第几次提问，从 1 起；从未提问为 0；必有 |
| title / why | string | 问题与原因；各至多 2000 字符；默认 ''；必有 |
| options | object[] | 选项 { id（至多 120 字符）, label（至多 2000 字符）, recommended }，至多 4 个；默认空数组；必有 |
| answeredText | string | 用户的答复；未答复为 ''；至多 2000 字符；必有 |
| askedFrom? | object 或 null | 提问那一刻卡片所在的位置 { phase, gateKind, gateOwner }；每次带 todo_id 的 ask_user 都写入，答复后保留，下一次提问覆盖；0.9.85 之前存下的提问没有该字段（视为旧提问），无默认值 |
| routedToChiefAt? | integer（毫秒时间戳） | #164：提问交给总管的时刻；直达用户的提问为 0；每次新提问都写入；#164 之前的提问没有该字段，按 0 读；超时（15 分钟）从此刻起算 |
| escalated? | string | #164：提问是否已从总管转给用户：''（未转）、chief（总管用 ask_user 升级）、timeout（总管超时未代答）；新提问写 ''；旧提问没有该字段，按 '' 读 |
| answeredBy? | string | #164：谁答复的：''（未答）、user（用户在页面答复）、chief（总管用 message_todo 代答）；新提问写 ''；旧提问没有该字段，按 '' 读 |
| chiefToldAnswered? | boolean | #164：用户答复了一个曾交给总管的提问后，总管下一条 message_todo 被拦过一次即为 true（只拦一次，之后照常发出）；新提问写 false；旧提问没有该字段，按 false 读 |

归属（#164）：新提问默认交给卡片管理话题的总管（gateOwner chief，gateKind question）；以下任一条成立则直达用户（gateOwner human）：部署红线（kind deploy 且 requireHumanForDeploy 不为 false，最先判断，任何开关都绕不过）、项目关闭 autoAnswerRoutine、卡片没有本项目的管理话题、该话题已归档或没有总管会话。总管用 message_todo 代答即关闭提问并继续；总管自己对卡提问（无未答提问时）直达用户（部署红线仍最先判）；只有该卡管理话题的总管会话（按 run.identity.sessionId 认定）对同卡再调 ask_user 才升级给用户（原问题与选项不变），执行者再次提问或认不出调用方一律拒绝、不写任何东西（QUESTION_AT_CHIEF）；用户先答复后，排队中的总管代答唤醒作废；15 分钟无人代答自动升级。用户在卡片抽屉里随时可以抢先答复。详见 docs/CONTRACTS.md「Card questions go to the Chief first（Todo #164）」。

行为：提问不改卡片 kind。askedFrom.phase 为 review 且 askedFrom.gateKind 为 merge / deploy / changes / none 时，用户答复只记在卡片上，卡片回到该关口（phase review），不启动执行者、不写 kind / spec / evidence；其余情况答复照旧送给执行者继续构建。旧提问（无 askedFrom）且卡片 kind 为 question 时，答复后 kind 仍按旧行为写回 feature。详见 docs/CONTRACTS.md「Answer at the merge gate…（Todo #134）」。

#### 用户消息与卡片的关联（topic_messages.todo_id）

#125（0.9.81 起）。用户消息（kind 为 human）的 todoId 表示这条消息是针对哪张卡说的；默认值为空字符串 ''，表示普通聊天，get_todo_detail 不会返回它。不是输入字段，页面和工具都不能直接写。

| 何时写入 | 写入什么 | 条件（全部满足才写，否则保持 ''） |
|---|---|---|
| 总管调用 create_todo 建卡成功 | 启动本轮总管对话的那条用户消息的 todoId = 新卡 ID，与建卡同一事务 | 调用方可确认是该话题的总管（带会话身份，或恰好一个总管会话按工具名开着本工具）；本轮由用户消息启动（自动唤醒的轮次没有）；卡片由调用方自己的话题管理；消息的 todoId 仍为空 |
| 总管调用 message_todo 被接受 | 启动本轮的那条用户消息的 todoId = 该卡 ID | 同上 |

一条消息只关联一张卡，先到先得：同一轮里建多张卡时只有第一张带上这条消息，已关联的消息不会改挂到别的卡；一张卡可以有多条消息（建卡那条和之后的补充指令）。经 tool_call 包装调用且不带会话身份、只是有总管在运行、多个可能的调用方时都不写。页面上建卡（create-todo RPC）不写。旧版本存下的消息不回填，升级后保持 ''；无迁移。

### get-state 工作台壳快照与两个分页 RPC（#154 C6A）

get-state 只返回工作台壳：全部活跃卡（phase 不是 done / closed）带完整字段；终态卡（done / closed）最多 50 张，按 updated_at 倒序、同时间按 id 倒序，只带摘要态（stubbed: true，详情走 get-todo-detail）；有活跃卡或正在运行 / 启动中的话题最多带最近 20 条消息，其余话题 messages 为空数组。超出部分走下面两个 RPC。存储结构不变，没有新增列，无迁移；旧客户端不读新字段也能工作，只是看不到 50 张之外的终态卡。

| 字段 | 类型 | 含义 |
|---|---|---|
| archivedTodosTotal | integer | 存储里 done + closed 卡的真实总数（≥ 0）；必有。前端用「archivedTodosTotal − 已加载的终态卡数」显示「还有 N 张更早完成的任务」 |
| archivedTodosNextCursor? | { updatedAt: integer(ms), id: string } | 快照里第 50 张终态卡的位置，作为 list-archived-todos 第一页的游标；终态卡不超过 50 张时省略，无默认值 |
| topics[].messageCount | integer | 该话题存储里的消息总数（≥ 0）；必有 |
| topics[].messagesOmitted | integer | 快照没带上的较早消息条数 = messageCount − messages.length；非活跃话题等于 messageCount |

get-state 输入新增可选 activeTopicId（string，≤ 200 字符）：页面当前打开的话题 ID；没有打开的话题时省略，不传空串。该话题无论是否活跃都带最近 20 条消息；不存在或不属于当前用户/Profile 的 ID 被忽略。它会改变快照内容，所以并入 etag：带它时 etag = sha256(C2 etag + NUL + "topic:" + ID)，不带时 etag 与 C2 完全相同；切换话题后 etag 必变，不会返回 notModified。旧客户端不传它，行为与之前一致。

| RPC | 输入 | 输出 |
|---|---|---|
| list-archived-todos | cursor?: { updatedAt, id }（省略 = 从最新开始）；limit?: 1–100，默认 40 | { items: 终态卡摘要[], nextCursor?: { updatedAt, id }, hasMore: boolean }；按 (updated_at, id) 倒序 Keyset 分页，不用 OFFSET；没有更多时省略 nextCursor |
| list-topic-messages | topicId（必填，须属于当前 run.identity，否则报 Topic not found）；cursor?: { seq }；before?: integer（seq，与 cursor 二选一，cursor 优先）；limit?: 1–100，默认 40 | { items: 消息[]（按 seq 升序，可直接插到已有消息最前面）, nextCursor?: { seq }（本页最旧一条的 seq）, hasMore: boolean } |

## `hostCapabilitiesOutput.recentAborts[]` (#158, optional)

| Field | Type | Required | Meaning |
| --- | --- | --- | --- |
| at | integer (Unix ms) | yes | When the abort was recorded. |
| stage | `launch` \| `probe` \| `stream` \| `settle` \| `rpc` | yes | Where: `sessions.run`, a liveness probe with an ended handle, a running turn stopped, end-of-run settlement, a page RPC. |
| cause | `client-abort` \| `host-timeout` \| `host-cancel` \| `plugin-stop` | yes | Who ended it: the calling plugin call ended; a timeout (120 s RunContext or host wait); the host refused while the call was alive; the plugin itself (busy-poll guard). |
| elapsedMs | integer ≥ 0 | yes | From the start of the call (stream: of the turn) to the abort. |
| sessionId / runId / topicId | string | yes | Host session, last host run id of that session, Ekko ToDo topic; `''` when unknown. |
| todoId | string | no | Card named by the call. |
| rpc | string | no | RPC name for `stage=rpc`. |
| detail | string ≤ 200 | no | Short error text. |

Default: absent on builds before #158 (the Settings card then shows「暂无中断记录」). In memory only: a plugin reload empties it; nothing is migrated.

### 四表保留期清理（#157 C3）

只新增表与索引，不改已有列；旧数据无需迁移，`wake_log` 里的 `topic-adopt:*` 哨兵在打开数据库时一次性迁到 `topic_adopt_keys`（同一事务内逐条核对，核对不过整体回滚、留在原处继续生效）。`human` / `chief` 消息、`todos` 整行及其元数据 / spec / plan / evidence / timeline 永不删除。

| 表.字段 | 类型 | 含义 |
|---|---|---|
| topic_adopt_keys.wake_key | TEXT 主键 | `topic-adopt:<topicId>`，话题项目「已决定」的永久哨兵（#118/#119/#121 去重用），从不清理 |
| topic_adopt_keys.topic_id | TEXT | 话题 ID |
| topic_adopt_keys.fired_at | INTEGER（毫秒） | 首次写入时间，迁移时原样保留 |
| topic_adopt_keys.moved_from_wake_log | INTEGER 0/1 | 1 = 由旧 wake_log 迁来；默认 0 |
| topic_messages_cold.* | id 主键、topic_id（外键，删话题级联）、user_id、profile、kind、seq、created_at、host_message_id、client_nonce、todo_id（默认 ''，卡片关联消息用；旧冷表开库时从 payload 回填）、raw_bytes、payload BLOB、moved_at | 冷表：payload 为整行 JSON 的 gzip；seq 以列为准（移位/重排只改列）；list-topic-messages 每页都按同一 seq 游标合并热冷两表读取；同一话题热冷两表共用一个 seq 空间，分配新 seq 取两表最大值 +1 |
| retention_runs.* | id 自增、started_at、finished_at、ok 0/1、trigger、report_json | 每次清理一行，只留最近 30 行 |

配置（plugin.json configSchema，单位天，0 = 跳过该表）：retentionEnabled 默认 true；retentionWakeLogDays 30；retentionWatchesDays 7；retentionSystemMessageDays 30；retentionColdMessageDays 60；retentionTodoTrimDays 30；retentionHourLocal 4（0–23 本地小时）；retentionBackupKeep 3；retentionAutoVacuumMigrate true。

RPC get-retention-status（只读，输入 null）输出 retentionStatusOutput：enabled、hourLocal、五个天数、adoptKeys（哨兵行数）、running；lastRun 在从未运行时省略，否则含 startedAt / finishedAt / durationMs / ok / trigger / maxLockMs（单批写事务最长毫秒）/ wakeLogDeleted / watchesDeactivated / watchesDeleted / systemMessagesDeleted / messagesMovedCold / todosTrimmed / freelistBefore / freelistAfter / fileBytesBefore / fileBytesAfter / summary，及可选 error、backupPath、backupIntegrity。

裁剪后的 diff 条目保留 path / additions / deletions，hunk 为空串并带 hunkTrimmed: true 与 note；裁剪后的 build chat 保留首条与最后 5 条（正文 ≤ 1000 字）并插入一条 retentionTrimmed: true 的系统说明。

search-workspace 话题结果新增可选字段 messageSource（'hot' | 'cold'）：仅当 matchedField 为 messages 时出现，表示命中的消息在热表还是冷表（两边都命中取 hot，同一话题只出一条结果）。

同一工具被拒连击停轮（#173）配置（plugin.json configSchema）：refusedToolLoopStop 布尔，默认 true（false = 回滚，不因此停轮）；refusedToolStreakLimit 整数，默认 3，范围 2–20（越界取边界），单位「次」：同一会话本轮内同一工具的结果连续这么多次恰为 `{"error": "<文本>"}` 且文本相同、中间没有其它工具结果时停轮。参数不参与判断。总管会话写一条以「检测到重复输出，已中止本轮」开头的话题通知；执行会话退回待派发（lastError 记原因，工作树与分支保留），审查会话退回待合并关口（不写审查结论）。停轮后同一会话 60 秒内不因同一原因再停，下一次 run.started 清零。只用内存状态，不改任何持久化字段。

总管唤醒失败重试与关口重扫（#179）配置（plugin.json configSchema）：chiefWakeRetry 布尔，默认 true（false = 回滚：唤醒驱动的总管轮失败后不释放唤醒键、不重发，与旧行为一致）；为 true 时该轮失败且没有换模型重试，就从 wake_log 删除该唤醒键并在 30 秒、120 秒后各重发一次（单位秒，次数与退避固定不可配），第 3 次失败停止并在话题与卡片时间线写「自动唤醒连续 3 次失败（<最后错误>），已停止自动重试；发一条消息或点重试可继续。」；用户发消息、message_todo、startBuild（含卡片重试）清零计数。chiefGateResweepMinutes 整数，默认 10，范围 0–1440（越界取边界），单位「分钟」，0 = 关闭：开着 AUTO、有总管会话的话题里，卡停在总管关口（phase review / confirm，gateOwner chief）且 updated_at 超过这么久未动、总管空闲（无运行标记、未在启动、队列为空、宿主未报告在跑）时，对账循环用键 `<phase>:chiefresweep:<todoId>:<时间桶>`（#248 起；时间桶 = floor(当前毫秒 / 阈值毫秒)，同桶的旧键 `<phase>:resweep:…` 也算已发）重新唤醒一次，不改 phase / gate 字段；#248 起该卡在 wake_deliveries 有 pending 行（唤醒还没落地，归 #247 账本重投；例外：该行只挂在话题在飞唤醒上而总管已空闲，即运行结束事件丢失，账本不会重投，此时仍由重扫接手；chiefWakeLedger 为 false 时不看账本，回滚前遗留的 pending 行不挡重扫）、测试闸在跑或正在合并时也跳过。chiefGateResweepMax 整数，默认 2，范围 1–10，单位「次」：同一关口（phase、gateKind、snapshotSha）最多重扫这么多次，之后在卡片时间线与话题各写一条「已停止自动重扫」（#248 起含卡号，各只写一次）。计数与唤醒关联只在内存中，插件重载后丢失（由重扫兜底）；不新增、不修改任何持久化字段，wake_log 只多了按键删除一种写法。

总管上下文预算与会话轮换（#178）：话题新增只读字段 chiefContext（列 topics.chief_context_json，TEXT NOT NULL DEFAULT '{}'，只增不改，旧行读为全 0，无需迁移）：sessionId 字符串（数字所属总管会话，'' = 无）；contextTokens 整数，单位 token，宿主自己的单次调用上下文数（run.completed / usage.updated 的 contextTokens / context_tokens；#181 起：只认这一种，大于声明窗口视为脏数据不采信；inputTokens 等是一轮所有调用之和，永不写入此字段，见 #181 chiefRotateOnWindowOverflow），每轮结束写一次，且仅当该会话仍是话题当前会话；contextLimit 整数，单位 token，宿主对该会话模型声明的窗口（/api/studio/sessions/context-length，按 sessions.get 报的 model/provider 查），0 = 取不到，此时永不轮换；contextPct 数值 0–100（一位小数），contextLimit 为 0 时为 0；updatedAt 毫秒；rotations 整数（因上下文换新会话的次数）；lastRotatedAt 毫秒（0 = 从未）；lastRotatedFrom 字符串（最近一次被归档的旧会话 id）。配置：chiefContextRotatePct 整数 0–95，默认 65，单位「%」，0 = 关闭（回滚）；chiefContextRotateTokens 整数 ≥0，默认 0（不用），单位 token，达到即轮换（仍要求有声明窗口）；chiefContextCarryMessages 整数 1–20，默认 6，携带包摘要的最近话题消息条数（每条一行 ≤160 字）。只在下一轮启动时判定，进行中的轮次绝不切换；建会话/注入/新会话首轮启动失败一律退回旧会话，话题写一行「上下文换新会话失败（…），继续使用当前会话；10 分钟后再试。」，不清话题、不动运行标记。

同工具同参连续失败（#178）配置：repeatFailedToolHintLimit 整数 0–20，默认 2，单位「次」，0 = 关：同一工具 + 同一参数哈希的结果连续失败（JSON error 字符串、is_error、失败状态；抛错/超时同样以 JSON error 返回）达到即在该话题下一轮开头注入「工具 <name> 用相同参数已连续失败 N 次，结果不会变；换参数、换工具或停下来问用户。」；repeatFailedToolStopLimit 整数 0–20，默认 3，0 = 关，非 0 时至少 2：达到即按 #173 路径停轮（共用 refusedToolLoopStop 开关与 60 秒冷却，新错误类别 repeat-failed-tool）。失败判定同时认宿主包装形状 `<untrusted_tool_result …>…</untrusted_tool_result>`（包装正文先做一次实体反转义 &quot; &#39; &lt; &gt;，最后 &amp;；再在正文内按大括号配对找第一个 error 为非空字符串的 JSON 对象；正文里只出现 error/failed 字样或 "error": null 不算失败），#179 的 lastTool 失败原因提取走同一函数。恰为 {"error": "…"} 的 #173 拒绝行不计入停轮计数，仍由 refusedToolStreakLimit 决定。只用内存状态，不改持久化字段。

总管可靠性（#181）配置（plugin.json configSchema）。A–E 只在内存生效，不改表、不改契约结构、无需迁移；F 新增 pending_settles 表（只增不改旧表，字段见下文），回滚 0.9.91 时该表闲置：
- chiefEventIngest 布尔，默认 true：总管会话的 chat.message.created 与 chat.run.completed 事件自带的消息（角色、正文、宿主消息 id）直接落进话题，按宿主消息 id 幂等；工具结果事件不落、不读转录；事件无正文、无宿主 id 或正文被宿主截断（content_truncated）时退回读转录。false = 回滚（每条消息事件都读转录）。
- transcriptSyncNotice 布尔，默认 true：读转录失败（宿主拒绝 failed / 返回过大 too_large）每个话题每小时至多写一条系统消息「话题记录同步失败（<原因>），总管的最新回复可能未显示；可稍后重试或点刷新。」；每次失败都写日志（同会话每 60 秒至多一条）；宿主不提供接口（unsupported）只记日志；调用成功但宿主返回空（empty，如会话已删）只记一次日志、不提示、不标过大、不轮换；读成功只解除「失败中」状态，不清一小时冷却（成功失败交替也是每小时至多一条）。只有明确的体积错误（413、too large、字符串长度溢出、exceed 与 size/length/bytes/limit of N 同现）才判 too_large；判不出来一律归 failed（只记日志+提示），因为 too_large 会触发换会话。返回过大的会话后台同步 5 分钟内不再重读（手动深同步不受限）。false = 只记日志。
- chiefCatchUpSync 布尔，默认 true：对账节奏里对未归档、有总管会话、未在运行且本轮对账未探测过的话题，用 sessions.get 的 message_count 与上次同步成功时记下的条数比较，变多（或插件重载后无记录）才读一次转录；每轮至多 3 个话题、每话题每 60 秒至多一次；宿主不给条数则跳过。false = 关。
- chiefRotateOnOversizedTranscript 布尔，默认 true：会话转录读不动（被判过大，或宿主忽略 limit 且一页≥transcriptOversizedRows 行）时，下一轮起轮前按 #178 路径强制换新会话一次（不看百分比，也不要求声明窗口）。false = 关。
- chiefRotateOnWindowOverflow 布尔，默认 false（需显式打开）：一轮结束时 inputTokens 大于宿主声明的上下文窗口，下一轮起轮前按 #178 路径换新会话一次。判据语义未证实，默认关闭：summary.input_tokens 是单次调用还是一轮总和尚无真实事件样本（若为总和，10 次 × 20k 就会在上下文仅 15% 时误换）；打开前需先捕获一条真实 chat.run.completed 事件确认 summary.input_tokens 的含义。与按比例轮换（只用单次调用的 contextTokens）互相独立。未声明窗口不判。
- chiefRotateOnMessageCount 整数 0–1000000，默认 600，单位「条消息」，0 = 关：起轮前（与其他轮换判定同一位置）用 sessions.get 读话题当前总管会话的 message_count（3 秒预算），≥ 该值即按 #178 路径换新会话一次，话题写「旧会话已累积 N 条消息，已换新会话继续；旧会话已归档。」；宿主不给 message_count 则不触发（不猜）。依据：现网出事会话 733 条。
- transcriptOversizedRows 整数 50–100000，默认 400，单位「行」：请求 80 行时宿主一页返回达到该行数即判会话过大。
- chiefBuildingResweepMinutes 整数 0–1440，默认 15，单位分钟，0 = 关：building / reviewing 且关口不属用户的卡，在 AUTO 话题、总管空闲、卡片超过该时长未变、执行/审查会话该时长内无事件且宿主确认未在工作（无法确认则不判，交给停滞看门狗）时，对账唤醒总管（reason stall_resweep，唤醒词带阶段、最近错误与处置指引）；键沿用 #179 时间桶 `<phase>:resweep:<todoId>:<桶>`，每轮次（阶段+会话+run id）至多 chiefGateResweepMax 次，之后时间线写一次「停滞重扫已唤醒总管 n 次…已停止自动重扫」；不写任何阶段或关口字段。
- settleResumeOnReload 布尔，默认 true（F）：插件重载不吞在飞结算，记录写在 pending_settles 表（字段见下）。门禁中止（aborted、rc=130）永不写入 testRc、不改卡片阶段，只写时间线「门禁被插件重载中止，重载后重跑」并保留记录。新实例在对账开头续结算，并在库里认领（同卡 10 秒内只认一次），超过 24 小时或已满 3 次则写一行时间线说明后停止；卡片出现新一轮运行（发消息、重试、重派）即结束该记录。false = 关（旧行为：结算被丢弃，只有停滞看门狗兜底）。

待结算表 pending_settles（#181 F，新增表，CREATE TABLE IF NOT EXISTS，不改任何旧表；每卡至多一行；结算结束或卡片出现新一轮运行即删除）：
- todo_id TEXT 主键，必填：卡片 id。
- user_id TEXT、profile TEXT，必填：run.identity 分区。
- session_id TEXT，默认 ''：本轮执行/审查会话 id。
- run_id TEXT，默认 ''：本轮 run id（与 session_id、phase 一起定义「同一轮」，三者任一变化即视为新一轮、计数归零）。
- phase TEXT，默认 'building'：本轮所处阶段，building 或 reviewing。
- stage TEXT，默认 'gate'：gate = 门禁开跑前预写 / 门禁被中止；finalize = 已拿到真实门禁结果、正在写卡；expired = 记录超过 24 小时，不再自动续；stopped = 已自动续满 3 次。expired / stopped 的行保留，防止别的路径自己再结算这一轮。
- tail TEXT，默认 ''，至多 500 字符：本轮工作树指纹 `<head sha>:<tree sha>`。
- attempts INTEGER，默认 0，范围 0–3：已自动续结算次数；被不满 10 秒的下一次重载打断的那次退还。
- note TEXT，默认 ''，至多 500 字符：reload / aborted / rc=N。
- created_at、updated_at INTEGER，必填，单位毫秒；resumed_at INTEGER，默认 0，单位毫秒：最近一次续结算认领时间（同卡 10 秒内只能认领一次）。

总管唤醒可靠投递（#247）配置（plugin.json configSchema，均默认开，关闭即回到 #247 之前的行为）：
- chiefWakeLedger 布尔，默认 true：唤醒账本（wake_deliveries 表，字段见下）。总管被卡片唤醒时，唤醒轮开跑或进队列前先写一行 pending；只有携带它的那一轮以带正文的助手回复结束才置 settled。空回复、读不到回复、运行结束事件丢失（插件重载）、会话 id 对不上都保持 pending。对账循环里，pending 超过 chiefWakeLedgerStaleSeconds、内存里没人在管（不在飞、不在队列、不在结算中、#179 重试不在退避）且总管空闲的行，用同一唤醒键、原唤醒正文重新投递一次，话题与卡片时间线各写一条「总管唤醒未落地（<原因>；<为什么>），已自动重新投递（唤醒重投第 n/3 次）。」；最多投递 4 次（含 #179 重试），超过 24 小时或次数用完各写一条说明后置 abandoned；同一键 10 秒内只认领一次重投，被不满 10 秒的重载打断的那次退还次数。卡片已离开唤醒时的阶段/关口则直接作废（superseded，不提示）。同一开关下：唤醒轮失败换模型重试时重放唤醒正文（不再重放旧的人类消息）；chat.run.stopped 且没人要求停止（用户停止、插队发送、置顶、轮询守卫、循环守卫都会记下停止意图）的唤醒轮不清重试计数，账本保持 pending，并在话题与卡片时间线写「唤醒未完成（会话被停止…）：唤醒已交回唤醒账本，总管空闲约 90 秒后自动重新投递。」；用户发消息、message_todo、startBuild 视为人工接手，相关 pending 行置 abandoned（按 run.identity 的 user_id/profile 分区查询）。停止意图保留 5 分钟、被下一个 stopped 事件取走；用户停止时插件不知道有回合在跑（话题非运行、无启动中、会话活动非运行）记下的意图，在下一个总管回合开跑时作废（#249），停在跑回合的意图不受影响。false = 回滚：不写行、不重投、换模型重放最后一条人类消息、任何停止都结束唤醒。
- chiefEmptyReplyResumeMax 整数 0–5，默认 2，单位「次/话题」：总管一轮正常结束但没有回复（转录末尾是工具结果或空的助手消息）时自动续跑，第 1 次等 20 秒、之后每次等 90 秒（走话题队列，不阻塞当前对账），本轮携带的唤醒随续跑一起带上、账本保持 pending。计数独立于 announce/只读续跑（不占 chief_idle_json 的 resumes），只在内存，有回复或用户发消息即清零；人工接手（用户发消息；message_todo / startBuild 且续跑携带的唤醒都属于该卡）时，还在队列里等待的那条续跑提示按插件入队时记下的队列项 id 删除，不再投给总管，其他队列项不动（#249，只在内存记 id，重载后不追删）；空转熔断（#105）已触发时不续跑。每次续跑话题与卡片时间线各写一条「#N 总管模型返回了空回复（<模型>），本轮没有结论：20 秒后自动续跑（空回复续跑第 1/2 次）。」；用完后只写一次「…已自动续跑 2 次仍没有结论，停止自动续跑，需要人工介入：发「继续」重试，或在设置里换总管模型。」并把账本行置 abandoned。0 = 回滚：只写原来的被动提示。
- chiefWakeLedgerStaleSeconds 整数 30–600，默认 90，单位秒（越界取边界）：账本行自最近一次投递起保持 pending 多久后才允许对账重投。

唤醒账本表 wake_deliveries（#247，新增表，CREATE TABLE IF NOT EXISTS，索引 (user_id, profile, state)，不改任何旧表；与 wake_log 分工：wake_log 是「这次唤醒发过没有」的去重键，本表是「这次唤醒有没有落地成一次有结论的回合」；settled/abandoned 行 7 天后清理，pending 行不清理）：
- wake_key TEXT 主键，必填：唤醒键（与 wake_log 同一个键）。
- todo_id、topic_id TEXT，必填：卡片与被唤醒的话题。
- user_id、profile TEXT，必填：run.identity 分区。
- session_id TEXT，默认 ''：最近一次投递所在总管会话。写行时（直接开跑与进队列都一样）取话题当时的 topic.chiefSessionId（话题还没有总管会话时为 ''）；排队的唤醒被队列送出开跑后，再改写为送出时话题的总管会话（markWakeDeliveriesLaunched）。
- reason TEXT，默认 ''：唤醒原因（review_approved、merged、gate_resweep…）。
- phase、gate_kind TEXT，默认 ''：唤醒时卡片的阶段与关口；卡片离开即作废。
- wake_text TEXT，默认 ''：唤醒正文（不含近况摘要），用于换模型重放与重投。
- attempt INTEGER，默认 1：已投递次数（含 #179 重试与账本重投），达到 4 即停止。
- state TEXT，默认 'pending'：pending / settled / abandoned。
- created_at、launched_at INTEGER，必填，单位毫秒：首次写入 / 最近一次投递；settled_at INTEGER，默认 0，单位毫秒；resumed_at INTEGER，默认 0，单位毫秒：最近一次重投认领时间（同键 10 秒内只认领一次）。
- note TEXT，默认 ''，至多 300 字符：结论或去向（replied、replied-reconciled、stopped、empty-reply n/m、empty-reply-exhausted、failed: …、failover: …、failed-3x: …、stopped: <意图>、tools-missing、person-took-over、superseded、expired、attempts-used-up、card-gone、topic-gone、topic-archived、no-chief-session）。

「这条回复还在同步」自动重试与取证（#182）：
- plugin.json configSchema heldReplyRetrySchedule 布尔，默认 true：回复暂存期间页面在回合结束后 2.5/6/10/15/22/30/40/55/70/85 秒各同步一次（不带 deep），一次只跑一个，首个「已保存」即停；快照未应用（applied=false）或出错按未解决处理继续下一档。false = 回滚到旧的 2.5 秒、6 秒两次。页面在第一次出现暂存回复时从 get-held-reply-trace 读一次（挂载时不发），读不到按 true。8 秒显示「还在同步」、90 秒转 unmatched 的阈值不变，服务端同步链路不变。
- 同轮次兜底：严格匹配留下尾巴时，本轮（宿主 id 大于回合边界，否则 createdAt ≥ startedAt−5 秒）任一 Chief 消息与剩余流式文本归一化（去 Markdown 标记与空白）后满足其一即视为已保存：字符二元组 Dice 相似度 ≥ 0.9；是流式文本前缀、≥ 400 字符且有截断证据（原文 ≥ 20000 字符即宿主截断长度，或 ≥ 归一化流式文本的 50%；已保存的过程说明只是开头、远不到一半，不算，未保存的答复仍显示为「还在同步」）；长度 ≥ 流式的 90% 且首尾各 60 字符一致。严格匹配漏掉的消息三条都试；严格匹配到的最后一条只认前缀那条（避免「长过程说明 + 未保存的短结论」被相似度吞掉）。本轮没有任何新 Chief 消息时仍为 missing-on-server。
- RPC record-held-reply-trace（输入 { entry }，输出 { size }，size 0–50）与 get-held-reply-trace（只读，输入 null，输出 { entries ≤50 条、旧在前, retryScheduleEnabled }）。entry 必填 at（Unix 毫秒）、event（turn.end / held.pending / held.retry / held.retry.result / held.unmatched / held.cleared）、topicId（≤120 字符）、streamChars（字符数）、waitedMs（回合结束后毫秒数）；可选 savedHit、applied（仅 retry.result）、attempt（自动重试第几次，从 1 起）、source（auto / manual）。其他字段一律拒绝，不含任何消息正文。服务端按 run.identity 的用户+profile 各留最新 50 条、最多 16 组，只在内存，插件重载即清空，不写库。页面另在 window.__ekkoHeldReplyTrace 常驻同样的 50 条，不需要开 ekko_todo_debug_stream。

消息落位与顺序自愈（#183）：
- 新消息只追加：带数字宿主 id 的消息，若 createdAt ≥ 话题（热表+冷表）最新 created_at − 5 秒，即为新消息，seq = 最大 seq + 1，不挪动任何行；只有宿主 id 更大、且比它早不超过 30 分钟的行（同一轮内的宿主序倒置，#139）才让它插到前面。更早的大 id 行（另一套 id 空间写入的、过期的）一律跳过。createdAt 早于话题最新行 5 秒以上的是补历史，仍按宿主 id 插入。pending_bind 的配对与消耗不变，无存储字段变化。
- plugin.json configSchema topicSeqSelfHeal 布尔，默认 true：插件加载时，对「有 chief 行、最后一条 chief 之后还有 human 行（send_error 为空，冷表也算）、且最后 chief 之后多于 20 行」的话题，若按 (created_at, rowid) 排序会让最后一条 chief 后移，就按该顺序把整个话题（含冷表行）重排为 1..N，并追加一条 system 行「已修正消息顺序…」、写插件日志。其余话题（含已按时间排好、末尾只是一条没回答的问题）一行都不写；第二次加载也不写。false = 不做加载时自愈。
- RPC audit-topic-seq（只读，输入 null）：输出 { checkedTopics, topics, selfHeal }。topics 为调用者 run.identity 下「最后 chief 之后还有 human」的话题，按 offset 从大到小：topicId、title（缺省 ''）、maxSeq、lastChiefSeq（≥1）、offset = maxSeq − lastChiefSeq、humansAfterLastChief（≥1）、buried（offset > 20）。selfHeal：enabled、healedTopics、writes（本次加载自愈写入行数，正常库为 0）。
- 离线脚本 scripts/repair-topic-transcript.mjs：默认写空 host_message_id，按「种类 + 去空白归一化文本 + 10 分钟内」去重，早于话题最老热行的宿主行不处理。--trust-host-ids 才写宿主行号，且每条都须严格落在时间上前后两条话题行的数字宿主 id 之间，任一条不满足整批拒绝（退出码 1）。--json 输出计划/结果；运行结束打印话题尾部 5 行。脚本不触发自愈。

过早交回催促与红门禁回流（#205）配置（plugin.json configSchema）。两个开关互相独立，都在编排器创建时读一次（改后要插件重载才生效）；只多两个可选的 todos.evidence 键，不加列、不改表、无需迁移、不升版本。判定条件、时间线文案、催促发不出去时的处理见 docs/CONTRACTS.md「Premature hand-back and red-gate return (#205…)」一段，这里不重复：
- prematureYieldNudge 布尔，默认 true：构建轮有改动（HEAD 或工作树 tree 离开本轮基线）但最后一条回复以执行者自己的下一步打算收尾时，在测试门禁开跑前让同一会话把说到的事做完再交回，卡保持 building。false = 回滚：不评估这条规则、不写 yieldNudges、不发指令、不写时间线。
- testGateAutoFix 布尔，默认 true：AUTO 话题里构建轮的测试门禁退出码非 0（非部署卡、本轮未被停止）时，把门禁摘要和前 5 个失败用例名发回同一构建会话修一次，卡保持 building；第二次红照旧停在用户的合并关口。false = 回滚：首次红直接进用户关口、不写 testFixNudges、不发指令、不写这条规则的时间线。
- todos.evidence.yieldNudges 整数，可选，缺省 = 0，范围 0–1，单位「次」（上限固定为 1，不可配）：这张卡已催过几次过早交回。产出被接受（到达构建关口，或按文本交付结算）时清零；失败轮与空转轮不清零。
- todos.evidence.testFixNudges 整数，可选，缺省 = 0，范围 0–1，单位「次」（上限固定为 1，不可配）：这张卡已把红门禁自动发回几次。只有门禁通过（退出码 0）的一轮才清零；红着停在用户关口的卡保持 1。
- 开关关掉后，库里已有的值原样保留，不再参与判定。

审查运行失败自动重派（AUTO 少人工干预）配置（plugin.json configSchema）。编排器创建时读一次；只多一个可选的 todos.evidence 键，不加列、不改表、无需迁移：
- reviewFailAutoRetry 布尔，默认 true：AUTO 话题里独立审查的运行失败（会话异常结束，结论为 review_failed，没有人读过代码；被停止的审查、卡上有未答复问题时不算）时，平台自动重派一次独立审查，卡回到 reviewing，不唤醒总管。连续第二次失败照旧停在用户关口（gateKind review_failed）。重派发不出去时把这一次机会还回去，卡停在用户关口并写一条时间线。false = 回滚：首次失败直接进用户关口、不写 reviewFailRetries、不派发、不写这条规则的时间线。
- todos.evidence.reviewFailRetries 整数，可选，缺省 = 0，范围 0–1，单位「次」（上限固定为 1，不可配）：这张卡在当前这串连续失败里已自动重派过几次审查。审查给出结论（通过或需修改）时清零；连续失败停在用户关口的卡保持 1，之后人工或总管重派的审查再失败不会再自动重派。

## `list-card-skills`（#240，只读）

入参 `listCardSkillsInput`：`todoId`（字符串，必填，1–120 字符）。按 `run.identity` 分区，卡不存在或属于别的用户 / profile 时报 `Todo not found`。

| 字段 | 类型 | 必填 | 默认 | 含义 |
| --- | --- | --- | --- | --- |
| `todoId` | string | 是 | — | 请求的卡片 ID。 |
| `worktreePath` | string | 是 | `''` | 卡片上记录的工作树路径；从未建过或已清空时为 `''`。 |
| `worktreePresent` | boolean | 是 | — | 路径非空且是存在的目录时为 `true`。`false` = 没有工作树（从未创建，或合并 / 清理后已删除），此时 `skills` 为 `[]`，含义是「无法列出」，不是「没有技能」。 |
| `skills` | array（≤200） | 是 | `[]` | 工作树 `.agents/skills/<dir>/SKILL.md` 的技能，按目录名排序；扫描规则同 #235 `listWorktreeSkills`（只读前 4 KB 的 frontmatter，不安全的名字与越出工作树的路径跳过）。 |
| `skills[].dir` | string | 是 | — | `.agents/skills/` 下的目录名。 |
| `skills[].name` | string | 是 | 目录名 | frontmatter 的 `name`，缺省为目录名。 |
| `skills[].description` | string | 是 | `''` | frontmatter 的 `description`。 |
| `skills[].path` | string | 是 | — | 相对工作树的路径 `.agents/skills/<dir>/SKILL.md`。 |

兼容：新增 RPC，不写任何数据，无迁移。
