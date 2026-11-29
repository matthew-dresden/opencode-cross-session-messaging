import type { DashboardEvent, Snapshot } from "./types"

type EventCallback = (event: DashboardEvent) => void
type StatusCallback = (connected: boolean) => void

const RECONNECT_BASE_MS = 1_000
const RECONNECT_MAX_MS = 15_000

/**
 * Extract a one-shot shared token from a dashboard URL query string
 * (#2857): the operator can share a dashboard link carrying the token so
 * no prompt is needed. The caller stores the result and strips the query
 * from the address bar; the token must never linger in the URL.
 */
export function extractUrlToken(search: string): string | undefined {
  const value = new URLSearchParams(search).get("token")?.trim()
  return value ? value : undefined
}

export function createRelayConnection(opts: {
  onEvent: EventCallback
  onStatus: StatusCallback
  /**
   * Shared relay token (security remediation 2026-11). The relay gates /ws
   * behind the token, and browsers cannot set headers on the WebSocket
   * handshake, so the token travels as the ?token= query param (the same
   * channel the relay CLI prints for dashboards).
   */
  token?: string
  /** Explicit ws(s):// endpoint; defaults to the same-origin /ws. */
  url?: string
  /**
   * Stale-token recovery (#2857): fired exactly once per handshake
   * rejection when the auth probe confirms the relay rejected THIS token
   * with 401. The loop stops; the app clears the stale token, prompts,
   * and reconnects through setToken.
   */
  onAuthFailure?: () => void
  /** Test seam: the reconnect backoff base in ms (default 1000). */
  reconnectBaseMs?: number
}) {
  let token = opts.token
  let ws: WebSocket | null = null
  let reconnectMs = opts.reconnectBaseMs ?? RECONNECT_BASE_MS
  const reconnectMaxMs = RECONNECT_MAX_MS
  let disposed = false
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null
  /** Set once onAuthFailure fires; the loop stays stopped until setToken. */
  let awaitingFreshToken = false

  function defaultWsUrl(): string {
    const proto = location.protocol === "https:" ? "wss:" : "ws:"
    return `${proto}//${location.host}/ws`
  }

  function getWsUrl(): string {
    const base = opts.url ?? defaultWsUrl()
    if (!token) return base
    const sep = base.includes("?") ? "&" : "?"
    return `${base}${sep}token=${encodeURIComponent(token)}`
  }

  /**
   * The auth probe (#2857): the WebSocket handshake hides the HTTP status,
   * but a plain fetch to the same gated path reads the relay's verdict -
   * 401 means THIS token was rejected (stale/wrong); the valid-token
   * no-upgrade case answers 400 "Expected WebSocket upgrade". Probe
   * failures (network down, CORS-less oddities) are inconclusive and fall
   * back to the normal reconnect loop.
   */
  async function probeAuthFailure(): Promise<boolean> {
    try {
      const base = opts.url ?? defaultWsUrl()
      const httpBase = base.replace(/^ws(s?):/, (_m, s) => (s ? "https:" : "http:"))
      const res = await fetch(`${httpBase}${httpBase.includes("?") ? "&" : "?"}token=${encodeURIComponent(token ?? "")}`)
      return res.status === 401
    } catch {
      return false
    }
  }

  function connect() {
    if (disposed || awaitingFreshToken) return
    try {
      ws = new WebSocket(getWsUrl())
    } catch {
      scheduleReconnect()
      return
    }

    let opened = false

    ws.onopen = () => {
      opened = true
      reconnectMs = opts.reconnectBaseMs ?? RECONNECT_BASE_MS
      opts.onStatus(true)
    }

    ws.onmessage = (e) => {
      try {
        const event = JSON.parse(e.data as string) as DashboardEvent
        opts.onEvent(event)
      } catch { }
    }

    ws.onclose = () => {
      opts.onStatus(false)
      if (!opened) {
        // The handshake never completed: could be a stale token or the
        // relay being down. Probe the auth verdict once; only a confirmed
        // 401 stops the loop (the app recovers through setToken).
        void probeAuthFailure().then((rejected) => {
          if (disposed) return
          if (rejected && opts.onAuthFailure) {
            awaitingFreshToken = true
            opts.onAuthFailure()
            return
          }
          scheduleReconnect()
        })
        return
      }
      scheduleReconnect()
    }

    ws.onerror = () => {
      ws?.close()
    }
  }

  function scheduleReconnect() {
    if (disposed) return
    reconnectTimer = setTimeout(() => {
      reconnectMs = Math.min(reconnectMs * 2, reconnectMaxMs)
      connect()
    }, reconnectMs)
  }

  /**
   * Stale-token recovery entry point (#2857): store the fresh token and
   * resume the connection loop immediately.
   */
  function setToken(next: string | undefined) {
    token = next
    awaitingFreshToken = false
    if (reconnectTimer) clearTimeout(reconnectTimer)
    reconnectTimer = null
    if (!disposed) connect()
  }

  function dispose() {
    disposed = true
    if (reconnectTimer) clearTimeout(reconnectTimer)
    ws?.close()
    ws = null
  }

  connect()
  return { dispose, setToken }
}
