/**
 * The scrubbing choke point for secret material (the relay token).
 *
 * The token that wins resolution on each side is registered here BEFORE it is
 * validated (src/relay/token.ts `adoptRelayToken`), so a refused value is
 * covered too. A registered secret is then replaced by [REDACTED] in:
 *   - the plugin log        (src/logger.ts: redactValue on the fields, scrub on
 *                            the finished line)
 *   - plugin-built errors   (ScrubbedError scrubs message and cause chain at
 *                            construction; scrubError copies a foreign error,
 *                            as src/transport/relayFetch.ts does for fetch and
 *                            body-reader rejections; errText renders a caught
 *                            value as scrubbed text)
 *   - tool outputs          (scrub / scrubOutcome at the V1 execute returns,
 *                            scrub in the V2 toContent helper)
 *   - the relay server's log lines, its WebSocket broadcast and snapshot
 *     messages and its 500 error body (src/relay/server.ts), the relay CLI's
 *     console output (src/relay/cli.ts), and error text in TUI toasts
 *     (tui.tsx).
 * NOT scrubbed: the relay server's HTTP data responses (/stats, /api/poll,
 * session lists, lookups, ask results), which carry the authenticated
 * clients' own fields plus server-assigned ids and timestamps; the question
 * and reply text relayed between sessions; the files in the state directory
 * other than the plugin and relay server logs; and anything the host or
 * runtime prints itself. src/redactCallSites.test.ts discovers log sinks,
 * error formatting, error constructions, throws, fetch calls and tool
 * execute returns from the source and fails if one of those bypasses this
 * module; it does not cover the other emit paths listed as scrubbed above.
 *
 * Why it exists: on Node 22, Headers.set and fetch throw a TypeError whose
 * message embeds the offending header VALUE when it is malformed (interior
 * newline, CR, NUL, ...). Under Bun the host error carries no value, so the
 * plugin cannot rely on the runtime to keep the token out of its own errors.
 *
 * What is registered for each secret (a form shorter than MIN_SECRET_CHARS
 * is skipped): the value itself and its JSON-escaped form (how a serialised
 * log line carries control characters), at any length the registry bounds
 * allow; and, unless the
 * value is longer than the caller's maxSegmentedChars, up to
 * MAX_SEGMENTS_PER_SECRET segments of at least MIN_SECRET_CHARS characters,
 * each with its own JSON-escaped form. Segments are the pieces left when the
 * value is split on runs of whitespace and control characters (a malformed
 * value echoed by a runtime may be split or re-wrapped, but each long piece is
 * still recognisable). A longer value is registered whole (within the
 * registry bounds), with its JSON-escaped form and no segments.
 *
 * Bounds and eviction policy (fail closed): the registry holds at most
 * MAX_REGISTRY_ENTRIES strings and MAX_REGISTRY_CHARS characters and does not
 * evict - an evicted secret would silently become leakable. A registration
 * that would exceed a bound is refused whole (nothing partial is registered)
 * with SecretRegistryFullError; the caller must fail loudly. The registry is
 * process-wide; a restart clears it.
 *
 * As a backstop for a credential that was never registered: `Bearer`
 * (any letter case), whitespace and a run of at least MIN_SECRET_CHARS
 * characters that holds no whitespace, quote, angle bracket, comma or
 * semicolon is scrubbed regardless.
 *
 * Erasable TypeScript only; the only imports are node:util and constants.ts,
 * so the module runs under Node's type stripping as well as under Bun.
 */
import { types } from "node:util"
import {
  MASK_MIN_LENGTH,
  MASK_VISIBLE_CHARS,
  MAX_REDACT_DEPTH,
  MAX_REGISTRY_CHARS,
  MAX_REGISTRY_ENTRIES,
  MAX_SEGMENTS_PER_SECRET,
  MIN_SECRET_CHARS,
} from "./constants.ts"

export const REDACTED = "[REDACTED]"
export const MASK_PLACEHOLDER = "****"
const BINARY_PLACEHOLDER = "[binary]"
const MAX_DEPTH_PLACEHOLDER = "[max-depth]"
const CIRCULAR_PLACEHOLDER = "[circular]"
const UNREADABLE_PLACEHOLDER = "[unreadable]"
const UNPRINTABLE_PLACEHOLDER = "[unprintable]"
const CHAIN_TRUNCATED_PLACEHOLDER = "[cause chain truncated]"

const SEGMENT_SEPARATOR = /[\s\u0000-\u001f\u007f]+/
const BEARER = new RegExp(`\\bBearer\\s+[^\\s"'<>,;]{${MIN_SECRET_CHARS},}`, "gi")

/**
 * Thrown when a registration would exceed the registry bounds. Its text names
 * the bounds only. It extends Error, not ScrubbedError, because ScrubbedError
 * is defined below and this message carries no caller-supplied text;
 * adoptRelayToken converts it into a typed InvalidRelayTokenError.
 */
export class SecretRegistryFullError extends Error {
  constructor(maxEntries: number, maxChars: number) {
    super(
      `the secret registry is full (limit ${maxEntries} entries / ${maxChars} characters) and never evicts; ` +
        "restart the host to clear it",
    )
    this.name = "SecretRegistryFullError"
  }
}

