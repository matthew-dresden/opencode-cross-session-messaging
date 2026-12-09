# cross-session-messaging

> [!NOTE]
> 本翻译滞后于英文 README；v1.0.1 的安全模型以英文版 README 为准。

**[English](./README.md)**

一个 [OpenCode](https://opencode.ai) **plugin**，让同一台机器上的多个 session 互相通信——无论它们是否在同一个 daemon 进程里。任何 session 都能把自己的任务概要注册到共享 registry，发现其他活跃 session，并向指定 session 发起一次**阻塞式提问**，由对方的 AI 自动生成回复。

> **状态**：核心已实现——4 个工具 + `session.deleted` 事件钩子 + TUI 面板 + 单元测试（`bun test`）+ `tsc --noEmit` 干净。

## 为什么

多 agent 编排场景下，session 之间需要跨会话交换上下文，但 OpenCode 本身没有内置的"A 问 B"原语。这个 plugin 补上这一层。

**为什么做成 in-process plugin 而不是外部 MCP server？** 外部 MCP server 的 HTTP 超时会打断长时间等待，而 in-process plugin 的 `execute()` 没有这个限制——可以阻塞数分钟等回复，传输层不会断。

**为什么用基于文件的 IPC？** Session 可能跑在不同的 daemon 进程里（比如不同终端窗口）。基于文件的传输层（`~/.local/state/opencode/messages/`）让跨 daemon 通信不需要共享服务进程。每个 daemon 运行一个 `InboxWatcher`，轮询属于自己 session 的入站请求。

## 四个工具

| 工具 | 用途 |
|---|---|
| `register_session(summary)` | 把当前 session 的任务概要注册到共享 registry |
| `list_sessions(includeSelf?)` | 读 registry，给 `ask_session` 挑目标（默认过滤掉自己；>24h 陈旧条目自动隐藏） |
| `ask_session(sessionId, question, timeoutMs?)` | 向目标 session 发问 + 等 AI 回复。**从不 throw**——所有失败路径都返回可读的错误文本 |
| `connect_relay(url, token?)` | 把本 daemon 连到 relay 服务器。安全门：必须 https（仅回环/localhost 允许 http）、host 必须在操作者维护的 `allowedRelayHosts` 白名单内、token 取自参数、`CROSS_SESSION_RELAY_TOKEN`、`RELAY_TOKEN` 或已存配置 token。拒绝时返回修复建议文本，不持久化任何内容 |

`ask_session` 默认超时 60 秒，上限 10 分钟。无论什么失败（目标不存在、超时、abort、空回复），都返回描述性错误文本，绝不抛异常。

## 工作流程

```
Session A (Daemon 1)                    Session B (Daemon 2)
────────────────────                    ────────────────────
1. ask_session(B, question)
   │
   ├─ 校验 B 在 registry 中存在
   ├─ 写 .req.json 到 messages/
   ├─ 轮询 .res.json ...                InboxWatcher 扫描 messages/
   │                                     ├─ 发现 B 的 .req.json
   │                                     ├─ 校验 daemonId 匹配
   │                                     ├─ 通过 SDK 向 B 发送 prompt
   │                                     ├─ 轮询 assistant 回复
   │                                     └─ 写 .res.json
   ├─ 读取 .res.json
   ├─ 清理两个文件
   └─ 返回回复文本
```

### 请求/响应生命周期

1. **调用方**写入 `{requestId}.req.json`，包含问题内容
2. **目标的 InboxWatcher** 拾取该文件，验证 `daemonId` 归属，通过 `client.session.promptAsync` 发送 prompt，轮询 assistant 回复
3. **目标的 InboxWatcher** 写入 `{requestId}.res.json`，包含回复（或错误）
4. **调用方**读取响应，清理两个文件

所有文件写入都使用 **temp 文件 + rename 原子替换**——读取方永远不会看到写了一半的文件。

## 存储位置

| 路径 | 用途 |
|---|---|
| `~/.local/state/opencode/agents-registry.json` | 共享 session registry（或 `$XDG_STATE_HOME/opencode/`） |
| `~/.local/state/opencode/messages/` | 基于文件的 IPC 目录，存放跨 daemon 的请求/响应文件 |

两个路径都是**用户级**（不是项目级），这样跨 git 仓库的 session 也能互相发现。

### 并发安全

- **进程内**：异步 promise 链（`writeChain`）串行化同一 daemon 进程内所有对 registry 的读-改-写操作
- **跨进程**：POSIX temp+rename 原子性保证读取方永远看不到半写文件。跨进程并发写入时 last writer wins
- **陈旧兜底**：每条 registry 条目在 `updatedAt` 上带 24h TTL，作为 `session.deleted` 事件万一漏触发时的防线

## 安全模型（v1.0.1）

中继路径（唯一离开本机的面）强制执行以下控制。本地文件 IPC 留在用户自己的状态目录内；其 registry、请求/响应、relay-config 与 token 文件均为属主只读（0600）。例外是抑制文件（`cross-session-suppressed.json`），为既有代码的明文 0644。

- **共享 token 认证**：relay 服务器在每一个数据面（`/api/*`、`/stats`、`/ws`）都要求共享 token。客户端以 `Authorization: Bearer <token>` 发送；在无法携带 header 的场合（dashboard WebSocket）用 `?token=<token>`。插件不会记录完整的 token 值；有意记录的、由 token 派生的文本是下文“掩码”所述的尾部掩码。两侧的解析顺序：
  - server：`--token`，其次 `RELAY_TOKEN`，再次状态目录里 0600 的 token 文件 `cross-session-relay-token`，最后生成并持久化一个到该文件。
  - client：`connect_relay` 的 token 参数，其次 `CROSS_SESSION_RELAY_TOKEN`，再次 `RELAY_TOKEN`，最后上次 connect 写入 `cross-session-relay.json` 的 token。客户端从不生成 token。
  生成的 token 为 256 位；操作者提供的 token 应当强度相当，且 env / token 文件通道优于会暴露在本地进程列表里的 `--token`。
- **token 内容由同一个模块（收口点）清除**（`src/redact.ts`），下列出口都会调用它。最终胜出的 token（client 端依次为 `connect_relay` 参数、`CROSS_SESSION_RELAY_TOKEN`、`RELAY_TOKEN`、配置文件里的 token；server 端依次为 `--token`、`RELAY_TOKEN`、token 文件）会在校验之前先登记到清除器，因此被拒绝的、至少 8 个字符的值也会被清除，除非登记表自己拒绝它（`registry-full`：该值没有被登记，`src/redact.test.ts` 的 “a full registry refuses ...” 断言被拒绝的密钥不会被清除）。短于 `MIN_SECRET_CHARS`（8）的值不会被登记，因为短于该长度的形式会被跳过；它的拒绝消息不包含该值。有一个出口更早：`connect_relay` 会在读取 token 之前先拒绝被主机允许列表否决的 relay URL，因此随这种 URL 一起传入的 token 参数不会被登记。在 server 端，解析中落选的来源不会被读取；在 client 端，配置文件还会被读取以获取 relay URL 与允许列表，但其中的 `token` 字段在它是胜出来源时才会被登记和校验。已登记的 token 会在下列位置被替换为 `[REDACTED]`，其 JSON 转义形式也一样（在登记表上限之内；短于 8 个字符的形式会被跳过）；长度不超过 512 个字符的 token 还会替换最多 16 个、至少 8 个字符的片段（按空白和控制字符切分后剩下的部分）及其 JSON 转义形式（`src/redact.test.ts`，“registers the value, its JSON-escaped form and the separated segments ...”）：
  - 插件日志：字段先被脱敏（字符串、键、带堆栈和 `cause` 链的 `Error` 对象），写入前成品行再被清除一次；
  - 插件在 `src/redact.ts` 之外构造的错误（它们是 `ScrubbedError` 本身或其子类，消息和 `cause` 链在构造时就被清除），以及 relay 传输层里由 `fetch` 和响应体读取器拒绝抛出的错误（`src/transport/relayFetch.ts` 把它们替换为已清除的副本：消息、名称、堆栈、`cause` 链）；
  - 工具输出文本，V1 与 V2，包括 `ask_session` 的回复；
  - relay 服务器的日志行、WebSocket 广播与快照消息及其 500 错误响应体；relay CLI 的控制台输出；以及 TUI 提示框里显示的错误文本。

  不在清除范围内：relay 服务器的 HTTP 数据响应，即 `/stats`（每台设备的 peer 数量）、`/api/poll`（排队等待该轮询客户端的消息）以及 `/api/*` 的 POST 响应（注册与注销结果、session 列表、查询、提问结果，以及 `/api/reply` 返回的 `{"ok": true}` 确认），它们包含客户端注册或发送的数据以及服务器生成的字段；提问与回复文本在经 relay 传递并进入目标 session 的过程中（工具返回给调用方的回复会清除已登记的 token）；状态目录中除插件日志和 relay 服务器日志之外的文件；以及宿主或运行时自己打印的内容。`src/redactCallSites.test.ts`（位于仓库中，不在 npm 包内）会从源码中发现日志出口、错误格式化、错误构造、throw、`fetch` 调用和工具 `execute` 的返回点，并在它发现的某处绕过收口点时失败；它匹配的模式列在其头部注释中，不覆盖其他输出路径。作为兜底，`Bearer`（不区分大小写）后接空白，再接至少 `MIN_SECRET_CHARS`（8）个字符的连续串（其中不含空白、`"`、`'`、`<`、`>`、`,`、`;`），即使该 token 没有被登记也会被清除（`src/redact.test.ts`，“scrubs an UNREGISTERED credential in Bearer form ...”）。这很重要，因为在 Node 22 上 `Headers.set` 与 `fetch` 抛出的错误消息会包含格式错误的 header 值（Bun 则不会；`src/redact.node.test.ts` 在两者下都能运行）。清除器覆盖的是已登记的 token 与 Bearer token，而非看起来像密钥的任意文本。对日志行字段的脱敏抛出异常时，代码把该行写成 `[fields dropped: redaction failed]`，而不是用原始对象代替；`src/secretLeak.test.ts` 的 “when redaction itself throws ...” 断言该行仍被写出且不含密钥的片段，没有测试断言这个占位符的字面文本。字段脱敏把嵌套深度限制在 `MAX_REDACT_DEPTH`（16）并截断环；其工作量随到达共享子结构的路径数增长，该子结构按路径逐条遍历，代码对对象或数组的宽度不设限制（读自 `src/redact.ts`，没有测试固定这两点），在发布的源码中它的输入是插件调用点传给日志器的字段对象。
  - **格式错误的 token 在加载时被拒绝**，登记表拒绝的 token 也同样被拒绝，抛出带类型的 `InvalidRelayTokenError`，消息点名来源（例如 `RELAY_TOKEN env`、`config file <path> (field "token")`、`connect_relay token argument`、`--token option`）与原因类别，而不包含值（`src/relay/tokenShape.test.ts`，“refuses ${variant.name} with a typed error ...”）。被拒绝的 token 不会被丢弃、被默认值替代，也不会被后面的来源顶替（`src/relay/tokenShape.test.ts`，“a refused token is not replaced by a lower-precedence source”）。除部分来源在本次变更之前就有的两端空白裁剪外（见下表），token 按原样返回（`adoptRelayToken`，“returns a well-formed token unchanged (no normalisation)”）。token 必须是可见 ASCII（`0x21`-`0x7E`），长度至少 `MIN_SECRET_CHARS`（8）、至多 `MAX_RELAY_TOKEN_CHARS`（512）。原因类别按代码检查的顺序为（`src/relay/token.ts`；`src/relay/tokenShape.test.ts` 对这五种单一形状分类，并固定 `too-long` 先于 `control-character`，其余顺序读自代码）：`registry-full`（不是形状问题：登记表已满时，格式正确的 token 也会这样被拒绝；它最先检查，因为 token 在检查形状之前就已登记；长于 `MAX_REGISTRY_CHARS` 的值按此报告，登记会超出预算的较短值也一样：值本身与其 JSON 转义形式都计入预算，因此转义形式与原值不同的值（例如含换行）大约在预算一半处就被拒绝为 `registry-full`，预算已被部分占用时更早，且它的各形式都不会被登记）；`too-long`；`control-character`（低于 `0x20` 或 `0x7f`：NUL、CR、LF、TAB、DEL）；`whitespace`（空格）；`non-ascii`；`too-short`（清除器忽略这么短的形式，因此这样的 token 被拒绝，而不是留下无法清除的值）。插件初始化、`connect_relay` 工具、relay 服务器启动、`RelayTransport` 构造函数与配置持久化（`writeRelayUrl`）都应用该规则。插件初始化即使没有保存 relay URL 也会读取生效的 token，因此环境变量或配置文件里的 token 被拒绝时，插件初始化会抛出带类型的 `InvalidRelayTokenError`。抛出的位置取决于 relay URL：存在通过策略的 relay URL（已保存的，或来自 `CROSS_SESSION_RELAY_URL` 的）时，抛出发生在读取 token（`getRelayToken()`）时，早于文件 IPC 收件箱监视器（一个定时器）的启动；没有 relay URL，或策略拒绝该 URL 时，抛出发生在策略摘要读取 token 时，此时收件箱监视器已经启动，且没有代码把它释放。测试 `init refuses a malformed stored token with a typed error naming the config file, without echoing it` 固定了无 URL 情形下的抛出；监视器的状态来自对 `src/index.ts` 的阅读，没有测试固定。运行期间配置轮询器发现 token 被拒绝时，只要拒绝文本与上一次记录的不同就会记录（`plugin:poller:relay-token-refused`，detail 会点明原因类别：格式错误或登记表已满）；没有拒绝的轮询周期会重置这一记忆，因此 token 恢复后再次出错会被再次记录（`src/index.policy.test.ts`，“the refusal is logged again when the token is fixed and then breaks again”）。当前传输保持不变。8-15 个字符的 token 被接受；`connect_relay` 与 relay 服务器启动会给出原有的弱 token 警告。

    | 来源 | 两端空白 | 空值 |
    |---|---|---|
    | `--token`（server） | 裁剪 | 裁剪后视为未设置：改用下一个来源 |
    | `RELAY_TOKEN` 环境变量（server 与 client） | 裁剪 | 裁剪后视为未设置：改用下一个来源 |
    | `CROSS_SESSION_RELAY_TOKEN` 环境变量（client） | 裁剪 | 裁剪后视为未设置：改用下一个来源 |
    | token 文件 `cross-session-relay-token`（server） | 裁剪 | 裁剪后视为未设置：生成一个 token |
    | `connect_relay` 的 token 参数 | 不裁剪：被拒绝（`whitespace` 或 `control-character`） | V1 工具把 `""` 拒绝为 `too-short`；V2 定义会丢弃空字符串，因此视为未提供（读自 `src/v2Tools.ts`，没有测试固定 V2 这一半） |
    | `cross-session-relay.json` 中的 `token`（client） | 不裁剪：被拒绝 | `""` 视为未设置；由空白组成的值被拒绝（由空格组成时为 `whitespace`，含制表符或换行时为 `control-character`） |
    | `writeRelayUrl` 的 token 参数与 `RelayTransport` 构造函数 | 不裁剪：被拒绝 | `""` 被拒绝为 `too-short` |
  - **登记表上限，失败即关闭**：最多 `MAX_REGISTRY_ENTRIES`（4096）个字符串和 `MAX_REGISTRY_CHARS`（1048576）个字符（值与其 JSON 转义形式都计入），单个密钥最多 `MAX_SEGMENTS_PER_SECRET`（16）个分段。它是进程级的，且不淘汰条目（被淘汰的密钥会重新变得可泄露；`src/redact.test.ts`，“a full registry refuses with a typed error, leaves the refused secret unregistered, and keeps scrubbing the secrets it already holds”；“accepts MAX_REGISTRY_ENTRIES entries, refuses the next ...”；“accepts secrets up to a total of MAX_REGISTRY_CHARS characters ...”）：会超出上限的登记被拒绝为 `registry-full`，登记表保持原样；重启宿主即可清空。
  - **掩码**：掩码函数是 `maskSecret`（调用点测试会标记其他位置对 token 命名的值做切片）。短于 `MASK_MIN_LENGTH`（16）个字符的密钥显示 `****`；16 个字符或更长的显示 `****...` 加最后 `MASK_VISIBLE_CHARS`（4）个字符（按 Unicode 码点），不显示开头字符（`src/redact.test.ts` 的 `maskSecret` 测试）。在发布的源码中，`maskSecret` 由 relay 传输层的 `relay:transport:init` 日志行调用（`src/redactCallSites.test.ts`，“the shipped sources call maskSecret from src/transport/relay.ts ...”），其 `tokenHint` 字段为：不足 16 个字符的 token 以及未配置 token 时为 `****`，16 个字符及以上为 `****...` 加最后 4 个字符。数值常量在 `src/constants.ts`。
- **默认回环绑定**：除非操作者显式传 `--host`，relay 绑定 `127.0.0.1`；绑定更宽的接口是操作者的明确决定。
- **主机 allowlist**：`connect_relay` 只接受 host 在 relay 配置文件（`cross-session-relay.json`）的 `allowedRelayHosts` 白名单里的 relay URL。空白名单拒绝一切 connect。拒绝时点名违规 host 与配置路径，方便操作者修复。白名单不可通过任何工具写入：调用方的模型永远无法自行放宽自己的 relay 权限。
- **https 强制**：明文 `http` 仅接受回环/localhost relay（本地开发例外）；其余 relay URL 必须使用 https。插件初始化与配置轮询器执行同一策略。

## TUI 插件

包还导出了一个 TUI 插件（`tui.tsx`），给 OpenCode TUI 添加两个斜杠命令：

| 命令 | 功能 |
|---|---|
| `/peers` | 打开可导航的对话框，列出所有已注册 session。按回车复制 session 信息（含 `ask_session` 模板）到剪贴板 |
| `/register` | 打开输入框，为当前 session 注册任务概要 |

## 安装

本包在同一个入口同时提供两种插件形态：opencode v2 宿主调用 `setup()`，
v1 宿主（>= 1.18.29）调用 `server()`。

### 插件（工具 + inbox watcher）

加到 `~/.config/opencode/opencode.json`（v2 配置使用 `plugins` 键）：

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@matthew-dresden/opencode-cross-session-messaging"]
}
```

### TUI（可选——`/peers`、`/register`、`/relay`、`/join` 命令）

TUI 插件面向 opencode **v2** CLI 插件 API。加到
`~/.config/opencode/cli.json`：

```json
{
  "plugins": ["@matthew-dresden/opencode-cross-session-messaging/tui"]
}
```

v1 的 `tui.json` 插件入口不再支持：`tui.tsx` 导入
`@opencode/plugin/tui`，由 v2 CLI 宿主在运行时解析。

改完配置**完全退出并重新打开** OpenCode。

## 开发

```bash
bun install
bun run typecheck    # tsc --noEmit
bun test
```

## 目录结构

```
src/                         # 不完整：relay/、transport/、config.ts、relayPolicy.ts 等未列出
├── index.ts                 # 入口——PluginModule 默认导出
├── constants.ts             # PLUGIN_ID、超时、退避、TTL、文件布局常量
├── types.ts                 # RegistryEntry / Registry / 参数接口 / Error 子类
├── xdg.ts                   # XDG_STATE_HOME 解析 + getRegistryPath()
├── logger.ts                # 带 PLUGIN_ID 标签的日志辅助（脱敏字段，写入前清除成品行）
├── redact.ts                # 密钥清除收口点：登记表、scrub、ScrubbedError、maskSecret
├── registry.ts              # 原子文件 I/O + 进程内 mutex 链
├── fileTransport.ts         # 基于文件的 IPC：请求/响应文件的写入、读取、轮询
├── inbox.ts                 # InboxWatcher——轮询 messages/ 目录，处理入站请求
├── askAndWaitForReply.ts    # 发送 prompt + 轮询 assistant 回复（通过 SDK）
├── eventHooks.ts            # session.deleted 事件处理器工厂
├── abort.ts                 # AbortSignal 工具（abortableSleep、withAbortCleanup、AbortError）
└── tools/
    ├── registerSession.ts   # 工具：register_session
    ├── listSessions.ts      # 工具：list_sessions
    └── askSession.ts        # 工具：ask_session（基于文件 IPC 的编排器）
