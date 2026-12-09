/**
 * End-to-end secret hygiene for the relay token. These tests assert that no
 * fragment of a fabricated relay token (the full value, its JSON-escaped
 * form, its segments of 8 or more characters, its 8-character windows that
 * hold no whitespace or control character (consecutive windows for a token
 * under 128 characters; for a longer one windows N characters apart,
 * N = floor(length / 64), see forbiddenFragments), its first four characters and its last four)
 * reaches a thrown error (message, stack, cause chain, own
 * properties, JSON), the plugin log, a tool output string, or the relay
 * server's 500 body and log. The one allowance is the masked tail on the
 * transport-init log line.
 *
 * Why the Node-style error texts: on Node 22, Headers.set and fetch throw a
 * message that contains the offending header VALUE; under Bun (this repo's
 * test runner) the host error carries no value. The suites therefore build
 * the exact Node message (see nodeHeadersError) so they are meaningful under
 * Bun, and src/redact.node.test.ts reproduces the real host error under Node.
 *
 * This file has no imports from src/redact.ts: it drives the plugin the way
 * a user does (load paths, tools, transports, the relay server) and inspects
 * the outputs listed above.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { getRelayToken, setAllowedRelayHosts, writeRelayUrl } from "./config.ts"
import { getLogFilePath, log } from "./logger.ts"
import { RelayServer } from "./relay/server.ts"
import { connectRelayCore } from "./tools/connectRelay.ts"
import { createAskSessionTool } from "./tools/askSession.ts"
import { createConnectRelayTool } from "./tools/connectRelay.ts"
import { createListSessionsTool } from "./tools/listSessions.ts"
import { createRegisterSessionTool } from "./tools/registerSession.ts"
import { DelegatingTransport } from "./transport/delegating.ts"
import type { ITransport } from "./transport/interface.ts"
import { RelayTransport } from "./transport/relay.ts"
import { buildV2Tools } from "./v2Tools.ts"
import {
  assertNoSecret,
  errorArtifacts,
  LEAD,
  MALFORMED_VARIANTS,
  makeSecret,
  nodeHeadersError,
} from "./secretFixtures.test.ts"
import { getStateDir } from "./xdg.ts"

const TOKEN_ENV_KEYS = ["RELAY_TOKEN", "CROSS_SESSION_RELAY_TOKEN"] as const
const originalFetch = globalThis.fetch

let stateDir: string
let originalXDG: string | undefined
let logStart = 0

beforeEach(() => {
  originalXDG = process.env.XDG_STATE_HOME
  stateDir = mkdtempSync(join(tmpdir(), "xsm-secret-leak-test-"))
  process.env.XDG_STATE_HOME = stateDir
  for (const key of TOKEN_ENV_KEYS) delete process.env[key]
  // The plugin logger caches its path on first use; make sure its directory
  // exists and remember where this test's lines start.
  const path = getLogFilePath()
  mkdirSync(dirname(path), { recursive: true })
  logStart = existsSync(path) ? statSync(path).size : 0
})

afterEach(() => {
  globalThis.fetch = originalFetch
  if (originalXDG === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = originalXDG
  for (const key of TOKEN_ENV_KEYS) delete process.env[key]
  rmSync(stateDir, { recursive: true, force: true })
})

/** The text the plugin logger wrote during this test. */
function logDelta(): string {
  const path = getLogFilePath()
  if (!existsSync(path)) return ""
  return readFileSync(path, "utf8").slice(logStart)
}

/** The plugin log with the masked-tail hint of the transport-init line removed: those are the lines that may carry the masked tail. */
function logDeltaWithoutTokenHint(): string {
  return logDelta()
    .split("\n")
    .filter((line) => !line.includes("relay:transport:init"))
    .join("\n")
}

function refusalOf(fn: () => unknown): Error {
  try {
    fn()
  } catch (err) {
    return err as Error
  }
  throw new Error("expected a refusal, but nothing was thrown")
}

