import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { createRelayConnection, extractUrlToken } from "./ws"

/**
 * Dashboard WS client token propagation (security remediation 2026-11).
 *
 * The relay server gates /ws behind the shared token; browsers cannot set
 * headers on a WebSocket handshake, so the token travels as the ?token=
 * query param (the server accepts header OR query param). The token here is
 * a synthetic test fixture, never a real secret.
 */

class RecordingSocket {
  static created: RecordingSocket[] = []
  readonly url: string
  onopen: (() => void) | null = null
  onmessage: ((e: { data: string }) => void) | null = null
  onclose: (() => void) | null = null
  onerror: (() => void) | null = null
  closed = false
  constructor(url: string) {
    this.url = url
    RecordingSocket.created.push(this)
  }
  close() {
    this.closed = true
  }
}

const FAKE_HOST = "relay.example.test:7351"
const FIXTURE_TOKEN = "dashboard-fixture-token-0123456789abcdef"

let originalWebSocket: unknown
let hadOriginalWebSocket: boolean
let originalLocation: unknown
let hadOriginalLocation: boolean

beforeEach(() => {
  RecordingSocket.created.length = 0
  originalWebSocket = (globalThis as Record<string, unknown>).WebSocket
  hadOriginalWebSocket = "WebSocket" in globalThis
  Object.defineProperty(globalThis, "WebSocket", {
    value: RecordingSocket,
    configurable: true,
    writable: true,
  })
  originalLocation = (globalThis as Record<string, unknown>).location
  hadOriginalLocation = "location" in globalThis
  Object.defineProperty(globalThis, "location", {
    value: { protocol: "http:", host: FAKE_HOST },
    configurable: true,
  })
})

afterEach(() => {
  const globals = globalThis as Record<string, unknown>
  if (hadOriginalWebSocket) globals.WebSocket = originalWebSocket
  else delete globals.WebSocket
  if (hadOriginalLocation) globals.location = originalLocation
  else delete globals.location
})

function connect(token?: string, url?: string) {
  const conn = createRelayConnection({
    onEvent: () => {},
    onStatus: () => {},
    ...(token !== undefined ? { token } : {}),
    ...(url !== undefined ? { url } : {}),
  })
  return conn
}

describe("dashboard WS token propagation", () => {
  test("transmits the shared token as the ws query param", () => {
    const conn = connect(FIXTURE_TOKEN)
    expect(RecordingSocket.created).toHaveLength(1)
    expect(RecordingSocket.created[0].url).toBe(
      `ws://${FAKE_HOST}/ws?token=${FIXTURE_TOKEN}`,
    )
    conn.dispose()
  })

  test("an explicit url option overrides the location-derived endpoint (token still appended)", () => {
    const conn = connect(FIXTURE_TOKEN, "wss://other.example.test:9999/ws")
    expect(RecordingSocket.created).toHaveLength(1)
    expect(RecordingSocket.created[0].url).toBe(
      `wss://other.example.test:9999/ws?token=${FIXTURE_TOKEN}`,
    )
    conn.dispose()
  })

  test("no token option means no token query param is sent", () => {
    const conn = connect()
    expect(RecordingSocket.created).toHaveLength(1)
    expect(RecordingSocket.created[0].url).toBe(`ws://${FAKE_HOST}/ws`)
    conn.dispose()
  })
})

// ------------------------------------------------------------------ #2857
// The stale-token recovery: the auth probe, the loop stop, setToken, and
// the one-shot URL token extraction.

const drain = () => new Promise<void>((resolve) => setTimeout(resolve, 10))

describe("stale-token recovery (#2857)", () => {
  let originalFetch: unknown
  let hadOriginalFetch: boolean
  let fetchCalls: string[]

  beforeEach(() => {
    fetchCalls = []
    const globals = globalThis as Record<string, unknown>
    originalFetch = globals.fetch
    hadOriginalFetch = "fetch" in globalThis
    globals.fetch = ((input: string | URL | Request) => {
      fetchCalls.push(String(input))
      return Promise.resolve({ status: 401 })
    }) as unknown
  })

  afterEach(() => {
    const globals = globalThis as Record<string, unknown>
    if (hadOriginalFetch) globals.fetch = originalFetch
    else delete globals.fetch
  })

  test("a close without a handshake success probes the auth verdict", async () => {
    let authFailed = 0
    const conn = createRelayConnection({
      onEvent: () => {},
      onStatus: () => {},
      token: FIXTURE_TOKEN,
      reconnectBaseMs: 1,
      onAuthFailure: () => {
        authFailed += 1
      },
    })
    const first = RecordingSocket.created[0]
    first.onclose?.()
    await drain()
    expect(fetchCalls).toHaveLength(1)
    expect(fetchCalls[0]).toBe(
      `http://${FAKE_HOST}/ws?token=${FIXTURE_TOKEN}`,
    )
    expect(authFailed).toBe(1)
    // the loop stays stopped while a fresh token is awaited
    await drain()
    expect(RecordingSocket.created).toHaveLength(1)
    conn.dispose()
  })

  test("a probe that does not confirm 401 keeps the reconnect loop alive", async () => {
    const globals = globalThis as Record<string, unknown>
    globals.fetch = ((input: string | URL | Request) => {
      fetchCalls.push(String(input))
      return Promise.resolve({ status: 400 })
    }) as unknown
    const conn = createRelayConnection({
      onEvent: () => {},
      onStatus: () => {},
      token: FIXTURE_TOKEN,
      reconnectBaseMs: 1,
      onAuthFailure: () => {
        throw new Error("onAuthFailure must not fire on a non-401 probe")
      },
    })
    RecordingSocket.created[0].onclose?.()
    await new Promise<void>((resolve) => setTimeout(resolve, 30))
    expect(RecordingSocket.created.length).toBeGreaterThan(1)
    conn.dispose()
  })

  test("setToken resumes the loop with the fresh token and resets the stop", async () => {
    let authFailed = 0
    const conn = createRelayConnection({
      onEvent: () => {},
      onStatus: () => {},
      token: FIXTURE_TOKEN,
      reconnectBaseMs: 1,
      onAuthFailure: () => {
        authFailed += 1
      },
    })
    RecordingSocket.created[0].onclose?.()
    await drain()
    expect(authFailed).toBe(1)
    conn.setToken("fresh-recovery-token-abcdef")
    const resumed = RecordingSocket.created[RecordingSocket.created.length - 1]
    expect(resumed.url).toBe(`ws://${FAKE_HOST}/ws?token=fresh-recovery-token-abcdef`)
    // a successful open clears the awaiting state
    resumed.onopen?.()
    resumed.onclose?.()
    await new Promise<void>((resolve) => setTimeout(resolve, 20))
    // after a successful open, a close-without-open path probes again (the
    // loop is alive) rather than staying stopped
    expect(RecordingSocket.created.length).toBeGreaterThan(2)
    conn.dispose()
  })
})

describe("extractUrlToken (#2857)", () => {
  test("reads a plain token query param", () => {
    expect(extractUrlToken("?token=abc123")).toBe("abc123")
  })
  test("reads the token among other params", () => {
    expect(extractUrlToken("?a=1&token=xyz&b=2")).toBe("xyz")
  })
  test("returns undefined when the param is absent or blank", () => {
    expect(extractUrlToken("?a=1")).toBeUndefined()
    expect(extractUrlToken("?token=")).toBeUndefined()
    expect(extractUrlToken("?token=%20")).toBeUndefined()
  })
})
