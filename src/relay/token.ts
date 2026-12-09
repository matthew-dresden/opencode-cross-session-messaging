import { randomBytes } from "node:crypto"
import * as nodeFs from "node:fs"
import { dirname, join } from "node:path"
import { MAX_RELAY_TOKEN_CHARS, MIN_SECRET_CHARS } from "../constants.ts"
import { registerSecret, ScrubbedError, SecretRegistryFullError } from "../redact.ts"
import { getStateDir } from "../xdg.ts"

/**
 * Shared-token auth for the relay server (security remediation 2026-11).
 *
 * Resolution order (first non-empty wins):
 *   1. explicit `token` option (RelayServer / CLI --token)
 *   2. `RELAY_TOKEN` env var
 *   3. token file `<stateDir>/opencode/cross-session-relay-token` (0600)
 *   4. generate a cryptographically random token and persist it 0600
 *
 * This module does not log the token: callers print the file path or the
 * source descriptor (`tokenSourceDescription`). (The one deliberate log of
 * token-derived text is the masked tail of `maskSecret`, in the
 * transport-init log line.)
 *
 * The token that wins resolution goes through `adoptRelayToken`: it is
 * registered with the scrubber (src/redact.ts) BEFORE it is validated, so a
 * refused value of MIN_SECRET_CHARS or more characters is scrubbed from the
 * errors, logs and tool outputs that pass through the choke point, unless the
 * registry itself refuses it (`registry-full`: the value is not registered). A
 * shorter value is not registered. A malformed value is refused with a typed
 * `InvalidRelayTokenError` (names the source and a reason class, not the
 * value). A refused token is not dropped, defaulted or replaced by a later
 * source.
 *
 * What is enforced per source: `--token`, `RELAY_TOKEN` and the token file are
 * trimmed of surrounding whitespace (a shell and file-newline artefact) and a
 * source that is empty after trimming counts as unset; the client side
 * (src/config.ts) trims the two env vars the same way, while the
 * `connect_relay` argument, the config-file token and the `writeRelayUrl`
 * argument are validated as given (no trimming). `registry-full` is
 * checked first, because the token is registered before its shape is checked.
 */

export const RELAY_TOKEN_FILENAME = "cross-session-relay-token"

/** Tokens of MIN_SECRET_CHARS or more but shorter than this are accepted with a loud warning (shorter ones are refused). */
export const MIN_RECOMMENDED_TOKEN_CHARS = 16

/** True for operator-supplied tokens below the recommended length. Generated tokens (256-bit) never qualify. */
export function isWeakRelayToken(token: string): boolean {
  return token.trim().length < MIN_RECOMMENDED_TOKEN_CHARS
}

/** Why a relay token is refused; `registry-full` means the scrubber registry refused it (see src/redact.ts bounds). */
export type RelayTokenRefusalReason =
  | "too-long"
  | "control-character"
  | "whitespace"
  | "non-ascii"
  | "too-short"
  | "registry-full"

/**
 * Typed refusal of a malformed relay token. The message names the source and
 * the reason class; the token text is not echoed (src/relay/tokenShape.test.ts,
 * "refuses ${variant.name} with a typed error ...").
 */
export class InvalidRelayTokenError extends ScrubbedError {
  readonly source: string
  readonly reason: RelayTokenRefusalReason

  constructor(source: string, reason: RelayTokenRefusalReason) {
    super(
      `the relay token from ${source} is not a valid Authorization bearer value (reason: ${reason}; the value is never echoed); fix or re-derive it`,
    )
    this.name = "InvalidRelayTokenError"
    this.source = source
    this.reason = reason
  }
}

/**
 * Why a relay token shape is unacceptable, or null when it is fine. The code
 * checks the reason classes in this order (src/relay/tokenShape.test.ts
 * classifies the five single shapes and pins that too-long comes before
 * control-character; the rest of the order is read from the code):
 * too-long (over MAX_RELAY_TOKEN_CHARS);
 * control-character (a character below 0x20, or 0x7f: NUL, CR, LF, TAB, DEL);
 * whitespace (a space); non-ascii (above 0x7e); too-short (below
 * MIN_SECRET_CHARS: the scrubber ignores a form that short, so such a token
 * is refused rather than left unscrubbable). A valid token is visible ASCII
 * (0x21-0x7e).
 */
export function relayTokenShapeReason(token: string): RelayTokenRefusalReason | null {
  if (token.length > MAX_RELAY_TOKEN_CHARS) return "too-long"
  if (/[\u0000-\u001f\u007f]/.test(token)) return "control-character"
  if (token.includes(" ")) return "whitespace"
  if (/[^\u0021-\u007e]/.test(token)) return "non-ascii"
  if (token.length < MIN_SECRET_CHARS) return "too-short"
  return null
}

