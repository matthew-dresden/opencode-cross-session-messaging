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
 * Replacing a short string in logs and outputs would garble ordinary text,
 * so a relay token shorter than this is refused at load (reason `too-short`)
 * rather than left unscrubbable.
 */
export const MIN_SECRET_CHARS = 8

/** At most this many segments (pieces split on whitespace and control characters, at least MIN_SECRET_CHARS long) of one secret are registered. */
export const MAX_SEGMENTS_PER_SECRET = 16

/**
 * Registry bounds. The registry does not evict (evicting would turn a covered
 * secret back into a leakable one): a registration that would exceed either
 * bound is refused with a typed error and the registry is left as it was
 * (src/redact.test.ts, "a full registry refuses with a typed error, leaves
 * the refused secret unregistered, and keeps scrubbing the secrets it already
 * holds"). A process restart clears it.
 */
export const MAX_REGISTRY_ENTRIES = 4096
export const MAX_REGISTRY_CHARS = 1_048_576

/**
 * The longest relay token accepted at load; a longer value is refused (reason
 * `too-long`). A value over this length is registered without segments, and
 * when it fits the registry: the value and its JSON-escaped form both
 * count against MAX_REGISTRY_CHARS, so a value whose escaped form differs
 * from it (a newline, for example) is refused as `registry-full` at about half
 * that budget, or earlier when the budget is partly used, and its forms are
 * not registered.
 */
export const MAX_RELAY_TOKEN_CHARS = 512

/**
 * The masking rule for a secret shown to a human: a secret shorter than
 * MASK_MIN_LENGTH characters shows the placeholder; one of at least
 * MASK_MIN_LENGTH characters shows the placeholder and its last
 * MASK_VISIBLE_CHARS characters, without a leading character (src/redact.test.ts,
 * the maskSecret tests). Characters are Unicode code points. Used by
 * `maskSecret`.
 */
export const MASK_MIN_LENGTH = 16
export const MASK_VISIBLE_CHARS = 4

/**
 * Depth cap for redactValue (a value nested deeper becomes a placeholder) and
 * the depth beyond which scrubError and ScrubbedError replace an error cause
 * by a placeholder. In redactValue cycles are cut (a reference to an ancestor becomes a
 * placeholder). The work of redactValue grows with the number of paths to a
 * shared sub-structure, which is walked once per path (one probe, 8 references
 * per level: 0.4, 0.7 and 2.1 ms at depths 3, 4 and 5), and the code applies
 * no width limit to an object or array. In the shipped sources redactValue is called from the
 * plugin logger (src/logger.ts), which passes the field object a plugin call
 * site builds (read from the code, not pinned by a test).
 */
export const MAX_REDACT_DEPTH = 16
