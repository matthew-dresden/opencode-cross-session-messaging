import { scrubError } from "../redact.ts"

/**
 * The relay transport's network boundary. The transport's fetch calls (which
 * carry the Authorization header) go through these helpers, and a rejection
 * of fetch or of a response body reader is replaced by a scrubbed copy: on
 * Node 22 a malformed header value makes fetch reject with a message that
 * echoes the VALUE, and a body parse failure can echo the relay's reply.
 * src/redactCallSites.test.ts fails if a `fetch(` appears elsewhere under
 * src/.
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
