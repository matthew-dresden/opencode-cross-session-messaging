/**
 * A FULL secret registry refuses new tokens, typed, at the env load path
 * (getRelayToken), the server resolver (resolveRelayToken), the RelayTransport
 * constructor and connect_relay, and the refusals do not echo the token. The
 * registry is process-wide and a full one is permanent, so the scenario runs
 * in a child process
 * (test/registry-full-probe.ts) that fills it to MAX_REGISTRY_ENTRIES first.
 */
import { describe, expect, test } from "bun:test"
import { mkdtempSync, readFileSync, rmSync, existsSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MAX_REGISTRY_ENTRIES } from "./constants.ts"
import { assertNoSecret, makeSecret } from "./secretFixtures.test.ts"

const PROBE = join(import.meta.dir, "..", "test", "registry-full-probe.ts")

interface Refusal {
  refused: boolean
  name: string
  reason: string
  source: string
  message: string
}

interface ProbeResult {
  filled: number
  load: Refusal
  server: Refusal
  transport: Refusal
  connect: { title: string; output: string }
  switched: number
}

async function runProbe(envToken: string, argToken: string): Promise<{ result: ProbeResult; stdout: string; stderr: string; stateDir: string }> {
  const stateDir = mkdtempSync(join(tmpdir(), "xsm-registry-full-"))
  const env: Record<string, string> = { ...(process.env as Record<string, string>), XDG_STATE_HOME: stateDir, RELAY_TOKEN: envToken, PROBE_TOKEN_ARG: argToken }
  delete env.CROSS_SESSION_RELAY_TOKEN
  const proc = Bun.spawn([process.execPath, PROBE], { env, stdout: "pipe", stderr: "pipe" })
  const [stdout, stderr, code] = await Promise.all([new Response(proc.stdout).text(), new Response(proc.stderr).text(), proc.exited])
  if (code !== 0) throw new Error(`probe exited ${code}: ${stderr}`)
  return { result: JSON.parse(stdout.trim().split("\n").pop() ?? "") as ProbeResult, stdout, stderr, stateDir }
}

describe("registry-full refusal", () => {
  test("the env load path, the server resolver, the RelayTransport constructor and connect_relay refuse a fresh token with the typed registry-full reason, and the refusals, stdout, stderr and log carry no fragment of it", async () => {
    const envToken = makeSecret(110)
    const argToken = makeSecret(111)
    const { result, stdout, stderr, stateDir } = await runProbe(envToken, argToken)
    try {
      expect(result.filled).toBe(MAX_REGISTRY_ENTRIES)

      expect(result.load).toMatchObject({ refused: true, name: "InvalidRelayTokenError", reason: "registry-full", source: "RELAY_TOKEN env" })
      expect(result.server).toMatchObject({ refused: true, name: "InvalidRelayTokenError", reason: "registry-full", source: "RELAY_TOKEN env" })
      expect(result.transport).toMatchObject({ refused: true, name: "InvalidRelayTokenError", reason: "registry-full", source: "RelayTransport token" })

      expect(result.connect.title).toBe("refused")
      expect(result.connect.output).toContain("connect_relay token argument")
      expect(result.connect.output).toContain("registry-full")
      expect(result.switched).toBe(0)

      for (const [label, text] of [
        ["refusals", JSON.stringify([result.load, result.server, result.transport, result.connect])],
        ["stdout", stdout],
        ["stderr", stderr],
      ] as const) {
        assertNoSecret(label, envToken, text)
        assertNoSecret(label, argToken, text)
      }
      const log = join(stateDir, "opencode", "cross-session-messaging.log")
      const logText = existsSync(log) ? readFileSync(log, "utf8") : ""
      assertNoSecret("plugin log", envToken, logText)
      assertNoSecret("plugin log", argToken, logText)
    } finally {
      rmSync(stateDir, { recursive: true, force: true })
    }
  }, 30_000)
})