describe("a malformed token is refused at the connect_relay tool, V1 and V2", () => {
  for (const variant of MALFORMED_VARIANTS) {
    test(`V1 core: ${variant.name} is refused, switchTo is not called, the token is not persisted, and the output and log carry no fragment of it`, async () => {
      const secret = variant.make(40)
      await setAllowedRelayHosts(["127.0.0.1"])
      let switched = 0
      const deps = {
        transport: { switchTo: async () => { switched += 1 } } as unknown as DelegatingTransport,
        setLastKnownUrl: () => {},
      }
      const result = await connectRelayCore(deps, "http://127.0.0.1:7351", secret)

      expect(result.title).toBe("refused")
      expect(result.output).toContain("connect_relay token argument")
      expect(result.output).toContain(variant.reason)
      expect(switched).toBe(0)
      expect(getRelayToken()).toBeNull()
      assertNoSecret("tool output", secret, JSON.stringify(result))
      assertNoSecret("log", secret, logDelta())
    })

    test(`V2 tool: ${variant.name} is refused with the same typed outcome`, async () => {
      const secret = variant.make(41)
      await setAllowedRelayHosts(["127.0.0.1"])
      const tools = buildV2Tools(v2Deps(new DelegatingTransport(neverUsedTransport())))
      const connect = tools.find((t) => t.name === "connect_relay")
      const result = await connect!.execute({ url: "http://127.0.0.1:7351", token: secret }, v2Ctx())
      expect(result.content).toContain("connect_relay token argument")
      expect(result.content).toContain(variant.reason)
      expect(getRelayToken()).toBeNull()
      assertNoSecret("V2 tool output", secret, JSON.stringify(result))
      assertNoSecret("log", secret, logDelta())
    })
  }
})

describe("connect_relay scrubs a host failure that echoes the token", () => {
  test("a switchTo failure carrying the token (Node Headers.set text) is scrubbed from the tool output and the log", async () => {
    const secret = makeSecret(42)
    await setAllowedRelayHosts(["127.0.0.1"])
    const deps = {
      transport: {
        switchTo: async () => {
          throw nodeHeadersError(`Bearer ${secret}`)
        },
      } as unknown as DelegatingTransport,
      setLastKnownUrl: () => {},
    }
    const result = await connectRelayCore(deps, "http://127.0.0.1:7351", secret)
    expect(result.title).toBe("connect failed")
    assertNoSecret("tool output", secret, JSON.stringify(result))
    assertNoSecret("log", secret, logDeltaWithoutTokenHint())
    assertNoSecret("log (tail only on the init hint)", secret, logDelta(), { allowTail: true })
  })
})

describe("the plugin logger scrubs the field shapes exercised below (strings, nested objects, Errors, JSON text, stack, keys, AggregateError, tags) of a registered secret", () => {
  function registerThroughLoader(secret: string): void {
    // The legitimate way a secret enters the plugin: a load path. The load is
    // refused (malformed), but the value must already be covered.
    process.env.RELAY_TOKEN = secret
    refusalOf(() => getRelayToken())
  }

  for (const variant of MALFORMED_VARIANTS.filter((v) => v.envSafe)) {
    test(`${variant.name}: strings, nested objects, Error with 3-deep cause, JSON text, stack and keys`, () => {
      const secret = variant.make(43)
      registerThroughLoader(secret)
      const chain = new Error(`top ${secret}`, {
        cause: new Error(`middle ${secret}`, { cause: nodeHeadersError(`Bearer ${secret}`) }),
      })
      Object.assign(chain, { header: `Bearer ${secret}` })
      log.error("leak:test", {
        error: secret,
        message: `m ${secret}`,
        nested: { deeper: { list: [secret, { k: `Bearer ${secret}` }] } },
        err: chain,
        json: JSON.stringify({ token: secret }),
        stack: chain.stack,
        aggregate: new AggregateError([new Error(secret)], `agg ${secret}`),
        [`key-${secret}`]: "as-property-name",
      })
      log.warn(`tag ${secret}`)
      assertNoSecret("plugin log", secret, logDelta())
      expect(logDelta()).toContain("leak:test")
    })
  }

  test("when redaction itself throws (a Proxy whose getPrototypeOf throws) the line is still written and the log carries no fragment of the secret (fail closed)", () => {
    const secret = makeSecret(44, "\n")
    registerThroughLoader(secret)
    const hostile = new Proxy({ leaked: secret }, { getPrototypeOf() { throw new Error(`prototype ${secret}`) } })
    expect(JSON.stringify({ nested: hostile })).toContain(JSON.stringify(secret).slice(1, -1))
    expect(() => log.error("hostile:proxy", { nested: hostile })).not.toThrow()
    assertNoSecret("plugin log", secret, logDelta())
    expect(logDelta()).toContain("hostile:proxy")
  })
})

