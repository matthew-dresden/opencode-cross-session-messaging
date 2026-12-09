import type { PluginModule } from "@opencode-ai/plugin"
import { createHash, randomUUID } from "node:crypto"
import { hostname } from "node:os"
import { askAndWaitForReply, type AskClient } from "./askAndWaitForReply.ts"
import {
  getAllowedRelayHosts,
  getRelayToken,
  getRelayUrl,
} from "./config.ts"
import { PLUGIN_ID } from "./constants.ts"
import { createEventHandler, runV2EventSubscription } from "./eventHooks.ts"
import { initLogger, log } from "./logger.ts"
import { errText, scrub } from "./redact.ts"
import { tokenRefusalDetail } from "./relay/token.ts"
import { validateRelayUrl, type RelayUrlDecision } from "./relayPolicy.ts"
import { createAskSessionTool } from "./tools/askSession.ts"
import { createConnectRelayTool } from "./tools/connectRelay.ts"
import { createListSessionsTool } from "./tools/listSessions.ts"
import { createRegisterSessionTool } from "./tools/registerSession.ts"
import { DelegatingTransport } from "./transport/delegating.ts"
import { FileTransport } from "./transport/file.ts"
import { toV2AskClient } from "./v2ClientAdapter.ts"
import { buildV2Tools } from "./v2Tools.ts"
import type { V2Cleanup, V2PluginContext } from "./v2types.ts"

const CONFIG_POLL_MS = 2_000

/**
 * Dual-shape entrypoint, per reference/plugins-migrate-v1.md
 * ("Support V1 and V2 from one package"): V1 hosts call `server()` and V2
 * hosts call `setup()`. The APIs remain separate; this shape does not
 * translate hooks automatically.
 *
 * The V2 half is a plain object matching the `Plugin.define` output shape
 * (`{ id, setup }`) without importing `@opencode/plugin` — the canary probe
 * (matthew-dresden/opencode-plugin-canary, story 2.0) proved the plain-object
 * shape passes V2 schema validation, so the server plugin ships with zero new
 * runtime dependencies.
 *
 * `server()` preserves the V1 surface byte-compatibly (same tool map, event
 * hook wire shape, and dispose behavior) so V1 hosts keep working through the
 * transition window.
 */

// ---------------------------------------------------------------------------
// Shared daemon wiring. Both shapes build the same transport stack; only the
// client seam (V1 SDK client vs V2 ctx domain adapter) and the registration
// surface (V1 tool map vs V2 transform) differ.
// ---------------------------------------------------------------------------

interface DaemonWiring {
  transport: DelegatingTransport
  daemonId: string
  setLastKnownUrl: (url: string) => void
  dispose: () => Promise<void>
}

/**
 * Relay-policy gate for plugin-init and poller connects (security
 * remediation 2026-11): every relay URL honored here must pass the same
 * policy as connect_relay (https-default with loopback-only http, operator
 * host allowlist). Refusals are loud (logged with the policy reason, never
 * swallowed) and leave the transport unchanged.
 */
function relayPolicyDecision(url: string): RelayUrlDecision {
  return validateRelayUrl(url, getAllowedRelayHosts())
}

/**
 * Digest of every config input the relay policy depends on: relay URL,
 * operator allowlist, and the effective token. The poller re-evaluates the
 * policy whenever this digest changes (W1-U2c), so an operator can recover
 * from an init refusal by fixing the allowlist or rotating the token
 * without touching the URL. Hashed so the token value is not stored in
 * state or logs. It reads the effective token through getRelayToken(), which
 * throws InvalidRelayTokenError for a refused token: the config poller catches
 * that, and plugin init lets it propagate.
 */
function relayPolicyDigest(): string {
  return createHash("sha256")
    .update(
      JSON.stringify([getRelayUrl(), getAllowedRelayHosts(), getRelayToken()]),
    )
    .digest("hex")
}