/**
 * The operator-facing detail the config poller logs next to a refusal, worded
 * by the actual reason: a full registry is not a malformed token, and other
 * failures are not called one either. The text is static plus the reason class
 * (src/relay/tokenShape.test.ts, "an Error that is not a token refusal ...").
 */
export function tokenRefusalDetail(err: unknown): string {
  if (err instanceof InvalidRelayTokenError) {
    if (err.reason === "registry-full") {
      return "the secret registry is full, so the effective relay token cannot be registered and the relay policy cannot be evaluated; restart the host to clear it"
    }
    return `the effective relay token is malformed (reason: ${err.reason}), so the relay policy cannot be evaluated; fix or remove the token source named in the error`
  }
  return "the relay policy could not be evaluated; see the error field"
}

/**
 * The single entry for a relay token: register it with the scrubber, then
 * refuse it (InvalidRelayTokenError naming `source`) when it is
 * malformed. Returns the token unchanged.
 */
export function adoptRelayToken(token: string, source: string): string {
  try {
    registerSecret(token, { maxSegmentedChars: MAX_RELAY_TOKEN_CHARS })
  } catch (err) {
    if (err instanceof SecretRegistryFullError) throw new InvalidRelayTokenError(source, "registry-full")
    throw err
  }
  const reason = relayTokenShapeReason(token)
  if (reason !== null) throw new InvalidRelayTokenError(source, reason)
  return token
}

/**
 * The synchronous fs operations the token writer uses, behind one object so
 * the remediation tests can observe the creation mode of the token bytes:
 * before W1-U2c the writer created the FINAL path with default perms and
 * chmodded afterwards, leaving a wide-perms window on the highest-value
 * secret that no post-hoc assertion can see. Production always calls
 * through to the real node:fs implementations here.
 */
export const tokenFileFs = {
  writeFileSync: nodeFs.writeFileSync,
  chmodSync: nodeFs.chmodSync,
  renameSync: nodeFs.renameSync,
  unlinkSync: nodeFs.unlinkSync,
}

export interface ResolveRelayTokenOptions {
  /** Explicit token (CLI --token or RelayServerOptions.token). Wins over env. */
  token?: string
  /** Injectable for tests; defaults to process.env. */
  env?: NodeJS.ProcessEnv
}

/** Absolute path of the relay token file. */
export function relayTokenPath(): string {
  return join(getStateDir(), RELAY_TOKEN_FILENAME)
}

/**
 * Where the resolved token came from, for operator-facing output that must
 * never include the token value itself.
 */
export function tokenSourceDescription(opts: ResolveRelayTokenOptions = {}): string {
  const env = opts.env ?? process.env
  if (opts.token?.trim()) return "--token option"
  if (env.RELAY_TOKEN?.trim()) return "RELAY_TOKEN env"
  return `token file ${relayTokenPath()}`
}

export function resolveRelayToken(
  opts: ResolveRelayTokenOptions = {},
): string {
  const env = opts.env ?? process.env

  const explicit = opts.token?.trim()
  if (explicit) return adoptRelayToken(explicit, "--token option")

  const fromEnv = env.RELAY_TOKEN?.trim()
  if (fromEnv) return adoptRelayToken(fromEnv, "RELAY_TOKEN env")

  const path = relayTokenPath()
  if (nodeFs.existsSync(path)) {
    const fromFile = nodeFs.readFileSync(path, "utf8").trim()
    if (fromFile) return adoptRelayToken(fromFile, `token file ${path}`)
  }

  const generated = randomBytes(32).toString("base64url")
  nodeFs.mkdirSync(dirname(path), { recursive: true })
  // Atomic 0600 write (W1-U2c item C): the token is written to a temp file
  // created with mode 0600, re-chmodded as belt-and-braces, then renamed
  // onto the final path, so the secret never exists with wide permissions,
  // not even transiently.
  const tmp = `${path}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`
  try {
    tokenFileFs.writeFileSync(tmp, generated, {
      encoding: "utf8",
      mode: 0o600,
    })
    tokenFileFs.chmodSync(tmp, 0o600)
    tokenFileFs.renameSync(tmp, path)
  } catch (err) {
    try {
      tokenFileFs.unlinkSync(tmp)
    } catch {
      /* the tmp file may not exist when the write itself failed */
    }
    throw err
  }
  return adoptRelayToken(generated, `generated token file ${path}`)
}