// ---------------------------------------------------------------------------
// A well-formed token, a hostile host: the transport error paths exercised below.
// ---------------------------------------------------------------------------

interface HostileCase {
  name: string
  /** Builds the fetch behaviour for one request path. */
  respond: (secret: string, path: string) => Promise<Response>
}

function throwing(make: (secret: string) => unknown): HostileCase["respond"] {
  return async (secret) => {
    throw make(secret)
  }
}

const HOSTILE_CASES: HostileCase[] = [
  { name: "a Node Headers.set TypeError echoing the Authorization value", respond: throwing((s) => nodeHeadersError(`Bearer ${s}`)) },
  { name: "a Node Headers.append TypeError echoing the bare token", respond: throwing((s) => nodeHeadersError(s, "append")) },
  {
    name: "a 3-deep cause chain with the token only at the bottom",
    respond: throwing((s) => new Error("outer", { cause: new Error("middle", { cause: nodeHeadersError(`Bearer ${s}`) }) })),
  },
  {
    name: "an error carrying the token in own properties and its stack",
    respond: throwing((s) => Object.assign(new Error(`fetch failed ${s}`), { header: `Bearer ${s}`, headers: { authorization: `Bearer ${s}` } })),
  },
  { name: "an AggregateError holding the token", respond: throwing((s) => new AggregateError([new Error(`inner ${s}`)], `aggregate Bearer ${s}`)) },
  { name: "a thrown non-Error string", respond: throwing((s) => `not an Error: Bearer ${s}`) },
  {
    name: "a relay that echoes the Authorization header in its HTTP 500 body",
    respond: async (s) => new Response(`bad request, authorization was Bearer ${s} (token ${s})`, { status: 500 }),
  },
  {
    name: "a relay error message echoing the token",
    respond: async (s, path) =>
      path === "/api/ask"
        ? Response.json({ ok: false, error: `relay refused Bearer ${s}` })
        : Response.json({ type: "error", message: `relay refused Bearer ${s}` }),
  },
]

interface Harness {
  secret: string
  url: string
  seenAuth: string[]
  pollSeen: Promise<void>
}

function installFetch(hostile: HostileCase, secret: string, passPaths: ReadonlySet<string> = new Set()): Harness {
  const seenAuth: string[] = []
  let pollResolve: () => void = () => {}
  const pollSeen = new Promise<void>((resolve) => {
    pollResolve = resolve
  })
  globalThis.fetch = (async (input: Request | string | URL, init?: RequestInit) => {
    const path = new URL(String(input)).pathname
    const headers = new Headers(init?.headers)
    seenAuth.push(headers.get("authorization") ?? "")
    if (path === "/api/poll") pollResolve()
    if (passPaths.has(path)) {
      return Response.json({
        type: "looked-up",
        entry: { sessionId: "ses_target", summary: "target", directory: "/d", projectId: "p", daemonId: "d1", registeredAt: 1, updatedAt: 1 },
      })
    }
    return hostile.respond(secret, path)
  }) as typeof fetch
  return { secret, url: "http://127.0.0.1:7351", seenAuth, pollSeen }
}

