import { appendFileSync, mkdirSync } from "node:fs"
import { dirname, join } from "node:path"
import type { PluginInput } from "@opencode-ai/plugin"
import { PLUGIN_ID } from "./constants.ts"
import { redactValue, scrub } from "./redact.ts"
import { getStateDir } from "./xdg.ts"

type Client = PluginInput["client"]
type Level = "debug" | "info" | "warn" | "error"

/**
 * What a log line carries in place of its fields when redacting them throws.
 * Fail closed: the raw object is not serialised instead (src/secretLeak.test.ts,
 * "when redaction itself throws ... (fail closed)").
 */
const REDACTION_FAILED = "[fields dropped: redaction failed]"

let client: Client | null = null
let logPath: string | null = null

function getLogPath(): string {
  if (!logPath) {
    logPath = join(getStateDir(), "cross-session-messaging.log")
    mkdirSync(dirname(logPath), { recursive: true })
  }
  return logPath
}

/** The V2 setup path passes null — the V2 logger is file-only (`void client`). */
export function initLogger(c: Client | null): void {
  client = c
}

/**
 * The plugin log's one write path. Fields are redacted (strings, keys,
 * Errors with their stack and cause chain) before they are serialised, and
 * the finished line is scrubbed again at the sink, so a registered secret is
 * replaced (value, JSON-escaped form and segments) before the line is
 * written (src/redact.ts).
 */
function emit(level: Level, tag: string, extra?: unknown): void {
  let payload = ""
  if (extra !== undefined) {
    try {
      payload = ` ${JSON.stringify(redactValue(extra))}`
    } catch {
      payload = ` ${REDACTION_FAILED}`
    }
  }
  const ts = new Date().toISOString()
  const line = `${ts} [${level}] ${PLUGIN_ID}: ${tag}${payload}\n`
  try {
    appendFileSync(getLogPath(), scrub(line))
  } catch {
    /* ignore write failures */
  }
  void client
}

export function getLogFilePath(): string {
  return getLogPath()
}

export const log = {
  debug: (tag: string, extra?: unknown): void => emit("debug", tag, extra),
  info: (tag: string, extra?: unknown): void => emit("info", tag, extra),
  warn: (tag: string, extra?: unknown): void => emit("warn", tag, extra),
  error: (tag: string, extra?: unknown): void => emit("error", tag, extra),
}
