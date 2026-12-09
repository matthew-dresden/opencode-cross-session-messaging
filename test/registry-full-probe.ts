/**
 * Child process for src/registryFull.test.ts (not a test file: no `.test.`
 * suffix, outside src/, not in the package `files` list). It FILLS the process-wide secret
 * registry to its documented bound, then drives the env load path, the
 * server resolver, the RelayTransport constructor and connect_relay with a
 * fresh, well-formed token and prints what each one did as one JSON line. It
 * runs in its own process because a full registry stays full for the life of
 * a process, which would make other suites in the same process see refusals.
 *
 * Input (environment, fabricated by the parent at run time):
 *   RELAY_TOKEN        the token the env/server load paths see
 *   PROBE_TOKEN_ARG    the token handed to connect_relay
 *   XDG_STATE_HOME     a scratch state directory
 */
import { setAllowedRelayHosts, getRelayToken } from "../src/config.ts"
import { MAX_REGISTRY_ENTRIES } from "../src/constants.ts"
import { registerSecret, SecretRegistryFullError } from "../src/redact.ts"
import { resolveRelayToken } from "../src/relay/token.ts"
import { connectRelayCore } from "../src/tools/connectRelay.ts"
import type { DelegatingTransport } from "../src/transport/delegating.ts"
import { RelayTransport } from "../src/transport/relay.ts"

function required(name: string): string {
  const value = process.env[name]
  if (value === undefined || value === "") throw new Error(`probe input ${name} is not set`)
  return value
}

let filled = 0
for (; filled <= MAX_REGISTRY_ENTRIES; filled += 1) {
  try {
    registerSecret(`fill${String(filled).padStart(8, "0")}`)
  } catch (err) {
    if (err instanceof SecretRegistryFullError) break
    throw err
  }
}

function refusal(fn: () => unknown): unknown {
  try {
    fn()
    return { refused: false }
  } catch (err) {
    const e = err as { name: string; reason?: string; source?: string; message: string }
    return { refused: true, name: e.name, reason: e.reason, source: e.source, message: e.message }
  }
}

await setAllowedRelayHosts(["127.0.0.1"])
let switched = 0
const deps = {
  transport: { switchTo: async () => { switched += 1 } } as unknown as DelegatingTransport,
  setLastKnownUrl: () => {},
}
const connect = await connectRelayCore(deps, "http://127.0.0.1:7351", required("PROBE_TOKEN_ARG"))

console.log(
  JSON.stringify({
    filled,
    load: refusal(() => getRelayToken()),
    server: refusal(() => resolveRelayToken({})),
    transport: refusal(() => new RelayTransport("http://127.0.0.1:7351", required("RELAY_TOKEN"))),
    connect,
    switched,
  }),
)