async function settle(): Promise<void> {
  await new Promise((resolve) => setImmediate(resolve))
  await new Promise((resolve) => setImmediate(resolve))
}

async function rejectionOf(promise: Promise<unknown>): Promise<unknown> {
  try {
    await promise
  } catch (err) {
    return err
  }
  throw new Error("expected a rejection")
}

describe("transport: the error paths exercised below scrub a well-formed token echoed by the host or the relay", () => {
  for (const hostile of HOSTILE_CASES) {
    test(`${hostile.name}: thrown errors (message, stack, cause, JSON), the poll failure log and the HTTP-error log carry no token`, async () => {
      const secret = makeSecret(50)
      const harness = installFetch(hostile, secret)
      const transport = new RelayTransport(harness.url, secret)
      try {
        const thrown: unknown[] = []
        const entry = { sessionId: "ses_a", summary: "summary", directory: "/d", projectId: "p" }
        thrown.push(await rejectionOf(transport.register(entry)))
        thrown.push(await rejectionOf(transport.list()))
        thrown.push(await rejectionOf(transport.lookup("ses_a")))
        thrown.push(await rejectionOf(transport.remove("ses_a")))
        thrown.push(await rejectionOf(transport.ask({ requestId: "r-1234567890", toSessionId: "ses_b", question: "hello there", timeoutMs: 5_000 })))
        await harness.pollSeen
        await settle()

        expect(harness.seenAuth.every((a) => a === `Bearer ${secret}`)).toBe(true)
        for (const err of thrown) {
          for (const [label, text] of errorArtifacts(err)) assertNoSecret(`thrown ${label}`, secret, text)
        }
        assertNoSecret("plugin log", secret, logDeltaWithoutTokenHint())
        assertNoSecret("plugin log (tail only on the init hint)", secret, logDelta(), { allowTail: true })
      } finally {
        await transport.dispose()
      }
    })
  }

  test("a malformed token handed straight to the transport is refused with a typed error by the constructor, before a request is built", () => {
    for (const variant of MALFORMED_VARIANTS) {
      const secret = variant.make(51)
      const err = refusalOf(() => new RelayTransport("http://127.0.0.1:7351", secret))
      expect(err.name).toBe("InvalidRelayTokenError")
      for (const [label, text] of errorArtifacts(err)) assertNoSecret(`${variant.name} ${label}`, secret, text)
    }
  })

  test("the transport init log shows at most the masked tail of the token", () => {
    const secret = makeSecret(52)
    const transport = new RelayTransport("http://127.0.0.1:7351", secret)
    try {
      const init = logDelta().split("\n").filter((l) => l.includes("relay:transport:init"))
      expect(init.length).toBeGreaterThan(0)
      assertNoSecret("init log", secret, init.join("\n"), { allowTail: true })
      expect(init.join("\n")).toContain(`****...${secret.slice(-4)}`)
    } finally {
      void transport.dispose()
    }
  })
})