async function wireDaemon(params: {
  client: AskClient
  projectId: string
  directory: string
}): Promise<DaemonWiring> {
  const daemonId = randomUUID()
  const relayUrl = getRelayUrl()
  const device = hostname()

  let inner
  if (relayUrl) {
    const decision = relayPolicyDecision(relayUrl)
    if (decision.ok) {
      const { RelayTransport } = await import("./transport/relay.ts")
      inner = new RelayTransport(relayUrl, getRelayToken() ?? undefined)
      log.info("plugin:init:relay", {
        projectId: params.projectId,
        directory: params.directory,
        daemonId,
        relayUrl,
        device,
      })
    } else {
      // Single refusal log with the full remediation detail (W1-U2c item I):
      // the gate and the wiring must not emit the same refusal twice.
      log.error("plugin:init:relay-refused", {
        relayUrl,
        code: decision.code,
        reason: scrub(decision.message),
        detail:
          "stored relay URL failed the relay policy (https-default + operator allowlist); staying on file IPC until the operator fixes the config or calls connect_relay; the config poller re-evaluates on every policy-input change (relay URL, allowlist, token)",
      })
      inner = new FileTransport(params.client, daemonId)
      log.info("plugin:init:file", {
        projectId: params.projectId,
        directory: params.directory,
        daemonId,
        device,
      })
    }
  } else {
    inner = new FileTransport(params.client, daemonId)
    log.info("plugin:init:file", {
      projectId: params.projectId,
      directory: params.directory,
      daemonId,
      device,
    })
  }

  const transport = new DelegatingTransport(inner)

  transport.startInbox((sessionId, question, opts) =>
    askAndWaitForReply(params.client, sessionId, question, opts),
  )

  let lastDigest = relayPolicyDigest()
  // Generation bypass (W1-U2d amendment item 2): a tool connect bumps this
  // via setLastKnownUrl, forcing the next poll tick to re-evaluate policy
  // even when the config content returned to a previously-seen digest.
  let generation = 0
  let switching = false
  let lastRefusalSignature: string | null = null
  let lastTokenRefusal: string | null = null

  /** Marker kind of the live inner transport ("relay" for RelayTransport). */
  function liveInnerKind(): string | undefined {
    return (transport.inner as unknown as { kind?: unknown }).kind as
      | string
      | undefined
  }

  /**
   * True when the live inner transport is a RelayTransport already targeting
   * exactly this URL and effective token (W1-U2d FIX 2). The comparison runs
   * inside the transport, so the token value never leaves it.
   */
  function liveRelayMatches(
    relayUrl: string,
    token: string | undefined,
  ): boolean {
    if (liveInnerKind() !== "relay") return false
    const candidate = transport.inner as unknown as {
      isTargeting?: (relayUrl: string, token: string | undefined) => boolean
    }
    return (
      typeof candidate.isTargeting === "function" &&
      candidate.isTargeting(relayUrl, token)
    )
  }

  /**
   * One poll-cycle policy evaluation (W1-U2c item A, W1-U2d revision): a
   * policy input changed (or a tool connect forced re-evaluation), so
   * (re)derive the live transport from the current inputs. An allowed URL
   * connects (or reconnects) the relay, except when the live inner is
   * already a RelayTransport targeting exactly that URL + token; a refusal
   * tears down the live relay transport (gated on the actual live inner,
   * not a bookkeeping flag) and falls back to file IPC. Refusal logs are
   * rate-limited to one per distinct refusal state so each cycle does not
   * spam.
   */
  async function evaluatePolicyInputs(currentUrl: string | null): Promise<void> {
    switching = true
    try {
      let decision: RelayUrlDecision | null = null
      if (currentUrl) {
        decision = relayPolicyDecision(currentUrl)
        if (!decision.ok) {
          const signature = JSON.stringify([
            currentUrl,
            decision.code,
            getAllowedRelayHosts(),
          ])
          if (signature !== lastRefusalSignature) {
            lastRefusalSignature = signature
            log.warn("plugin:poller:relay-refused", {
              url: currentUrl,
              code: decision.code,
              reason: scrub(decision.message),
              detail:
                "policy inputs changed but the relay URL still fails the policy (https-default + operator allowlist); fix the config or call connect_relay",
            })
          }
        }
      } else {
        lastRefusalSignature = null
      }
      if (currentUrl !== null && decision !== null && decision.ok) {
        lastRefusalSignature = null
        const currentToken = getRelayToken() ?? undefined
        // W1-U2d FIX 2 short-circuit: the live inner transport is already a
        // RelayTransport targeting exactly this URL + token (connect_relay
        // switched moments ago, or the digest changed without a semantic
        // endpoint change). Keep it: no dispose, no re-register churn.
        if (liveRelayMatches(currentUrl, currentToken)) {
          log.info("config:relay-unchanged", { url: currentUrl })
          return
        }
        const { RelayTransport } = await import("./transport/relay.ts")
        await transport.switchTo(new RelayTransport(currentUrl, currentToken))
        log.info("config:relay-connected", { url: currentUrl })
        return
      }
      // W1-U2d amendment item 1: gate the refusal teardown on the ACTUAL
      // live transport, not a bookkeeping flag - connect_relay swaps the
      // inner without touching any flag, so a tool-connected relay must
      // tear down here too.
      if (liveInnerKind() === "relay") {
        log.error("config:relay-torn-down", {
          url: currentUrl,
          detail:
            "live relay transport no longer matches the relay policy (https-default + operator allowlist); tearing it down and falling back to file IPC",
        })
        await transport.switchTo(new FileTransport(params.client, daemonId))
      }
    } catch (err) {
      log.warn("config:relay-connect-fail", {
        url: currentUrl,
        error: errText(err),
      })
      // Re-arm so the next cycle retries this evaluation instead of
      // swallowing the change.
      lastDigest = ""
    } finally {
      switching = false
    }
  }

  const configPoller = setInterval(() => {
    if (switching) return
    const currentUrl = getRelayUrl()
    let digest: string
    try {
      digest = relayPolicyDigest()
    } catch (err) {
      // A refused relay token (typed InvalidRelayTokenError, which names the
      // source and reason, not the value) is logged when its text differs from
      // the last one logged; a good cycle resets that memory, so a token that
      // recovers and breaks again is logged again. The live transport is left
      // as it is and the next cycle re-checks. This catch keeps a refused
      // token from throwing out of the timer callback.
      const refusal = errText(err)
      if (refusal !== lastTokenRefusal) {
        lastTokenRefusal = refusal
        log.error("plugin:poller:relay-token-refused", {
          error: refusal,
          detail: tokenRefusalDetail(err),
        })
      }
      return
    }
    lastTokenRefusal = null
    // Digest gate with a generation bypass: skip when nothing changed,
    // except when a tool connect bumped the generation (W1-U2d amendment).
    if (digest === lastDigest && generation === 0) return
    lastDigest = digest
    generation = 0
    void evaluatePolicyInputs(currentUrl)
  }, CONFIG_POLL_MS)

  return {
    transport,
    daemonId,
    setLastKnownUrl: (_url: string) => {
      // Tool-connect invalidation (W1-U2d amendment item 2): this hook is
      // the tool-to-wiring contract; the bump forces the next poll tick to
      // re-evaluate policy regardless of digest equality, closing the
      // byte-identical-digest flap window for tool-initiated connects.
      generation += 1
    },
    dispose: async () => {
      clearInterval(configPoller)
      await transport.dispose()
      log.info("plugin:dispose")
    },
  }
}

