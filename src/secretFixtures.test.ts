/**
 * Shared fixtures for the secret-hygiene suites (not a test file itself: it
 * holds no tests; the `.test.ts` suffix keeps it out of the published
 * tarball; the package.json `files` list has a negated pattern for
 * `*.test.ts` files under src).
 *
 * The secrets built here are fabricated at run time from non-secret-shaped
 * parts; they are not real credentials.
 */
import { inspect } from "node:util"

/** The shortest fragment a leak assertion looks for (the scrubbing floor). */
const WINDOW = 8

/** The leading characters of the secrets makeSecret builds (distinctive on purpose). */
export const LEAD = "qZx"

function id(n: number): string {
  return String(n).padStart(3, "0")
}

/**
 * A fabricated secret of three segments (of at least 8 characters) joined by
 * `separator`. `n` is embedded in the three segments, so the segments of a secret
 * built with one `n` differ from those built with another, which lets a leak
 * be attributed to its secret.
 */
export function makeSecret(n: number, separator = ""): string {
  return [
    `${LEAD}${id(n)}alphaseg`,
    `m${id(n)}betasegment`,
    `gammaseg${id(n)}Zq`,
  ].join(separator)
}

let longSecret: string | undefined

/**
 * A fabricated secret of at least 64 KiB with an interior newline and a unique
 * head and tail. One value per process: the scrubber registry has limits
 * (process-wide, by characters), so the suites that use this fixture share
 * one instance, which is registered once.
 */
export function makeLongSecret(): string {
  longSecret ??= buildLongSecret()
  return longSecret
}

function buildLongSecret(): string {
  const head = `${LEAD}900head`
  const tail = `tail900Zq`
  const half = (char: string): string => {
    const parts: string[] = []
    let size = 0
    for (let i = 0; size < 33 * 1024; i += 1) {
      const piece = `${char}${i}w`
      parts.push(piece)
      size += piece.length
    }
    return parts.join("")
  }
  return `${head}${half("a")}\n${half("b")}${tail}`
}

export interface MalformedVariant {
  name: string
  /** Reason class the refusal must report. */
  reason: string
  /** Whether the value can be placed in process.env (a NUL character is not accepted there). */
  envSafe: boolean
  make: (n: number) => string
}

/** The malformed shapes the suites exercise: newline, CR, CRLF, NUL, TAB, other control characters, space, non-ASCII, very long. */
export const MALFORMED_VARIANTS: MalformedVariant[] = [
  { name: "an interior newline", reason: "control-character", envSafe: true, make: (n) => makeSecret(n, "\n") },
  { name: "an interior CR", reason: "control-character", envSafe: true, make: (n) => makeSecret(n, "\r") },
  { name: "an interior CRLF", reason: "control-character", envSafe: true, make: (n) => makeSecret(n, "\r\n") },
  { name: "an interior NUL", reason: "control-character", envSafe: false, make: (n) => makeSecret(n, "\0") },
  { name: "an interior TAB", reason: "control-character", envSafe: true, make: (n) => makeSecret(n, "\t") },
  { name: "an interior ESC/BEL/DEL control mix", reason: "control-character", envSafe: true, make: (n) => makeSecret(n, "\u001b\u0007\u007f") },
  { name: "an interior space", reason: "whitespace", envSafe: true, make: (n) => makeSecret(n, " ") },
  { name: "a non-ASCII character", reason: "non-ascii", envSafe: true, make: (n) => `${makeSecret(n)}\u00e9` },
  { name: "a value of at least 64 KiB", reason: "too-long", envSafe: true, make: () => makeLongSecret() },
]

/** Substrings of `secret` that the suites require to be absent from the outputs they inspect. */
export function forbiddenFragments(secret: string): string[] {
  const out = new Set<string>([secret, JSON.stringify(secret).slice(1, -1)])
  for (const segment of secret.split(/[\s\u0000-\u001f\u007f]+/)) {
    if (segment.length >= WINDOW) {
      out.add(segment)
      out.add(JSON.stringify(segment).slice(1, -1))
    }
  }
  // The WINDOW-character windows that hold no whitespace or control
  // character: consecutive windows (step 1) while the secret is under 128
  // characters, step N = floor(length / 64) from 128 characters up. A truncated or
  // re-wrapped echo of a part of the value is caught in the windows checked.
  const step = Math.max(1, Math.floor(secret.length / 64))
  for (let at = 0; at + WINDOW <= secret.length; at += step) {
    const window = secret.slice(at, at + WINDOW)
    if (!/[\s\u0000-\u001f\u007f]/.test(window)) out.add(window)
  }
  out.add(secret.slice(0, 4))
  return [...out].filter((fragment) => fragment.length > 0)
}

/** The last four characters (policed separately: a masked tail is the one allowed key-derived text). */
export function tail4(secret: string): string {
  return Array.from(secret).slice(-4).join("")
}

function shown(fragment: string): string {
  return JSON.stringify(
    fragment.length > 40 ? `${fragment.slice(0, 40)}...(${fragment.length} chars)` : fragment,
  )
}

/** Throws (naming the label and a shortened fragment, not the full secret) when `text` carries a part of `secret`. */
export function assertNoSecret(
  label: string,
  secret: string,
  text: string,
  { allowTail = false }: { allowTail?: boolean } = {},
): void {
  const fragments = forbiddenFragments(secret)
  if (!allowTail) fragments.push(tail4(secret))
  for (const fragment of fragments) {
    if (text.includes(fragment)) {
      throw new Error(`${label}: leaked ${shown(fragment)}`)
    }
  }
}

/** A thrown value rendered the ways the suites inspect it: inspect, JSON, String, and the cause links' message, stack and JSON. */
export function errorArtifacts(thrown: unknown): Array<[string, string]> {
  if (!(thrown instanceof Error)) return [["thrown value", String(thrown)]]
  const artifacts: Array<[string, string]> = [
    ["inspect", inspect(thrown, { depth: null })],
    ["json", JSON.stringify(thrown, Object.getOwnPropertyNames(thrown))],
    ["string", String(thrown)],
  ]
  const seen = new Set<unknown>()
  let depth = 0
  for (let link: unknown = thrown; link instanceof Error && !seen.has(link); link = link.cause, depth += 1) {
    seen.add(link)
    artifacts.push(
      [`message[${depth}]`, link.message],
      [`stack[${depth}]`, String(link.stack)],
      [`json[${depth}]`, JSON.stringify(link, Object.getOwnPropertyNames(link))],
    )
  }
  return artifacts
}

/**
 * The error Node 22 raises for a malformed header value: the message echoes
 * the offending VALUE. Captured with
 *   node -e 'new Headers().set("authorization", "Bearer a\nb")'
 * on Node v22.23.2: `Headers.set: "Bearer a\nb" is an invalid header value.`
 * (`Headers.append` for the constructor / fetch init form). Under Bun the
 * host error carries no value, so the suites build the Node message text
 * themselves to stay meaningful under the repo's bun test runner.
 */
export function nodeHeadersError(value: string, method: "set" | "append" = "set"): TypeError {
  return new TypeError(`Headers.${method}: "${value}" is an invalid header value.`)
}
