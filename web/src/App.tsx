import { createSignal, onCleanup, onMount } from "solid-js"
import { createRelayConnection, extractUrlToken } from "./ws"
import type { ActivityEntry, ClientInfo, DashboardEvent, PendingAskInfo, ServerActivityEntry, SessionInfo } from "./types"
import { Overview } from "./components/Overview"
import { SessionsPanel } from "./components/SessionsPanel"
import { MessageFlow } from "./components/MessageFlow"
import { ClientsPanel } from "./components/ClientsPanel"

const MAX_ACTIVITY = 200

const RELAY_TOKEN_STORAGE_KEY = "csm-relay-token"

/**
 * Shared relay token for the token-authed /ws endpoint (security
 * remediation 2026-11; the recovery loop is #2857). Resolution order per
 * dashboard load: a one-shot ?token= URL param (consumed and stripped from
 * the address bar so the token never lingers there), then localStorage,
 * else the operator is prompted; the value is cached so ordinary
 * reconnects never re-prompt. Empty input means "no token" and the server
 * will answer 401 until a token is supplied.
 */
function storeRelayToken(token: string): void {
  localStorage.setItem(RELAY_TOKEN_STORAGE_KEY, token)
}

function consumeUrlToken(): string | undefined {
  const fromUrl = extractUrlToken(window.location.search)
  if (!fromUrl) return undefined
  storeRelayToken(fromUrl)
  // One-shot: strip the token from the address bar (and the history entry)
  // immediately so it does not linger in the browser chrome or history.
  window.history.replaceState(null, "", window.location.pathname)
  return fromUrl
}

function resolveRelayToken(): string | undefined {
  const fromUrl = consumeUrlToken()
  if (fromUrl) return fromUrl
  const stored = localStorage.getItem(RELAY_TOKEN_STORAGE_KEY)?.trim()
  if (stored) return stored
  const entered = window.prompt("Relay shared token:")?.trim()
  if (!entered) return undefined
  storeRelayToken(entered)
  return entered
}

/**
 * Stale-token recovery (#2857): the relay confirmed THIS stored token was
 * rejected (401). Clear it, re-prompt once per rejection up to a small cap
 * (so a wrong pasted token cannot turn into a prompt loop), and hand the
 * fresh token back to the connection loop. Beyond the cap the loop retries
 * quietly; a page reload restarts the recovery.
 */
let staleTokenPrompts = 0
const STALE_TOKEN_PROMPT_CAP = 2
function handleAuthFailure(setToken: (t: string | undefined) => void): void {
  localStorage.removeItem(RELAY_TOKEN_STORAGE_KEY)
  if (staleTokenPrompts >= STALE_TOKEN_PROMPT_CAP) return
  staleTokenPrompts += 1
  const entered = window.prompt(
    "The relay rejected the stored token as stale. Enter the current shared token:",
  )?.trim()
  if (!entered) return
  storeRelayToken(entered)
  setToken(entered)
}

export default function App() {
  const [connected, setConnected] = createSignal(false)
  const [sessions, setSessions] = createSignal<SessionInfo[]>([])
  const [clients, setClients] = createSignal<ClientInfo[]>([])
  const [pendingAsks, setPendingAsks] = createSignal<PendingAskInfo[]>([])
  const [activity, setActivity] = createSignal<ActivityEntry[]>([])

  function handleEvent(event: DashboardEvent) {
    switch (event.type) {
      case "snapshot":
        setSessions(event.data.sessions)
        setClients(event.data.clients)
        setPendingAsks(event.data.pendingAsks)
        setActivity(event.data.activity.map(serverActivityToLocal))
        break

      case "session:registered":
        setSessions((prev) => {
          const filtered = prev.filter((s) => s.sessionId !== event.data.entry.sessionId)
          return [event.data.entry, ...filtered]
        })
        pushActivity(event)
        break

      case "session:unregistered":
        setSessions((prev) => prev.filter((s) => s.sessionId !== event.data.sessionId))
        pushActivity(event)
        break

      case "client:connected":
        setClients((prev) => {
          const filtered = prev.filter((c) => c.clientId !== event.data.clientId)
          return [...filtered, { clientId: event.data.clientId, ip: event.data.ip, lastSeen: Date.now(), sessions: [] }]
        })
        pushActivity(event)
        break

      case "client:disconnected":
        setClients((prev) => prev.filter((c) => c.clientId !== event.data.clientId))
        pushActivity(event)
        break

      case "ask:created":
        setPendingAsks((prev) => [
          ...prev,
          {
            requestId: event.data.requestId,
            callerClientId: "",
            fromSessionId: event.data.fromSessionId,
            targetSessionId: event.data.toSessionId,
            questionPreview: event.data.questionPreview,
            timeoutMs: event.data.timeoutMs,
            createdAt: event.data.createdAt,
          },
        ])
        pushActivity(event)
        break

      case "ask:replied":
      case "ask:error":
      case "ask:timeout":
        setPendingAsks((prev) => prev.filter((a) => a.requestId !== event.data.requestId))
        pushActivity(event)
        break
    }
  }

  function pushActivity(event: DashboardEvent) {
    if (event.type === "snapshot") return
    const entry: ActivityEntry = {
      id: crypto.randomUUID(),
      type: event.type,
      timestamp: Date.now(),
      data: event.data as Record<string, unknown>,
    }
    setActivity((prev) => [entry, ...prev].slice(0, MAX_ACTIVITY))
  }

  function serverActivityToLocal(sa: ServerActivityEntry): ActivityEntry {
    return {
      id: crypto.randomUUID(),
      type: sa.kind as ActivityEntry["type"],
      timestamp: sa.at,
      data: (sa.data ?? {}) as Record<string, unknown>,
    }
  }

  onMount(() => {
    let conn: ReturnType<typeof createRelayConnection> | null = null
    conn = createRelayConnection({
      onEvent: handleEvent,
      onStatus: (live) => {
        if (live) staleTokenPrompts = 0
        setConnected(live)
      },
      onAuthFailure: () => {
        if (conn) handleAuthFailure((t) => conn?.setToken(t))
      },
      token: resolveRelayToken(),
    })
    onCleanup(() => conn.dispose())
  })

  return (
    <div class="dashboard">
      <header class="header">
        <h1>中继服务控制台</h1>
        <span class={`status ${connected() ? "connected" : "disconnected"}`}>
          {connected() ? "已连接" : "未连接"}
        </span>
      </header>
      <Overview sessions={sessions()} clients={clients()} pendingAsks={pendingAsks()} />
      <div class="panels">
        <SessionsPanel sessions={sessions()} />
        <MessageFlow activity={activity()} pendingAsks={pendingAsks()} />
      </div>
      <ClientsPanel clients={clients()} />
    </div>
  )
}
