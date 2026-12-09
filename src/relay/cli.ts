#!/usr/bin/env bun
import { parseArgs } from "node:util"
import { RELAY_DEFAULT_PORT } from "../constants.ts"
import { errText, scrub } from "../redact.ts"
import type { LogEvent } from "./core.ts"
import { RelayServer } from "./server.ts"
import { relayTokenPath, tokenSourceDescription } from "./token.ts"

/** The CLI's console output goes through this function and `fail`; src/redactCallSites.test.ts (rule 1) requires the argument of a console call to be a scrub() call. */
function print(text: string): void {
  console.log(scrub(text))
}

/** Prints a scrubbed diagnostic to stderr and exits non-zero. */
function fail(text: string): never {
  console.error(scrub(text))
  process.exit(1)
}

const { values } = parseArgs({
  args: process.argv.slice(2),
  options: {
    port: { type: "string", short: "p", default: String(RELAY_DEFAULT_PORT) },
    host: { type: "string", short: "h", default: "127.0.0.1" },
    token: { type: "string" },
    previews: { type: "boolean", default: false },
  },
})

const port = Number.parseInt(values.port ?? String(RELAY_DEFAULT_PORT), 10)
if (!Number.isFinite(port) || port <= 0 || port > 65535) {
  fail(`Invalid --port value: ${values.port}`)
}

const host = (values.host ?? "127.0.0.1").trim()
if (host.length === 0) {
  fail("Invalid --host value: must be a non-empty interface address")
}

const server = new RelayServer({
  port,
  host,
  token: values.token,
  previews: values.previews,
})

server.core.on("log", (evt: LogEvent) => {
  const ts = new Date().toISOString()
  print(`${ts} [${evt.level}] ${evt.tag}: ${scrub(evt.message)}`)
})

try {
  server.start()
} catch (err) {
  fail(`Relay server failed to start: ${errText(err)}`)
}

print(`Cross-session relay server listening on http://${host}:${port}`)
print(`Dashboard: http://localhost:${port}/`)
print(
  `(the dashboard prompts once for the relay token and caches it in localStorage)`,
)
print(`WebSocket: ws://localhost:${port}/ws?token=<relay-token>`)
print(`Auth: /api/*, /stats and /ws require the shared relay token`)
print(`Token source: ${tokenSourceDescription({ token: values.token })}`)
print(
  `Clients authenticate with "Authorization: Bearer <token>" or "?token=<token>";`,
)
print(
  `the token value is in RELAY_TOKEN or the token file: ${relayTokenPath()}`,
)
print(
  `Bind: ${host} (loopback by default; pass --host to bind another interface explicitly)`,
)
if (!values.previews) {
  print(
    `Privacy: question previews are OFF (broadcasts and the dashboard snapshot carry session ids, task summaries, directories, project ids, device names, client IPs, and timing; question text only with --previews)`,
  )
}

let stopping = false
function shutdown(signal: string): void {
  if (stopping) return
  stopping = true
  print(`\nReceived ${signal}, shutting down...`)
  server.stop()
  process.exit(0)
}

process.on("SIGINT", () => shutdown("SIGINT"))
process.on("SIGTERM", () => shutdown("SIGTERM"))
