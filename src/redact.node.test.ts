/**
 * The REAL host error, under whichever runtime runs this file.
 *
 * The repo's runner is `bun test`, and under Bun the host's Headers/fetch
 * errors do not echo a malformed header value. Node 22 does:
 *   Headers.set: "<value>" is an invalid header value.
 * This file's test API is node:test / node:assert and its source is erasable
 * TypeScript, so it runs unchanged under both runners:
 *   bun test src/redact.node.test.ts
 *   node --test src/redact.node.test.ts        (run on Node 22.23.2, which strips types by default)
 * Under Node it asserts that the scrubbed copy of the host's real error text
 * carries no fragment of the secret (and that the host error echoes the value);
 * under Bun it asserts the first of those over the error the host throws.
 */
import assert from "node:assert/strict"
import { test } from "node:test"
import { registerSecret, scrub, scrubError } from "./redact.ts"
import { adoptRelayToken } from "./relay/token.ts"
import { relayFetch } from "./transport/relayFetch.ts"
import { assertNoSecret, errorArtifacts, makeLongSecret, makeSecret, MALFORMED_VARIANTS } from "./secretFixtures.test.ts"

const isNode = process.versions.bun === undefined

/** The error the host raises for this Authorization value, or null when the host accepts it (TAB, space and non-ASCII are legal header bytes). */
function hostHeaderError(value: string): Error | null {
  try {
    new Headers().set("authorization", `Bearer ${value}`)
  } catch (err) {
    return err as Error
  }
  return null
}

for (const variant of MALFORMED_VARIANTS.filter((v) => v.reason !== "too-long")) {
  test(`host Headers.set error for ${variant.name} is scrubbed (message, stack, JSON, inspect), or the host accepts it and the plugin still refuses it`, () => {
    const secret = variant.make(90)
    registerSecret(secret)
    const raw = hostHeaderError(secret)
    if (raw === null) {
      // The host would let this value through; the plugin is stricter and refuses it.
      assert.throws(() => adoptRelayToken(secret, "node test"), { name: "InvalidRelayTokenError" })
      return
    }
    if (isNode) assert.ok(raw.message.includes(secret.slice(0, 8)), "under Node the host error echoes the value (the reproduction is real)")
    const copy = scrubError(raw)
    for (const [label, text] of errorArtifacts(copy)) assertNoSecret(`scrubbed ${label}`, secret, text)
    assertNoSecret("scrub(message)", secret, scrub(raw.message))
  })
}

test("a 64 KiB host Headers.set error is scrubbed", () => {
  const secret = makeLongSecret()
  registerSecret(secret, { maxSegmentedChars: 512 })
  const raw = hostHeaderError(secret)
  assert.ok(raw !== null, "the host rejects a value with an interior newline")
  const copy = scrubError(raw)
  for (const [label, text] of errorArtifacts(copy)) assertNoSecret(`scrubbed ${label}`, secret, text)
})

test("relayFetch rejects a real fetch() header failure with a scrubbed error", async () => {
  const secret = makeSecret(92, "\n")
  registerSecret(secret)
  let thrown: unknown
  try {
    await relayFetch("http://127.0.0.1:9/", { headers: { Authorization: `Bearer ${secret}` } })
  } catch (err) {
    thrown = err
  }
  assert.ok(thrown instanceof Error, "relayFetch must reject")
  for (const [label, text] of errorArtifacts(thrown)) assertNoSecret(`relayFetch ${label}`, secret, text)
})

test("adoptRelayToken refuses the malformed variants of the shared fixtures, including shapes the host accepts", () => {
  for (const variant of MALFORMED_VARIANTS) {
    const secret = variant.make(93)
    assert.throws(() => adoptRelayToken(secret, "node test"), (err: Error) => {
      for (const [label, text] of errorArtifacts(err)) assertNoSecret(`refusal ${label}`, secret, text)
      return err.name === "InvalidRelayTokenError"
    })
  }
})
