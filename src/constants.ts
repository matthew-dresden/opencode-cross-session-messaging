/**
 * All timeouts, backoff, and filesystem-layout constants for the plugin.
 * Corresponds to executable plan §T3.
 *
 * Every value that could plausibly need tuning lives here — no timeouts /
 * paths / backoff numbers are allowed to leak into other modules.
 */

/** Plugin identifier — used for log tags and future permission scoping. */
export const PLUGIN_ID = "cross-session-messaging" as const

/** Default reply-wait budget for `ask_session` (caller may override up to MAX). */
export const DEFAULT_ASK_TIMEOUT_MS = 60_000

/** Hard upper bound for `ask_session`'s `timeoutMs` argument (10 min). */
export const MAX_ASK_TIMEOUT_MS = 10 * 60_000

/**
 * Portion of the total ask budget reserved for waiting on the target to
 * become idle before we even send the prompt. Capped so we don't burn the
 * whole budget waiting.
 */
export const IDLE_WAIT_BUDGET_MS = 45_000

/** First poll interval on `session.status()`; grows by BACKOFF_FACTOR up to MAX. */
export const POLL_INITIAL_DELAY_MS = 250
export const POLL_MAX_DELAY_MS = 2_000
export const POLL_BACKOFF_FACTOR = 2

/**
 * Registry file layout. Registry path is `${stateDir}/opencode/agents-registry.json`
 * where `stateDir` is `$XDG_STATE_HOME` or `$HOME/.local/state` (see `xdg.ts`).
 */
export const REGISTRY_DIR_NAME = "opencode"
export const REGISTRY_FILENAME = "agents-registry.json"

/**
 * Registry entries older than this in `updatedAt` are hidden by
 * `list_sessions`. Defense-in-depth for a missed `session.deleted` event.
 */
export const STALE_ENTRY_TTL_MS = 24 * 60 * 60 * 1000

/** File-based cross-daemon IPC. */
export const MESSAGES_DIR_NAME = "messages"
export const RESPONSE_POLL_MS = 500
export const INBOX_POLL_MS = 1_000
export const INBOX_REQUEST_TIMEOUT_MS = 5 * 60_000

export const RELAY_DEFAULT_PORT = 7351
export const RELAY_RECONNECT_MS = 3_000
export const RELAY_RECONNECT_MAX_MS = 30_000

/** HTTP polling interval for relay transport (max 1 request per second). */
export const RELAY_HTTP_POLL_MS = 1_000

/** How often to auto-discover and register local sessions with the transport. */
export const SESSION_DISCOVERY_MS = 10_000

/**
 * Secret hygiene (src/redact.ts, src/relay/token.ts). The relay token that
 * wins resolution is registered with the scrubber, which replaces it in the
 * sinks listed in the src/redact.ts header.
 */

/**
 * The shortest secret (or separated segment of one) the scrubber registers.
 * Replacing a handful of characters everywhere would garble ordinary text,
 * so a relay token shorter than this is refused at load (reason `too-short`)
 * rather than left unscrubbable.
 */
export const MIN_SECRET_CHARS = 8

/** At most this many segments (pieces split on whitespace and control characters, each at least MIN_SECRET_CHARS long) of one secret are registered. */
export const MAX_SEGMENTS_PER_SECRET = 16

/**
 * Registry bounds. The registry never evicts (evicting would turn a covered
 * secret back into a leakable one): a registration that would exceed either
 * bound is refused whole, with a typed error. A process restart clears it.
 */
export const MAX_REGISTRY_ENTRIES = 4096
export const MAX_REGISTRY_CHARS = 1_048_576

/** The longest relay token accepted at load; a longer value is refused (reason `too-long`); up to MAX_REGISTRY_CHARS characters it is registered whole (with its JSON-escaped form), without segments, and above that it is refused as `registry-full` with nothing registered. */
export const MAX_RELAY_TOKEN_CHARS = 512

/**
 * The masking rule for a secret shown to a human: a secret shorter than
 * MASK_MIN_LENGTH characters reveals nothing; one of at least MASK_MIN_LENGTH
 * characters reveals only its last MASK_VISIBLE_CHARS characters, never a
 * leading character. Characters are Unicode code points. Used by
 * `maskSecret`.
 */
export const MASK_MIN_LENGTH = 16
export const MASK_VISIBLE_CHARS = 4

/**
 * Depth cap for redactValue (a value nested deeper becomes a placeholder) and
 * the depth beyond which scrubError and ScrubbedError replace an error cause
 * by a placeholder. In redactValue cycles are cut (a reference to an ancestor becomes a
 * placeholder). The total work of redactValue is NOT bounded: a sub-structure
 * reachable by several paths is walked once per path, and a wide object or
 * array is not limited. redactValue's only non-test caller is the plugin
 * logger (src/logger.ts), which passes the field object a plugin call site
 * builds.
 */
export const MAX_REDACT_DEPTH = 16
