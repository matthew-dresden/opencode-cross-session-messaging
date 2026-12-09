import { scrubError } from "../redact.ts"

/**
 * The relay transport's network boundary. Every call that can carry the
 * relay token (the Authorization header) goes through these helpers, and
 * every rejection that comes out of the host (fetch, Headers, the response
 * body readers) is replaced by a scrubbed copy: on Node 22 those errors echo
 * the offending header VALUE in their message, and a body parse failure can
 * echo the relay's reply. src/redactCallSites.test.ts fails if any other
 * source file calls fetch with credentials.
 */

async function scrubbed<T>(operation: () => Promise<T>): Promise<T> {
  try {
    return await operation()
  } catch (err) {
    throw scrubError(err)
  }
}

/** `fetch`, rejecting with a scrubbed error. */
export function relayFetch(input: string | URL, init?: RequestInit): Promise<Response> {
  return scrubbed(() => fetch(input, init))
}

/** `response.json()`, rejecting with a scrubbed error. */
export function readRelayJson(response: Response): Promise<unknown> {
  return scrubbed(() => response.json())
}

/** `response.text()`, rejecting with a scrubbed error. */
export function readRelayText(response: Response): Promise<string> {
  return scrubbed(() => response.text())
}