describe("the transport-init tokenHint boundary", () => {
  /** A fabricated token of `length` characters with a distinctive head and tail. */
  function tokenOfLength(length: number, seed: string): string {
    const head = `${LEAD}${seed}`
    const tail = "W7q2"
    return `${head}${"m".repeat(length - head.length - tail.length)}${tail}`
  }

  function hintFor(token: string): string {
    const before = logDelta().length
    const transport = new RelayTransport("http://127.0.0.1:7351", token)
    void transport.dispose()
    const line = logDelta().slice(before).split("\n").find((l) => l.includes("relay:transport:init"))
    expect(line).toBeDefined()
    const match = /"tokenHint":"([^"]*)"/.exec(line ?? "")
    expect(match).not.toBeNull()
    return match![1]!
  }

  test("a token below MASK_MIN_LENGTH (10 and 15 characters) logs the placeholder as its tokenHint", () => {
    for (const length of [10, 15]) {
      const token = tokenOfLength(length, `a${length}`)
      expect(token).toHaveLength(length)
      const hint = hintFor(token)
      expect(hint).toBe("****")
      assertNoSecret(`${length}-char token log`, token, logDelta().split("\n").filter((l) => l.includes(token.slice(0, 6))).join("\n"))
    }
  })

  test("a 16-character token logs the placeholder, an ellipsis and its last four characters as its tokenHint", () => {
    const token = tokenOfLength(16, "b16")
    expect(token).toHaveLength(16)
    expect(hintFor(token)).toBe("****...W7q2")
  })

  test("a 64-character token logs its last four characters as its tokenHint and not its leading characters", () => {
    const token = tokenOfLength(64, "c64")
    const hint = hintFor(token)
    expect(hint).toBe("****...W7q2")
    expect(hint.includes(LEAD)).toBe(false)
  })
})

// ---------------------------------------------------------------------------
// Tool outputs: V1 tool map and V2 definitions, the four tools.
// ---------------------------------------------------------------------------

function neverUsedTransport(): ITransport {
  const fail = (): never => {
    throw new Error("transport must not be used")
  }
  return {
    register: fail,
    list: fail,
    remove: fail,
    lookup: fail,
    ask: fail,
    startInbox: fail,
    stopInbox: async () => {},
    dispose: async () => {},
  } as unknown as ITransport
}

function v2Deps(delegating: DelegatingTransport): Parameters<typeof buildV2Tools>[0] {
  return {
    transport: delegating,
    delegating,
    projectId: "p1",
    daemonId: "d1",
    deviceName: "dev",
    directory: "/d",
    setLastKnownUrl: () => {},
  }
}

function v2Ctx(): Parameters<ReturnType<typeof buildV2Tools>[number]["execute"]>[1] {
  return { sessionID: "ses_self", agent: "a", messageID: "m", id: "i", signal: new AbortController().signal }
}