export interface RegistryLimits {
  maxEntries: number
  maxChars: number
}

export interface RegisterOptions {
  /** A value longer than this is registered whole (within the registry bounds), without segments. */
  maxSegmentedChars?: number
}

/** A bounded, never-evicting set of secret strings that scrubs text of every member. */
export class SecretRegistry {
  private readonly secrets = new Set<string>()
  private readonly limits: RegistryLimits
  private chars = 0
  private ordered: string[] = [] // longest first, rebuilt lazily by scrub
  private dirty = false

  constructor(limits: RegistryLimits = { maxEntries: MAX_REGISTRY_ENTRIES, maxChars: MAX_REGISTRY_CHARS }) {
    this.limits = limits
  }

  /** The number of registered strings. */
  get size(): number {
    return this.secrets.size
  }

  /** Registers a secret and its derived forms, all or nothing. The empty string is ignored. */
  register(value: string, { maxSegmentedChars = Number.POSITIVE_INFINITY }: RegisterOptions = {}): void {
    if (value.length === 0) return
    // Fail before deriving anything from a value that can never fit.
    if (value.length > this.limits.maxChars) {
      throw new SecretRegistryFullError(this.limits.maxEntries, this.limits.maxChars)
    }
    const fresh = new Set<string>()
    const want = (candidate: string): void => {
      if (candidate.length >= MIN_SECRET_CHARS && !this.secrets.has(candidate)) fresh.add(candidate)
    }
    want(value)
    want(JSON.stringify(value).slice(1, -1))
    if (value.length <= maxSegmentedChars) {
      let segmentCount = 0
      for (const segment of value.split(SEGMENT_SEPARATOR)) {
        if (segment.length < MIN_SECRET_CHARS) continue
        if (segmentCount === MAX_SEGMENTS_PER_SECRET) break
        segmentCount += 1
        want(segment)
        want(JSON.stringify(segment).slice(1, -1))
      }
    }
    let freshChars = 0
    for (const candidate of fresh) freshChars += candidate.length
    if (
      this.secrets.size + fresh.size > this.limits.maxEntries ||
      this.chars + freshChars > this.limits.maxChars
    ) {
      throw new SecretRegistryFullError(this.limits.maxEntries, this.limits.maxChars)
    }
    for (const candidate of fresh) this.secrets.add(candidate)
    this.chars += freshChars
    if (fresh.size > 0) this.dirty = true
  }

  /** Replaces each registered secret (longest first) and each run the BEARER pattern matches with a fixed marker. */
  scrub(text: string): string {
    if (this.dirty) {
      this.ordered = [...this.secrets].sort((a, b) => b.length - a.length)
      this.dirty = false
    }
    let out = text
    for (const secret of this.ordered) {
      if (out.includes(secret)) out = out.split(secret).join(REDACTED)
    }
    return out.replace(BEARER, `Bearer ${REDACTED}`)
  }
}

const registry = new SecretRegistry()

/** Registers a secret with the process-wide registry (throws SecretRegistryFullError when it is full). */
export function registerSecret(value: string, options?: RegisterOptions): void {
  registry.register(value, options)
}

function textOf(value: unknown): string {
  if (typeof value === "string") return value
  try {
    return String(value)
  } catch {
    return UNPRINTABLE_PLACEHOLDER
  }
}

/** Scrubs registered secrets and Bearer credentials from any value rendered as text. */
export function scrub(text: unknown): string {
  return registry.scrub(textOf(text))
}

/**
 * The scrubbed message of a caught value: an Error's message, anything else
 * rendered as text. Error text is put into log fields, tool outputs and
 * messages through this function; src/redactCallSites.test.ts flags
 * String(), template and `+` formatting of a caught value outside a choke
 * call.
 */
export function errText(err: unknown): string {
  return scrub(err instanceof Error ? err.message : textOf(err))
}

/**
 * The masked form of a secret for human eyes: the placeholder for a secret
 * shorter than MASK_MIN_LENGTH characters (and for non-string or empty
 * input), otherwise the placeholder, `...` and the last MASK_VISIBLE_CHARS
 * characters. Counted and sliced by Unicode code points. This is the
 * plugin's masking function (src/redactCallSites.test.ts flags `.slice` and
 * friends on token-like names elsewhere).
 */
export function maskSecret(secret: unknown): string {
  if (typeof secret !== "string") return MASK_PLACEHOLDER
  const points = Array.from(secret)
  if (points.length < MASK_MIN_LENGTH) return MASK_PLACEHOLDER
  return `${MASK_PLACEHOLDER}...${points.slice(-MASK_VISIBLE_CHARS).join("")}`
}

function read<T>(fn: () => T): T | typeof UNREADABLE_PLACEHOLDER {
  try {
    return fn()
  } catch {
    return UNREADABLE_PLACEHOLDER
  }
}

