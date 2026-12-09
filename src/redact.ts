/**
 * The single scrubbing choke point for secret material.
 *
 * Every secret the plugin loads (the relay token, from any source) is
 * registered here BEFORE it is validated, so even a refused value is covered.
 * Everything the plugin emits is routed through this module:
 *   - log lines        (src/logger.ts: redactValue + scrub at the sink)
 *   - error messages   (ScrubbedError / scrubError / errText)
 *   - tool outputs     (scrub / scrubOutcome at every tool return)
 *   - relay server output (responses and log lines)
 * so a registered secret does not reach a thrown message, a stack, a cause
 * chain, a JSON-serialised error, a log file, a console, or a tool result,
 * whatever code path produced the text. src/redactCallSites.test.ts
 * discovers those sites from the source and fails if one bypasses this file.
 *
 * Why it exists: on Node 22, Headers.set and fetch throw a TypeError whose
 * message embeds the offending header VALUE when it is malformed (interior
 * newline, CR, NUL, ...). Under Bun the host error carries no value, so the
 * plugin cannot rely on the runtime to keep the token out of its own errors.
 *
 * What is registered for each secret: the value itself, its JSON-escaped form
 * (how a serialised log line carries control characters), and up to
 * MAX_SEGMENTS_PER_SECRET whitespace/control-separated segments of at least
 * MIN_SECRET_CHARS characters (a malformed value echoed by a runtime may be
 * split or re-wrapped, but each long piece is still recognisable). A caller
 * that already knows a value is over its length cap passes maxSegmentedChars:
 * a longer value is registered whole, with no segments.
 *
 * Bounds and eviction policy (fail closed): the registry holds at most
 * MAX_REGISTRY_ENTRIES strings and MAX_REGISTRY_CHARS characters and NEVER
 * evicts - an evicted secret would silently become leakable. A registration
 * that would exceed a bound is refused whole (nothing partial is registered)
 * with SecretRegistryFullError; the caller must fail loudly. The registry is
 * process-wide; a restart clears it.
 *
 * Belt and braces for a credential that was never registered: any
 * `Bearer <token-like run>` (any letter case) is scrubbed regardless.
 *
 * Erasable TypeScript only and no imports beyond constants.ts, so the module
 * runs under Node's type stripping as well as under Bun.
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

/** Thrown when a registration would exceed the registry bounds. Its text names the bounds, never a secret. */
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
  /** A value longer than this is registered whole, without segments. */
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

  /** Replaces every registered secret (longest first) and every Bearer credential with a fixed marker. */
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

/** The number of strings in the process-wide registry. */
export function registeredSecretCount(): number {
  return registry.size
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
 * rendered as text. The one way error text enters a log line, a tool output
 * or a thrown message.
 */
export function errText(err: unknown): string {
  return scrub(err instanceof Error ? err.message : textOf(err))
}

/**
 * The masked form of a secret for human eyes: the placeholder for a secret
 * shorter than MASK_MIN_LENGTH characters (and for non-string or empty
 * input), otherwise the placeholder, `...` and the last MASK_VISIBLE_CHARS
 * characters. Counted and sliced by Unicode code points. The only code that
 * may show any part of a secret.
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
 * An Error whose message and cause chain are scrubbed at construction. Every
 * error the plugin builds extends this class (src/redactCallSites.test.ts
 * enforces it), so a secret interpolated into a message never survives.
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
 * scrubbed; other own properties are dropped. The chain is depth-bounded.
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
 * A deep, cycle-safe, depth-bounded, scrubbed copy of a log object (or any
 * value) that is safe to JSON.stringify. Strings and object keys are
 * scrubbed, Errors become plain objects (cause chain and AggregateError
 * members included), binary values become a fixed placeholder. A value whose
 * structure cannot even be enumerated (a hostile Proxy) throws, and the
 * caller must fail closed - never serialise the raw value instead.
 */
export function redactValue(value: unknown): unknown {
  return walk(value, 0, new Set())
}