// ---------------------------------------------------------------------------
// V1 entrypoint — byte-compatible behavior for V1 hosts.
// ---------------------------------------------------------------------------

const v1Plugin: PluginModule = {
  id: PLUGIN_ID,
  server: async (input) => {
    initLogger(input.client)
    const wiring = await wireDaemon({
      client: input.client as unknown as AskClient,
      projectId: input.project.id,
      directory: input.directory,
    })
    return {
      tool: {
        register_session: createRegisterSessionTool(wiring.transport, {
          projectId: input.project.id,
          serverUrl: input.serverUrl.toString(),
          daemonId: wiring.daemonId,
          deviceName: hostname(),
        }),
        list_sessions: createListSessionsTool(wiring.transport, hostname()),
        ask_session: createAskSessionTool(wiring.transport),
        connect_relay: createConnectRelayTool({
          transport: wiring.transport,
          setLastKnownUrl: wiring.setLastKnownUrl,
        }),
      },

      event: createEventHandler(wiring.transport),

      dispose: wiring.dispose,
    }
  },
}

// ---------------------------------------------------------------------------
// V2 entrypoint — plain-object Plugin.define shape.
// ---------------------------------------------------------------------------

const setup = async (ctx: V2PluginContext): Promise<V2Cleanup> => {
  initLogger(null)
  const client = toV2AskClient(ctx.session)
  const wiring = await wireDaemon({
    client,
    projectId: ctx.location.project.id,
    directory: ctx.location.directory,
  })

  const tools = buildV2Tools({
    transport: wiring.transport,
    delegating: wiring.transport,
    projectId: ctx.location.project.id,
    daemonId: wiring.daemonId,
    deviceName: hostname(),
    directory: ctx.location.directory,
    setLastKnownUrl: wiring.setLastKnownUrl,
  })

  // Transforms must stay synchronous and cheap (plugins-migrate-v1, "Migrate
  // custom tools"): the definitions are fully built above; the callback only
  // registers them.
  await ctx.tool.transform((editor) => {
    for (const def of tools) {
      editor.add(def)
    }
  })

  // V2 event subscription (async iterator) with AbortController cleanup —
  // aborted by the cleanup function this setup returns (plugins-migrate-v1,
  // "Migrate events and cleanup").
  const controller = new AbortController()
  void runV2EventSubscription(
    ctx.event.subscribe,
    wiring.transport,
    controller.signal,
  )

  return async () => {
    controller.abort()
    await wiring.dispose()
  }
}

export default {
  ...v1Plugin,
  setup,
}