function copyError(err: unknown, depth: number): ScrubbedError {
  if (depth > MAX_REDACT_DEPTH) return new ScrubbedError(CHAIN_TRUNCATED_PLACEHOLDER)
  if (!(err instanceof Error)) return new ScrubbedError(textOf(err))
  const copy = new ScrubbedError(textOf(read(() => err.message)))
  copy.name = scrub(read(() => err.name))
  copy.stack = scrub(read(() => String(err.stack)))
  const code = read(() => (err as { code?: unknown }).code)
  if (typeof code === "string") (copy as { code?: string }).code = scrub(code)
  const cause = read(() => err.cause)
  if (cause !== undefined) copy.cause = copyError(cause, depth + 1)
  return copy
}

/**
 * An Error whose message and cause chain are scrubbed at construction. The
 * errors the plugin constructs outside this file are ScrubbedError itself or
 * a subclass of it (src/redactCallSites.test.ts flags a `new XError` or an
 * `extends` of anything else), so a secret registered before construction
 * does not survive in the message or the cause chain.
 */
export class ScrubbedError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(scrub(message))
    if (options !== undefined && "cause" in options) this.cause = copyError(options.cause, 1)
  }
}

/**
 * A scrubbed copy of any caught value, for errors that originate in the host
 * (fetch, Headers): message, name, stack, string code and the cause chain are
 * scrubbed; other own properties are dropped. The chain is cut once its
 * depth exceeds MAX_REDACT_DEPTH.
 */
export function scrubError(err: unknown): Error {
  return copyError(err, 0)
}

/** A tool outcome with its title and output scrubbed; every other field is kept. */
export function scrubOutcome<T extends { title: string; output: string }>(outcome: T): T {
  return { ...outcome, title: scrub(outcome.title), output: scrub(outcome.output) }
}

function readProperty(source: unknown, key: string | number, depth: number, ancestors: Set<unknown>): unknown {
  let raw: unknown
  try {
    raw = (source as Record<string | number, unknown>)[key]
  } catch {
    return UNREADABLE_PLACEHOLDER
  }
  return walk(raw, depth + 1, ancestors)
}

function plainObject(source: object, depth: number, ancestors: Set<unknown>, skip: string[] = []): Record<string, unknown> {
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(source)) {
    if (skip.includes(key)) continue
    out[scrub(key)] = readProperty(source, key, depth, ancestors)
  }
  return out
}

/** An Error becomes a plain object: own properties, cause chain and AggregateError members all ride along, scrubbed. */
function errorObject(err: Error, depth: number, ancestors: Set<unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {
    name: readProperty(err, "name", depth, ancestors),
    code: readProperty(err, "code", depth, ancestors),
    message: readProperty(err, "message", depth, ancestors),
    stack: readProperty(err, "stack", depth, ancestors),
    cause: readProperty(err, "cause", depth, ancestors),
  }
  if ("errors" in err) out.errors = readProperty(err, "errors", depth, ancestors)
  return { ...plainObject(err, depth, ancestors, [...Object.keys(out), "errors"]), ...out }
}

function walk(value: unknown, depth: number, ancestors: Set<unknown>): unknown {
  switch (typeof value) {
    case "string":
      return scrub(value)
    case "number":
    case "boolean":
    case "undefined":
      return value
    case "bigint":
    case "symbol":
      return scrub(textOf(value))
    case "function":
      return "[function]"
    default:
  }
  if (value === null) return null
  if (depth >= MAX_REDACT_DEPTH) return MAX_DEPTH_PLACEHOLDER
  if (ArrayBuffer.isView(value) || types.isAnyArrayBuffer(value)) return BINARY_PLACEHOLDER
  if (ancestors.has(value)) return CIRCULAR_PLACEHOLDER
  ancestors.add(value)
  try {
    if (value instanceof Error || types.isNativeError(value)) return errorObject(value as Error, depth, ancestors)
    if (Array.isArray(value)) return value.map((_, i) => readProperty(value, i, depth, ancestors))
    if (value instanceof Map) return [...value].map(([k, v]) => [walk(k, depth + 1, ancestors), walk(v, depth + 1, ancestors)])
    if (value instanceof Set) return [...value].map((v) => walk(v, depth + 1, ancestors))
    const withJson = value as { toJSON?: unknown }
    if (typeof withJson.toJSON === "function") return walk((withJson.toJSON as () => unknown).call(value), depth + 1, ancestors)
    return plainObject(value as object, depth, ancestors)
  } finally {
    ancestors.delete(value)
  }
}

/**
 * A scrubbed copy of a log object (or any value) that is safe to
 * JSON.stringify. Depth is capped at MAX_REDACT_DEPTH and cycles are cut, but
 * the total work is not bounded: a sub-structure reachable by several paths
 * is walked once per path and wide arrays are not limited. Its only non-test
 * caller is the plugin logger (src/logger.ts). Strings and object keys are
 * scrubbed, Errors become plain objects (cause chain and AggregateError
 * members included), binary values become a fixed placeholder. A value whose
 * structure cannot even be enumerated (a hostile Proxy) throws, and the
 * caller must fail closed and not serialise the raw value instead.
 */
export function redactValue(value: unknown): unknown {
  return walk(value, 0, new Set())
}