describe("tool outputs: the four tools, V1 and V2, scrub a token echoed by the transport", () => {
  for (const hostile of HOSTILE_CASES) {
    test(`${hostile.name}: register_session, list_sessions, ask_session (lookup and ask failures) and connect_relay outputs`, async () => {
      const secret = makeSecret(60)
      // Lookup works for the ask tool's second stage; the other paths are hostile.
      const harness = installFetch(hostile, secret, new Set(["/api/lookup"]))
      const relay = new RelayTransport(harness.url, secret)
      const delegating = new DelegatingTransport(relay)
      const outputs: unknown[] = []
      try {
        const ctx = { sessionID: "ses_self", directory: "/d", abort: new AbortController().signal } as never

        // V1 tool map.
        const v1Register = createRegisterSessionTool(delegating, { projectId: "p1", serverUrl: "http://x", daemonId: "d1", deviceName: "dev" })
        const v1List = createListSessionsTool(delegating, "dev")
        const v1Ask = createAskSessionTool(delegating)
        const v1Connect = createConnectRelayTool({ transport: delegating, setLastKnownUrl: () => {} })
        outputs.push(await v1Register.execute({ summary: "a summary text" } as never, ctx))
        outputs.push(await v1List.execute({ includeSelf: true } as never, ctx))
        outputs.push(await v1Ask.execute({ sessionId: "ses_target", question: "hello there, peer" } as never, ctx))

        // V2 definitions.
        for (const def of buildV2Tools(v2Deps(delegating))) {
          const input: Record<string, Record<string, unknown>> = {
            register_session: { summary: "a summary text" },
            list_sessions: { includeSelf: true },
            ask_session: { sessionId: "ses_target", question: "hello there, peer" },
            connect_relay: {},
          }
          if (def.name === "connect_relay") continue
          outputs.push(await def.execute(input[def.name] ?? {}, v2Ctx()))
        }

        // connect_relay with the token as the stored/effective one: the switch
        // itself is hostile (the new transport's register fails), so the
        // failure text carries the host's text.
        await setAllowedRelayHosts(["127.0.0.1"])
        await writeRelayUrl("http://127.0.0.1:7351", secret)
        outputs.push(await v1Connect.execute({ url: "http://127.0.0.1:7351" } as never, ctx))
        const v2Connect = buildV2Tools(v2Deps(delegating)).find((t) => t.name === "connect_relay")!
        outputs.push(await v2Connect.execute({ url: "http://127.0.0.1:7351" }, v2Ctx()))

        expect(outputs.length).toBeGreaterThanOrEqual(8)
        assertNoSecret("tool outputs", secret, JSON.stringify(outputs))
        assertNoSecret("plugin log", secret, logDeltaWithoutTokenHint())
      } finally {
        await delegating.dispose()
      }
    })
  }

  test("list_sessions and register_session outputs scrub a registered token carried in ordinary (non-error) fields, V1 and V2", async () => {
    const secret = makeSecret(62)
    // Registered through a legitimate load path.
    process.env.RELAY_TOKEN = secret
    expect(getRelayToken()).toBe(secret)
    const entry = {
      sessionId: "ses_peer",
      summary: `peer summary ${secret}`,
      directory: `/work/${secret}`,
      projectId: `proj-${secret}`,
      deviceName: `device-${secret}`,
      registeredAt: 1,
      updatedAt: Date.now(),
    }
    const transport: ITransport = {
      ...neverUsedTransport(),
      list: async () => [entry],
      register: async (e) => ({ ...e, registeredAt: 1, updatedAt: Date.now() }),
    } as ITransport
    const ctx = { sessionID: "ses_self", directory: `/self/${secret}`, abort: new AbortController().signal } as never

    const outputs: unknown[] = []
    outputs.push(await createListSessionsTool(transport, "local-device").execute({ includeSelf: true } as never, ctx))
    outputs.push(
      await createRegisterSessionTool(transport, { projectId: `proj-${secret}`, serverUrl: "http://x", daemonId: "d1", deviceName: "dev" }).execute(
        { summary: `my summary ${secret}` } as never,
        ctx,
      ),
    )
    const delegating = new DelegatingTransport(transport)
    for (const def of buildV2Tools({ ...v2Deps(delegating), projectId: `proj-${secret}`, directory: `/self/${secret}`, deviceName: `device-${secret}` })) {
      if (def.name === "list_sessions") outputs.push(await def.execute({ includeSelf: true }, v2Ctx()))
      if (def.name === "register_session") outputs.push(await def.execute({ summary: `my summary ${secret}` }, v2Ctx()))
    }
    expect(outputs).toHaveLength(4)
    const text = JSON.stringify(outputs)
    expect(text).toContain("[REDACTED]")
    assertNoSecret("tool outputs", secret, text)
  })

  test("a reply that carries the token is scrubbed from the V1 and V2 ask outputs", async () => {
    const secret = makeSecret(61)
    const echoing: ITransport = {
      ...neverUsedTransport(),
      lookup: async () => ({ sessionId: "ses_target", summary: "t", directory: "/d", projectId: "p", daemonId: "d1", registeredAt: 1, updatedAt: 1 }),
      ask: async () => ({ reply: `the token is Bearer ${secret}` }),
    } as ITransport
    // Registered through a legitimate load path.
    process.env.RELAY_TOKEN = secret
    expect(getRelayToken()).toBe(secret)
    const ctx = { sessionID: "ses_self", directory: "/d", abort: new AbortController().signal } as never
    const v1 = await createAskSessionTool(echoing).execute({ sessionId: "ses_target", question: "hello there, peer" } as never, ctx)
    assertNoSecret("V1 ask reply", secret, JSON.stringify(v1))
    const delegating = new DelegatingTransport(echoing)
    const ask = buildV2Tools(v2Deps(delegating)).find((t) => t.name === "ask_session")!
    const v2 = await ask.execute({ sessionId: "ses_target", question: "hello there, peer" }, v2Ctx())
    assertNoSecret("V2 ask reply", secret, JSON.stringify(v2))
  })
})