tui.tsx                      # TUI 插件——/peers 对话框 + /register 输入框（SolidJS）
SKILL.md                     # LLM 使用指南（skill 定义）
test/manual/
└── MANUAL_TEST_PLAN.md      # 5 场景 E2E 手工测试计划
```

### 模块依赖图

```
tools/registerSession.ts → logger.ts, redact.ts, transport/interface.ts
tools/listSessions.ts    → logger.ts, redact.ts, transport/interface.ts, types.ts, tools/registerSession.ts
tools/askSession.ts      → constants.ts, logger.ts, redact.ts, transport/interface.ts, types.ts
fileTransport.ts         → abort.ts, constants.ts, types.ts, xdg.ts
inbox.ts                 → askAndWaitForReply.ts, constants.ts, fileTransport.ts, logger.ts, redact.ts, registry.ts
eventHooks.ts            → logger.ts, redact.ts, transport/interface.ts, v2types.ts
askAndWaitForReply.ts    → abort.ts, constants.ts, types.ts
registry.ts              → constants.ts, redact.ts, types.ts, xdg.ts
logger.ts                → constants.ts, redact.ts, xdg.ts
xdg.ts                   → constants.ts, redact.ts
abort.ts, types.ts       → redact.ts
redact.ts                → constants.ts
constants.ts             （不引用本仓库的模块）
```

各行列出所标文件引用的本仓库模块（包含仅类型引用），取自其 import 语句。此图并不完整：被画成节点的就是列出的这些模块。`src/redact.ts` 还被 `index.ts`、`v2Tools.ts`、`tools/connectRelay.ts`、`relay/cli.ts`、`relay/server.ts`、`relay/token.ts`、`transport/delegating.ts`、`transport/relay.ts`、`transport/relayFetch.ts` 与 `tui.tsx` 引用；`config.ts` 引用 `relay/token.ts`。

## 已知限制

- **无死锁检测**——如果 A 等 B、B 又反过来问 A，两边会各自超时失败，不会立即报错。MVP 阶段用超时兜底，不做主动环检测。
- **无鉴权**——默认单用户可信环境，任何知道 sessionId 的 session 都能发消息。多用户/多租户场景需要重新设计。
- **无消息队列**——一次 `ask_session` 从头到尾是一次原子请求，不做排队/重试。
- **无跨会话历史**——每次 `ask_session` 对目标而言是全新的一次任务——被问的 session **完全看不到**提问方的会话历史。所以 `question` 参数**必须自包含**（把背景、代码片段、约束都写在里面）。
- **基于轮询**——inbox watcher 和响应轮询都用定时器（分别为 1s 和 500ms），不用文件系统事件。对当前预期流量够用。

## 相关文档

- [`SKILL.md`](./SKILL.md) — LLM 使用指南，规定何时调用哪个工具、如何写自包含的 question、常见坑
- [`test/manual/MANUAL_TEST_PLAN.md`](./test/manual/MANUAL_TEST_PLAN.md) — 5 个真实 OpenCode 环境下的端到端场景脚本

## License

MIT
