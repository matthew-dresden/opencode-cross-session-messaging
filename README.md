# cross-session-messaging

**[中文文档](./README.zh-CN.md)**

An [OpenCode](https://opencode.ai) **plugin** that lets multiple sessions on the same machine communicate with each other — regardless of whether they share the same daemon process. Any session can register its task summary to a shared registry, discover other active sessions, and send a **blocking question** to a target session, which automatically generates an AI reply.

> **Status**: Core implemented: 4 tools + `session.deleted` event hook + TUI panel + unit tests (`bun test`) + clean `tsc --noEmit`.

## Why

In multi-agent orchestration scenarios, sessions need to exchange context across conversations, but OpenCode has no built-in "A asks B" primitive. This plugin fills that gap.

**Why an in-process plugin instead of an external MCP server?** External MCP servers have HTTP timeouts that interrupt long waits. An in-process plugin's `execute()` has no such limitation — it can block for minutes waiting for a reply without the transport layer disconnecting.

**Why file-based IPC?** Sessions may run in different daemon processes (e.g., different terminal windows). The file-based transport layer (`~/.local/state/opencode/messages/`) enables cross-daemon communication without a shared service process. Each daemon runs an `InboxWatcher` that polls for inbound requests belonging to its sessions.

## Four Tools

| Tool | Purpose |
|---|---|
| `register_session(summary)` | Register the current session's task summary to the shared registry |
| `list_sessions(includeSelf?)` | Read the registry to pick targets for `ask_session` (excludes self by default; entries older than 24h are auto-hidden) |
| `ask_session(sessionId, question, timeoutMs?)` | Send a question to the target session and wait for an AI reply. **Never throws** — all failure paths return readable error text |
| `connect_relay(url, token?)` | Connect this daemon to a relay server. Security gate: https required (http only for loopback/localhost), host must be on the operator-managed `allowedRelayHosts` allowlist, token from the argument, `CROSS_SESSION_RELAY_TOKEN`, `RELAY_TOKEN`, or the stored config token. Refusals return remediation text and persist nothing |

`ask_session` defaults to a 60-second timeout with a 10-minute maximum. Regardless of the failure type (target not found, timeout, abort, empty reply), it returns descriptive error text and never throws exceptions.

## Workflow

```
Session A (Daemon 1)                    Session B (Daemon 2)
────────────────────                    ────────────────────
1. ask_session(B, question)
   │
   ├─ Validate B exists in registry
   ├─ Write .req.json to messages/
   ├─ Poll for .res.json ...            InboxWatcher scans messages/
   │                                     ├─ Discovers B's .req.json
   │                                     ├─ Validates daemonId ownership
   │                                     ├─ Sends prompt via SDK
   │                                     ├─ Polls for assistant reply
   │                                     └─ Writes .res.json
   ├─ Reads .res.json
   ├─ Cleans up both files
   └─ Returns reply text
```

### Request/Response Lifecycle

1. **Caller** writes `{requestId}.req.json` containing the question
2. **Target's InboxWatcher** picks up the file, validates `daemonId` ownership, sends the prompt via `client.session.promptAsync`, and polls for the assistant reply
3. **Target's InboxWatcher** writes `{requestId}.res.json` containing the reply (or error)
4. **Caller** reads the response and cleans up both files

All registry, request/response, relay-config, and token file writes use **temp file + rename atomic swap**, so readers never see partially written files. (The suppression file is a single small plain write.)

## Storage Locations

| Path | Purpose |
|---|---|
| `~/.local/state/opencode/agents-registry.json` | Shared session registry (or `$XDG_STATE_HOME/opencode/`) |
| `~/.local/state/opencode/messages/` | File-based IPC directory for cross-daemon request/response files |

Both paths are **user-level** (not project-level), so sessions across different git repos can discover each other.

### Concurrency Safety

- **In-process**: An async promise chain (`writeChain`) serializes all read-modify-write operations on the registry within the same daemon process
- **Cross-process**: POSIX temp+rename atomicity ensures readers never see partially written files. Concurrent cross-process writes use last-writer-wins
- **Staleness fallback**: Each registry entry has a 24h TTL on `updatedAt`, serving as a safety net in case `session.deleted` events are missed

## Security Model (v1.0.1)

The relay path (the only surface that leaves the machine) enforces the
controls below. Local file IPC stays on the user's own state directory; its
registry, request/response, relay-config, and token files are owner-only
(0600). The exception is the suppression file
(`cross-session-suppressed.json`), which is plain 0644 pre-existing code.

- **Shared-token auth**: the relay server requires the shared token on every
  data surface (`/api/*`, `/stats`, `/ws`). Clients send
  `Authorization: Bearer <token>`, or `?token=<token>` where headers are not
  available (dashboard WebSocket). The plugin does not log the full token value;
  the one deliberate log of token-derived text is the masked tail described
  under Masking below.
  Resolution is per side:
  - server: `--token`, then `RELAY_TOKEN`, then the 0600 token file
    `cross-session-relay-token` in the state directory, then generate and
    persist one to that file.
  - client: the `connect_relay` token argument, then
    `CROSS_SESSION_RELAY_TOKEN`, then `RELAY_TOKEN`, then the token stored
    in `cross-session-relay.json` by a previous connect. The client never
    generates a token.
  Generated tokens are 256-bit; operator-supplied tokens should be
  comparable in strength, and the env or token-file channels are preferred
  over `--token`, which is visible in the local process list.
- **Token material is scrubbed by one module, the choke point** (`src/redact.ts`),
  which the sinks listed below call.
  The token that wins resolution (on the client the `connect_relay` argument,
  `CROSS_SESSION_RELAY_TOKEN`, `RELAY_TOKEN`, then the config-file token; on
  the server `--token`, `RELAY_TOKEN`, then the token file) is registered
  with the scrubber before it is validated, so a refused value of 8 or more
  characters is scrubbed too, unless the registry refuses it (`registry-full`:
  the value is not registered, and `src/redact.test.ts` "a full registry
  refuses ..." asserts the refused secret is not scrubbed). A value under `MIN_SECRET_CHARS` (8) is not
  registered, because forms shorter than that are skipped; the refusal
  message does not carry it. One exit comes earlier: `connect_relay` refuses
  a relay URL that the host allowlist rejects before it reads a token, so a
  token argument sent with such a URL is not registered. On the server a
  source that loses resolution is not read. On the client the config file is
  also read for the relay URL and the allowlist, but its `token` field is
  registered and validated when it is the winning source. A registered token
  is replaced by `[REDACTED]` in the places below, as is its JSON-escaped form
  (within the registry limits; a form shorter than 8 characters is skipped)
  and, for a token of up to 512 characters, up to 16 segments of 8 or more
  characters (the pieces left after splitting on whitespace and control
  characters), with their JSON-escaped forms (`src/redact.test.ts`,
  "registers the value, its JSON-escaped form and the separated segments ..."):
  - the plugin log: fields are redacted (strings, keys, `Error` objects with
    their stack and `cause` chain) and the finished line is scrubbed again
    before it is written;
  - errors the plugin constructs outside `src/redact.ts`, which are
    `ScrubbedError` itself or a subclass of it (message and `cause` chain
    scrubbed at construction), and errors rejected by `fetch` and by the
    response body readers in the relay transport, which
    `src/transport/relayFetch.ts` replaces with scrubbed copies (message,
    name, stack, `cause` chain);
  - tool output text, V1 and V2, `ask_session` replies included;
  - the relay server's log lines, its WebSocket broadcast and snapshot
    messages and its 500 error body; the relay CLI's console output; and the
    error text shown in TUI toasts.

  Not scrubbed: the relay server's HTTP data responses, namely `/stats`
  (per-device peer counts), `/api/poll` (the messages queued for the polling
  client) and the `/api/*` POST replies (register and unregister results,
  session lists, lookups, ask results and the `{"ok": true}` acknowledgement
  of `/api/reply`), which contain what clients registered or sent plus
  server-generated fields; the question and reply text in transit through the
  relay and into the target session (the reply the tool returns to the caller
  is scrubbed of registered tokens); the files in the state directory other
  than the plugin and relay server logs; and what the host or runtime prints
  itself.
  `src/redactCallSites.test.ts` (it lives in the repository, not in the npm
  package) discovers the log sinks, error formatting, error constructions,
  throws, `fetch` calls and tool `execute` returns in the source and fails if
  a site it finds bypasses the choke point; its header lists the patterns it
  matches, and it does not cover other emit paths. As a backstop, `Bearer`
  (matched case-insensitively), whitespace and then a run of at least
  `MIN_SECRET_CHARS` (8) characters that holds no whitespace, `"`, `'`, `<`,
  `>`, `,` or `;`, is scrubbed even when that token was not registered
  (`src/redact.test.ts`, "scrubs an UNREGISTERED credential in Bearer form
  ..."). This matters because on Node 22 `Headers.set` and `fetch` throw an
  error whose message contains a malformed header value (Bun's does not;
  `src/redact.node.test.ts` runs under both). The scrubber covers registered
  tokens and Bearer tokens, not arbitrary secret-looking text. When
  redacting a log line's fields throws, the code writes the line with
  `[fields dropped: redaction failed]` instead of the raw object;
  `src/secretLeak.test.ts` "when redaction itself throws ..." asserts that
  the line is still written and carries no fragment of the secret, and no
  test asserts the literal placeholder. Field redaction caps nesting depth at
  `MAX_REDACT_DEPTH` (16) and cuts cycles; its work grows with the number of
  paths to a shared sub-structure, which is walked once per path, and the
  code applies no width limit to an object or array (read from
  `src/redact.ts`; no test pins either). In the shipped sources its input is
  the field object a plugin call site passes to the logger.
  - **Malformed tokens are refused** at load, and a token the scrubber
    registry refuses is refused the same way, with a typed
    `InvalidRelayTokenError` whose message names the source (for example
    `RELAY_TOKEN env`, `config file <path> (field "token")`,
    `connect_relay token argument`, `--token option`) and a reason class, not
    the value (`src/relay/tokenShape.test.ts`, "refuses ${variant.name} with a
    typed error ..."). A refused token is not dropped, defaulted or replaced
    by a later source (`src/relay/tokenShape.test.ts`, "a refused token is not
    replaced by a lower-precedence source"). Besides the surrounding-whitespace
    trim that some sources applied before this change (table below), a token
    is returned as given (`adoptRelayToken`, "returns a well-formed token
    unchanged (no normalisation)").
    A token must be visible ASCII (`0x21`-`0x7E`), at least
    `MIN_SECRET_CHARS` (8) and at most `MAX_RELAY_TOKEN_CHARS` (512)
    characters. Reason classes, in the order the code checks them
    (`src/relay/token.ts`; `src/relay/tokenShape.test.ts` classifies the five
    single shapes and pins that `too-long` comes before `control-character`,
    and the rest of the order is read from the code):
    `registry-full` (not a shape problem: a well-formed token is refused this
    way when the scrubber registry is full; it is checked first, because the
    token is registered before its shape is checked; a value longer than
    `MAX_REGISTRY_CHARS` is reported this way, and so is a smaller one whose
    registration would exceed the budget: the value and its JSON-escaped form
    both count against it, so a value whose escaped form differs from it (a
    newline, for example) is refused as `registry-full` at about half the
    budget, or earlier when the budget is partly used, and its forms are not
    registered); `too-long`; `control-character` (below `0x20` or
    `0x7f`: NUL, CR, LF, TAB, DEL); `whitespace` (a space); `non-ascii`;
    `too-short` (the scrubber ignores forms that short, so such a token is
    refused rather than left unscrubbable). Plugin init, the `connect_relay`
    tool, the relay server start, the `RelayTransport` constructor and the
    config persistence (`writeRelayUrl`) apply it.
    Plugin init reads the effective token even when no relay URL is stored,
    so a refused token in the environment or the config file makes plugin
    init throw the typed `InvalidRelayTokenError`. Where it throws depends on
    the relay URL: with a relay URL (stored or from `CROSS_SESSION_RELAY_URL`)
    that passes policy, the throw comes from reading the token
    (`getRelayToken()`) before the file-IPC inbox watcher is started; with no
    relay URL, or one the policy refuses, the inbox watcher (a timer) has already been started when the
    policy digest reads the token and throws, and no code disposes it. The
    test `init refuses a malformed stored token with a typed error naming the
    config file, without echoing it` pins the throw for the no-URL case; the
    watcher state is read from `src/index.ts`, not pinned by a test. A
    token the config poller finds refused while the daemon runs is logged
    (`plugin:poller:relay-token-refused`, with a detail that names the reason
    class: malformed, or registry full) when its refusal text differs from
    the last one logged; a poll cycle without a refusal resets that, so a
    token that recovers and breaks again is logged again
    (`src/index.policy.test.ts`, "the refusal is logged again when the token
    is fixed and then breaks again"). The live transport is left unchanged.
    Tokens of 8-15 characters are accepted; `connect_relay` and the relay
    server start give them the existing weak-token warning.

    What is enforced per source:

    | Source | Surrounding whitespace | Empty value |
    |---|---|---|
    | `--token` (server) | trimmed | after trimming, unset: the next source is used |
    | `RELAY_TOKEN` env (server and client) | trimmed | after trimming, unset: the next source is used |
    | `CROSS_SESSION_RELAY_TOKEN` env (client) | trimmed | after trimming, unset: the next source is used |
    | token file `cross-session-relay-token` (server) | trimmed | after trimming, unset: a token is generated |
    | `connect_relay` token argument | not trimmed: refused (`whitespace` or `control-character`) | `""` is refused as `too-short` by the V1 tool; the V2 definition drops an empty string, so it counts as omitted (read from `src/v2Tools.ts`; no test pins the V2 half) |
    | `token` in `cross-session-relay.json` (client) | not trimmed: refused | `""` is unset; a value made of whitespace is refused (`whitespace` for spaces, `control-character` once it holds a tab or newline) |
    | `writeRelayUrl` token argument and the `RelayTransport` constructor | not trimmed: refused | `""` is refused as `too-short` |
  - **Registry limits, fail closed**: at most `MAX_REGISTRY_ENTRIES` (4096)
    strings and `MAX_REGISTRY_CHARS` (1048576) characters (a value and its
    JSON-escaped form both count), plus at most `MAX_SEGMENTS_PER_SECRET` (16)
    separated segments per secret. It is process-wide and does not evict (an
    evicted secret would become leakable again; `src/redact.test.ts`, "a full
    registry refuses with a typed error, leaves the refused secret
    unregistered, and keeps scrubbing the secrets it already holds";
    "accepts MAX_REGISTRY_ENTRIES entries, refuses the next ..."; "accepts
    secrets up to a total of MAX_REGISTRY_CHARS characters ..."): a
    registration that would exceed a limit is refused as `registry-full` and
    the registry is left as it was; restart the host to clear it.
  - **Masking**: the masking function is `maskSecret` (the call-site test
    flags slicing of token-named values elsewhere). A secret shorter than
    `MASK_MIN_LENGTH` (16) characters shows `****`; a secret of 16 characters
    or more shows `****...` plus its last `MASK_VISIBLE_CHARS` (4) characters
    (Unicode code points), without a leading character (`src/redact.test.ts`,
    the `maskSecret` tests). In the shipped sources `maskSecret` is called
    from the relay transport's `relay:transport:init` log line
    (`src/redactCallSites.test.ts`, "the shipped sources call maskSecret from
    src/transport/relay.ts ..."), whose `tokenHint` field is `****` for a
    token under 16 characters and when no token is configured, and `****...`
    plus the last 4 characters from 16 characters up. The numeric constants
    live in `src/constants.ts`.
- **Loopback-default bind**: the relay binds `127.0.0.1` unless the operator
  passes an explicit `--host`; binding a wider interface is a deliberate
  operator decision.
- **Host allowlist**: `connect_relay` honors only relay URLs whose host is
  listed in `allowedRelayHosts` in the relay config file
  (`cross-session-relay.json`). An empty allowlist refuses every connect.
  Refusals name the offending host and the config path so the operator can
  remediate. The allowlist is not writable through any tool: the calling
  model can never widen its own relay permissions.
- **https enforcement**: plaintext `http` is accepted only for
  loopback/localhost relays (local dev exception); every other relay URL
  must use `https`. Plugin init and the config poller apply the same policy
  to stored relay URLs and re-evaluate on every policy-input change (relay
  URL, allowlist, token): a refusal is logged (rate-limited) and the daemon
  stays on file IPC; a live relay that stops matching the policy is torn
  down and the daemon falls back to file IPC.
- **Preview privacy default OFF**: relay broadcast events and the dashboard
  snapshot carry session ids, task summaries, directories, projectId,
  deviceName, client IPs, and timing. Only question TEXT is preview-gated
  (default off, opt-in via `--previews`). Question delivery to the target
  session is unaffected.
- **0600 file writes**: the session registry, the request/response IPC
  files, the relay config file (which carries the token), and the generated
  token file are written owner-only (0600) from creation, via temp file +
  rename with mode 0600 at creation (a re-chmod is kept as belt-and-braces).

## TUI Plugin

The package also exports a TUI plugin (`tui.tsx`) that adds two slash commands to OpenCode TUI:

| Command | Function |
|---|---|
| `/peers` | Opens a navigable dialog listing all registered sessions. Press Enter to copy session info (including `ask_session` template) to clipboard |
| `/register` | Opens an input prompt to register a task summary for the current session |

## Installation

The package ships both plugin shapes from one entrypoint: opencode v2 hosts
call `setup()` and v1 hosts (>= 1.18.29) call `server()`.

### Plugin (tools + inbox watcher)

Add to `~/.config/opencode/opencode.json` (v2 config uses the `plugins` key):

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["@matthew-dresden/opencode-cross-session-messaging"]
}
```

### TUI (optional — `/peers`, `/register`, `/relay`, `/join` commands)

The TUI plugin targets the opencode **v2** CLI plugin API. Add it to
`~/.config/opencode/cli.json`:

```json
{
  "plugins": ["@matthew-dresden/opencode-cross-session-messaging/tui"]
}
```

The v1 `tui.json` plugin entry is no longer supported: `tui.tsx` imports
`@opencode/plugin/tui`, which the v2 CLI host resolves at runtime.

After changing the config, **fully quit and reopen** OpenCode.

## Development

```bash
bun install
bun run typecheck    # tsc --noEmit
bun test
```

## Directory Structure

```
src/                         # partial: relay/, transport/, config.ts, relayPolicy.ts and others are not listed
├── index.ts                 # Entry — dual-shape default export (V1 server() + V2 setup())
├── v2types.ts               # Minimal structural types for the V2 plugin context
├── v2Tools.ts               # V2 tool definitions (ctx.tool.transform / JSON Schema)
├── v2ClientAdapter.ts       # V2 ctx.session domain → ask-pipeline client seam
├── constants.ts             # PLUGIN_ID, timeouts, backoff, TTL, file layout constants
├── types.ts                 # RegistryEntry / Registry / param interfaces / Error subclasses
├── xdg.ts                   # XDG_STATE_HOME resolution + getRegistryPath()
├── logger.ts                # Logger helper with PLUGIN_ID tag (redacts fields, scrubs the line before it is written)
├── redact.ts                # Secret scrubbing choke point: registry, scrub, ScrubbedError, maskSecret
├── registry.ts              # Atomic file I/O + in-process mutex chain
├── fileTransport.ts         # File-based IPC: request/response file write, read, poll
├── inbox.ts                 # InboxWatcher — polls messages/ directory, processes inbound requests
├── askAndWaitForReply.ts    # Send prompt + poll for assistant reply
├── eventHooks.ts            # session.deleted handling: V1 hook factory + V2 subscription loop
├── abort.ts                 # AbortSignal utilities (abortableSleep, withAbortCleanup, AbortError)
└── tools/
    ├── registerSession.ts   # Tool: register_session (core shared by V1/V2 shapes)
    ├── listSessions.ts      # Tool: list_sessions (core shared by V1/V2 shapes)
    ├── askSession.ts        # Tool: ask_session (core shared by V1/V2 shapes)
    └── connectRelay.ts      # Tool: connect_relay (core shared by V1/V2 shapes)
tui.tsx                      # V2 CLI plugin — /peers, /register, /relay, /join (SolidJS)
SKILL.md                     # LLM usage guide (skill definition)
test/manual/
└── MANUAL_TEST_PLAN.md      # 5-scenario E2E manual test plan
```

### Module Dependency Graph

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
constants.ts             (has no imports from this repository)
```

The lines list the repository modules that the named file imports (type-only imports included), taken from the import statements. The graph is partial: the modules drawn as nodes are the ones listed. `src/redact.ts` is also imported by `index.ts`, `v2Tools.ts`, `tools/connectRelay.ts`, `relay/cli.ts`, `relay/server.ts`, `relay/token.ts`, `transport/delegating.ts`, `transport/relay.ts`, `transport/relayFetch.ts` and `tui.tsx`; `config.ts` imports `relay/token.ts`.

## Known Limitations

- **No deadlock detection** — If A waits for B and B asks A back, both sides will time out independently rather than reporting immediately. The MVP uses timeouts as a fallback without active cycle detection.
- **Single-user trust boundary**: the relay requires the shared token and the operator's host allowlist (see Security Model), but any process of the same user holding the token can send messages. Multi-user/multi-tenant scenarios require redesign.
- **No message queue** — Each `ask_session` call is an atomic request from start to finish, with no queuing or retry.
- **No cross-session history** — Each `ask_session` is a fresh task for the target — the target session **cannot see** the caller's conversation history. Therefore the `question` parameter **must be self-contained** (include all background, code snippets, and constraints).
- **Polling-based** — Both the inbox watcher and response polling use timers (1s and 500ms respectively) rather than filesystem events. Sufficient for the expected traffic volume.

## Related Documentation

- [`SKILL.md`](./SKILL.md) — LLM usage guide specifying when to call each tool, how to write self-contained questions, and common pitfalls
- [`test/manual/MANUAL_TEST_PLAN.md`](./test/manual/MANUAL_TEST_PLAN.md) — 5 end-to-end scenario scripts for real OpenCode environments

## Repository controls

- **CODEOWNERS** (`.github/CODEOWNERS`): `@matthew-dresden` owns every path (`*`) and has explicit rules for these guarded paths: `.github/`, `ci/`, `scripts/`, `package.json`, `bun.lock`, `tsconfig.json`, and `.gitleaks.toml`. CODEOWNERS routes review requests to the owner (GitHub does not request a review from a pull request's own author). It blocks a merge only when "Require review from Code Owners" is enabled in branch protection, a setting configured outside this repository's files. A test (`src/repoControls.test.ts`) fails if an explicit rule names a path that no longer exists.
- **Pull request template** (`.github/PULL_REQUEST_TEMPLATE.md`): the verdict gate. A PR stays draft until the code, test, doc, security, and changes-manifest judge verdicts all cover the current head. Any new commit voids prior verdicts. This is process policy: a merge needs a registered verdict-marker approval from an authorized actor plus green required checks, never green CI alone. The marker registry is declared by the repository owner, not by this repository. Which checks are required, and whether a verdict approval is technically enforced, is configured in the repository's branch protection settings, not by this repository's files.
- **Automerge gate** (`.github/workflows/automerge.yml` with `scripts/automerge-gate.mjs`): the arming-point check for that verdict-gate policy. The Automerge workflow enables a pull request's auto-merge only after the gate finds the declared writer's latest marker comment carrying the marker string (`VERDICT-PANEL: APPROVED`) and the pull request's current head sha; a stale-head or absent verdict is one typed refusal line and disarms an armed auto-merge, and an undeclared writer fails closed. The declared writer is the `RELEASE_JUDGE_BOT_LOGIN` repository variable, declared by the repository owner outside this repository's files. Check-greenness at merge time stays with branch protection's required checks.
- **Dependabot Auto-merge** (`.github/workflows/dependabot-auto-merge.yml`): the Dependabot plane rides the `pull_request` trigger behind the author no-op gate (the pull request's author must be `dependabot[bot]` - an unforgeable identity that covers every genuine Dependabot pull request including a human's extra push to the branch; a head-branch-name clause would be forgeable by naming any branch `dependabot/**` - and drafts are refused). It does not use `pull_request_target`, which GitHub blocks in public repositories without an explicit Actions event policy and which startup-fails a workflow with zero jobs on every non-Dependabot pull request since 2026-12-02; the workflow's `permissions` block raises the read-only token a Dependabot-triggered `pull_request` run gets by default.
- **Secret scanning** (`.gitleaks.toml`, `.github/workflows/security.yml`): the gitleaks default rules plus a PEM private key rule, run over the full git history on every push and pull request with a release tarball pinned to a SHA-256 digest.
- **Status checks this repository's workflows report**: only checks defined in this repository's workflows that run on `pull_request` or `pull_request_target`; workflows that run only on push to `main` are not listed. Some jobs are skipped by design (`version-immutability` is skipped for release-bot PRs), so the list does not promise every check runs on every pull request. Which of them are required is configured in branch protection settings; this list does not say.
  - `.github/workflows/actionlint.yml`: `actionlint` (runs on every pull request with no path filter so it always reports)
  - `.github/workflows/automerge.yml`: `enable-automerge`
  - `.github/workflows/ci.yml`: `pr-title`, `lint`, `build`, `test`, `license-check`, `tarball-check`, `version-immutability`
  - `.github/workflows/dependabot-auto-merge.yml`: `dependabot-auto-merge`, `emit-release-dispatch`
  - `.github/workflows/security.yml`: `gitleaks full-history scan`
  - `.github/workflows/verdict-gate.yml`: `verdict-gate`
    The gate's `required-checks` input is kept aligned with the contexts main's branch protection requires as observed on 2026-12-21, except the three the gate cannot attest by construction - `verdict-gate` (its own run is in flight), `version-immutability` (skipped by design on release-bot PRs) and `CodeQL` (which concluded `neutral` on 19 of the 48 release pull requests that carry a CodeQL check run across the seven fleet repositories; the gate action refuses every conclusion but success while branch protection counts `neutral` as passing) - and it includes the CodeQL default-setup `Analyze (...)` contexts, which no workflow file emits; a protection change needs a matching change to the input.

## Security

- **Pre-push secret scan** (`githooks/pre-push` → `scripts/security/scan-push-range.sh`; AzDO 2982, owner approved 2026-12-08): before a push transfers commits, gitleaks scans exactly the pushed range — per pushed ref, the pushed sha minus the remote's sha for an update, or the pushed commits minus the remote-tracking refs for a creation; deletions transfer nothing and are skipped; malformed pre-push input or a missing gitleaks fails the push without a scan. Unrelated tags and branches that are not ancestors of a pushed tip stay out of range, so a shared clone does not block on them. Details: [`scripts/security/README.md`](./scripts/security/README.md).
- **Install**: `bash scripts/security/install-hooks.sh` — requires gitleaks on PATH; it also runs via the package `prepare` lifecycle and skips itself in packed copies without a `.git` directory and under `CI=true`.
- **CI backstop**: the full-history gitleaks scan (see Repository controls above) runs on every push and pull request, so a missing local hook cannot skip the gate.

## License

MIT