// ---------------------------------------------------------------------------
// The relay server: its own error responses and its log.
// ---------------------------------------------------------------------------

describe("relay server: refusal at start, scrubbed error responses and log", () => {
  let server: RelayServer | null = null
  afterEach(() => {
    server?.stop()
    server = null
  })

  const serverLogPath = (): string => join(getStateDir(), "cross-session-relay-server.log")
  const serverLog = (): string => (existsSync(serverLogPath()) ? readFileSync(serverLogPath(), "utf8") : "")

  for (const variant of MALFORMED_VARIANTS) {
    test(`start() refuses ${variant.name} as the token option with a typed error that carries no fragment of it`, () => {
      const secret = variant.make(70)
      const s = new RelayServer({ port: 0, token: secret })
      const err = refusalOf(() => s.start())
      expect(err.name).toBe("InvalidRelayTokenError")
      for (const [label, text] of errorArtifacts(err)) assertNoSecret(`${label}`, secret, text)
      s.stop()
    })
  }

  test("a 500 response and the server log carry no fragment of the token a failing handler echoes", async () => {
    const secret = makeSecret(71)
    server = new RelayServer({ port: 0, token: secret })
    server.start()
    server.core.lookup = () => {
      throw Object.assign(nodeHeadersError(`Bearer ${secret}`), { cause: new Error(`inner ${secret}`) })
    }
    const res = await fetch(`http://127.0.0.1:${server.actualPort}/api/lookup`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
      body: JSON.stringify({ clientId: "client-1", requestId: "r1", sessionId: "ses_a" }),
    })
    expect(res.status).toBe(500)
    assertNoSecret("500 body", secret, await res.text())
    assertNoSecret("server log", secret, serverLog())
    expect(serverLog()).toContain("request error")
  })

  test("a peer's reply error that echoes the token is scrubbed from the server log line", async () => {
    const secret = makeSecret(72)
    server = new RelayServer({ port: 0, token: secret })
    server.start()
    const base = `http://127.0.0.1:${server.actualPort}`
    const post = (path: string, body: unknown) =>
      fetch(`${base}${path}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` },
        body: JSON.stringify(body),
      })
    await post("/api/register", { clientId: "client-1", sessionId: "ses_a", summary: "s", directory: "/d", projectId: "p" })
    await post("/api/ask", { clientId: "client-2", requestId: "req-12345678", toSessionId: "ses_a", question: "hello there", timeoutMs: 1000 })
    await post("/api/reply", { clientId: "client-1", requestId: "req-12345678", error: `denied Bearer ${secret}` })
    assertNoSecret("server log", secret, serverLog())
    expect(serverLog()).toContain("reply req-1234")
  })

  test("the server log for a 42-character token (a listening line; the weak-token line is pinned in src/relay/server.test.ts) carries no fragment of it", () => {
    const secret = makeSecret(73)
    server = new RelayServer({ port: 0, token: secret })
    server.start()
    assertNoSecret("server log", secret, serverLog())
  })
})

describe("file persistence refuses a malformed token and does not store it", () => {
  test("writeRelayUrl refuses a malformed token and leaves the config untouched", async () => {
    const secret = MALFORMED_VARIANTS[0]!.make(80)
    const err = await rejectionOf(writeRelayUrl("http://127.0.0.1:7351", secret))
    expect((err as Error).name).toBe("InvalidRelayTokenError")
    for (const [label, text] of errorArtifacts(err)) assertNoSecret(label, secret, text)
    const configFile = join(getStateDir(), "cross-session-relay.json")
    expect(existsSync(configFile) ? readFileSync(configFile, "utf8") : "").not.toContain(secret.slice(0, 8))
  })
})
