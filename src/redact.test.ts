import { describe, expect, test } from "bun:test"
import {
  MASK_MIN_LENGTH,
  MASK_VISIBLE_CHARS,
  MAX_REGISTRY_CHARS,
  MAX_REGISTRY_ENTRIES,
  MAX_RELAY_TOKEN_CHARS,
  MAX_SEGMENTS_PER_SECRET,
  MIN_SECRET_CHARS,
} from "./constants.ts"
import {
  errText,
  maskSecret,
  MASK_PLACEHOLDER,
  redactValue,
  REDACTED,
  registerSecret,
  scrub,
  scrubError,
  ScrubbedError,
  scrubOutcome,
  SecretRegistry,
  SecretRegistryFullError,
} from "./redact.ts"
import {
  assertNoSecret,
  errorArtifacts,
  makeLongSecret,
  makeSecret,
  nodeHeadersError,
} from "./secretFixtures.test.ts"

/** A secret of `chars` code points (asserted in the helper): a distinctive head, a varied body and a distinctive tail. */
function secretOfLength(chars: number): string {
  const head = "qZxlead"
  const tail = "tail"
  const body = Array.from({ length: Math.max(0, chars - head.length - tail.length) }, (_, i) =>
    String.fromCharCode(97 + (i % 26)),
  ).join("")
  const secret = Array.from(`${head}${body}${tail}`).slice(0, chars).join("")
  expect(Array.from(secret)).toHaveLength(chars)
  return secret
}

describe("the documented constants", () => {
  test("are positive integers with a revealed tail that is a small part of the smallest masked secret", () => {
    for (const value of [
      MIN_SECRET_CHARS,
      MAX_SEGMENTS_PER_SECRET,
      MAX_REGISTRY_ENTRIES,
      MAX_REGISTRY_CHARS,
      MASK_MIN_LENGTH,
      MASK_VISIBLE_CHARS,
    ]) {
      expect(Number.isInteger(value) && value > 0).toBe(true)
    }
    expect(MASK_MIN_LENGTH).toBeGreaterThan(MASK_VISIBLE_CHARS * 2)
    expect(MAX_REGISTRY_ENTRIES).toBeGreaterThan(MAX_SEGMENTS_PER_SECRET * 2 + 2)
  })
})

describe("maskSecret", () => {
  test("a secret one character below MASK_MIN_LENGTH masks to the placeholder", () => {
    expect(maskSecret(secretOfLength(MASK_MIN_LENGTH - 1))).toBe(MASK_PLACEHOLDER)
  })

  test("a secret of MASK_MIN_LENGTH characters masks to the placeholder, an ellipsis and its last MASK_VISIBLE_CHARS characters, without its first two characters", () => {
    const secret = secretOfLength(MASK_MIN_LENGTH)
    const masked = maskSecret(secret)
    expect(masked).toBe(`${MASK_PLACEHOLDER}...${secret.slice(-MASK_VISIBLE_CHARS)}`)
    expect(masked.includes(secret.slice(0, 2))).toBe(false)
  })

  test("longer secrets mask to the placeholder, an ellipsis and their last MASK_VISIBLE_CHARS characters, at a constant output length", () => {
    for (const chars of [MASK_MIN_LENGTH + 1, MASK_MIN_LENGTH * 4, 10_000]) {
      const secret = secretOfLength(chars)
      const masked = maskSecret(secret)
      expect(masked).toBe(`${MASK_PLACEHOLDER}...${secret.slice(-MASK_VISIBLE_CHARS)}`)
      expect(masked.length).toBe(MASK_PLACEHOLDER.length + 3 + MASK_VISIBLE_CHARS)
    }
  })

  test("secrets of 1, 4, 7, 8, 12 and MASK_MIN_LENGTH - 1 characters mask to the placeholder", () => {
    for (const chars of [1, 4, 7, 8, 12, MASK_MIN_LENGTH - 1]) {
      expect(maskSecret(secretOfLength(chars))).toBe(MASK_PLACEHOLDER)
    }
  })

  test("the empty string and non-string input yield the placeholder", () => {
    for (const junk of ["", undefined, null, 42, true, {}, [], ["a".repeat(MASK_MIN_LENGTH)], Symbol("s"), 10n]) {
      expect(maskSecret(junk)).toBe(MASK_PLACEHOLDER)
    }
  })

  test("counts and slices by Unicode code points, leaving no lone surrogate in the masked output", () => {
    for (const glyph of ["\u{1F511}", "\u{4E2D}"]) {
      expect(maskSecret(glyph.repeat(MASK_MIN_LENGTH - 1))).toBe(MASK_PLACEHOLDER)
      const masked = maskSecret(glyph.repeat(MASK_MIN_LENGTH))
      expect(masked).toBe(`${MASK_PLACEHOLDER}...${glyph.repeat(MASK_VISIBLE_CHARS)}`)
      expect(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(masked)).toBe(false)
    }
    const emoji = "\u{1F511}".repeat(Math.ceil(MASK_MIN_LENGTH / 2) + 1)
    expect(emoji.length).toBeGreaterThanOrEqual(MASK_MIN_LENGTH)
    expect(Array.from(emoji).length).toBeLessThan(MASK_MIN_LENGTH)
    expect(maskSecret(emoji)).toBe(MASK_PLACEHOLDER)
  })
})

describe("SecretRegistry bounds", () => {
  test("registers the value, its JSON-escaped form and the separated segments of at least MIN_SECRET_CHARS, and scrubs an echo of the value, its escaped form and a segment", () => {
    const registry = new SecretRegistry({ maxEntries: 64, maxChars: 4096 })
    const secret = makeSecret(1, "\n")
    registry.register(secret)
    expect(registry.size).toBeGreaterThanOrEqual(1 + 3)
    const echoed = `a ${secret} b ${JSON.stringify(secret).slice(1, -1)} c ${secret.split("\n")[2]}`
    const out = registry.scrub(echoed)
    assertNoSecret("registry scrub", secret, out)
    expect(out).toContain(REDACTED)
  })

  test("a value shorter than MIN_SECRET_CHARS is not registered, and text containing it is left unchanged", () => {
    const registry = new SecretRegistry({ maxEntries: 64, maxChars: 4096 })
    const short = "x".repeat(MIN_SECRET_CHARS - 1)
    registry.register(short)
    expect(registry.size).toBe(0)
    expect(registry.scrub(`text with ${short} inside`)).toBe(`text with ${short} inside`)
  })

  test("re-registering the same secret leaves the registry size unchanged (deduplicated)", () => {
    const registry = new SecretRegistry({ maxEntries: 64, maxChars: 4096 })
    registry.register(makeSecret(2))
    const size = registry.size
    registry.register(makeSecret(2))
    expect(registry.size).toBe(size)
  })

  test("a 200-segment secret registers between 1 + MAX_SEGMENTS_PER_SECRET and 2 + 2 * MAX_SEGMENTS_PER_SECRET entries", () => {
    const registry = new SecretRegistry({ maxEntries: MAX_REGISTRY_ENTRIES, maxChars: MAX_REGISTRY_CHARS })
    const segments = Array.from({ length: 200 }, (_, i) => `segment${String(i).padStart(4, "0")}`)
    registry.register(segments.join("\n"))
    expect(registry.size).toBeLessThanOrEqual(2 + 2 * MAX_SEGMENTS_PER_SECRET)
    expect(registry.size).toBeGreaterThanOrEqual(1 + MAX_SEGMENTS_PER_SECRET)
  })

  test("the segment after the first MAX_SEGMENTS_PER_SECRET is not registered: the registry size is 2 + MAX_SEGMENTS_PER_SECRET and the last segment is not scrubbed", () => {
    const registry = new SecretRegistry({ maxEntries: MAX_REGISTRY_ENTRIES, maxChars: MAX_REGISTRY_CHARS })
    const segments = Array.from({ length: MAX_SEGMENTS_PER_SECRET + 1 }, (_, i) => `segment${String(i).padStart(4, "0")}`)
    registry.register(segments.join("\n"))
    expect(registry.size).toBe(2 + MAX_SEGMENTS_PER_SECRET)
    const last = segments[MAX_SEGMENTS_PER_SECRET]!
    const lastRegistered = segments[MAX_SEGMENTS_PER_SECRET - 1]!
    expect(registry.scrub(`echo ${lastRegistered} end`)).toBe(`echo ${REDACTED} end`)
    expect(registry.scrub(`echo ${last} end`)).toBe(`echo ${last} end`)
  })

  test("a value over maxSegmentedChars registers at most two entries (itself and its escaped form) and is scrubbed from an echo", () => {
    const registry = new SecretRegistry({ maxEntries: MAX_REGISTRY_ENTRIES, maxChars: MAX_REGISTRY_CHARS })
    const value = Array.from({ length: 5000 }, (_, i) => `seg${String(i).padStart(5, "0")}`).join("\n")
    registry.register(value, { maxSegmentedChars: 512 })
    expect(registry.size).toBeLessThanOrEqual(2)
    expect(registry.scrub(`echo ${value} end`)).toBe(`echo ${REDACTED} end`)
  })

  test("a full registry refuses with a typed error, leaves the refused secret unregistered, and keeps scrubbing the secrets it already holds", () => {
    const registry = new SecretRegistry({ maxEntries: 3, maxChars: 4096 })
    const first = makeSecret(3)
    registry.register(first)
    expect(registry.size).toBe(1)
    registry.register(makeSecret(4))
    registry.register(makeSecret(5))
    expect(registry.size).toBe(3)
    const refused = makeSecret(6)
    let thrown: unknown
    try {
      registry.register(refused)
    } catch (err) {
      thrown = err
    }
    expect(thrown).toBeInstanceOf(SecretRegistryFullError)
    const message = (thrown as Error).message
    assertNoSecret("registry-full message", refused, message)
    expect(message).toContain("3")
    expect(registry.size).toBe(3)
    expect(registry.scrub(`still ${first} covered`)).toBe(`still ${REDACTED} covered`)
    expect(registry.scrub(`not registered ${refused}`)).toContain(refused)
  })

  test("a registration over the character budget throws and leaves the registry size unchanged", () => {
    const registry = new SecretRegistry({ maxEntries: 64, maxChars: 40 })
    registry.register("a".repeat(30))
    expect(() => registry.register("b".repeat(30))).toThrow(SecretRegistryFullError)
    expect(registry.size).toBe(1)
  })
})

/** A distinct plain-ASCII secret of `length` characters (one registry entry: no separators, no escapes). */
function plainSecret(index: number, length: number): string {
  return `s${String(index).padStart(6, "0")}`.padEnd(length, "x")
}

describe("the DEFAULT registry bounds, pinned to src/constants.ts", () => {
  test("the bounds are the documented literals", () => {
    expect(MAX_REGISTRY_ENTRIES).toBe(4096)
    expect(MAX_REGISTRY_CHARS).toBe(1_048_576)
    expect(MAX_SEGMENTS_PER_SECRET).toBe(16)
    expect(MIN_SECRET_CHARS).toBe(8)
    expect(MAX_RELAY_TOKEN_CHARS).toBe(512)
    expect(MASK_MIN_LENGTH).toBe(16)
    expect(MASK_VISIBLE_CHARS).toBe(4)
  })

  test("accepts MAX_REGISTRY_ENTRIES entries, refuses the next with the typed error, and does not refuse re-registering a member", () => {
    const registry = new SecretRegistry()
    for (let i = 0; i < MAX_REGISTRY_ENTRIES; i += 1) registry.register(plainSecret(i, MIN_SECRET_CHARS))
    expect(registry.size).toBe(MAX_REGISTRY_ENTRIES)
    const refused = plainSecret(MAX_REGISTRY_ENTRIES, MIN_SECRET_CHARS)
    expect(() => registry.register(refused)).toThrow(SecretRegistryFullError)
    expect(registry.size).toBe(MAX_REGISTRY_ENTRIES)
    // No entry is evicted: the first and the last accepted entries are still scrubbed, and the refused one is not registered.
    expect(registry.scrub(`a ${plainSecret(0, MIN_SECRET_CHARS)} b ${plainSecret(MAX_REGISTRY_ENTRIES - 1, MIN_SECRET_CHARS)}`)).toBe(`a ${REDACTED} b ${REDACTED}`)
    expect(registry.scrub(refused)).toContain(refused)
    // Re-registering a member needs no room, so it is not refused.
    expect(() => {
      registry.register(plainSecret(5, MIN_SECRET_CHARS))
    }).not.toThrow()
  })

  test("accepts secrets up to a total of MAX_REGISTRY_CHARS characters (an exact fit) and refuses a registration that overruns the budget", () => {
    const registry = new SecretRegistry()
    const block = 1024
    const blocks = Math.floor((MAX_REGISTRY_CHARS - MIN_SECRET_CHARS) / block)
    let used = 0
    for (let i = 0; i < blocks; i += 1) {
      registry.register(plainSecret(i, block))
      used += block
    }
    const remainder = MAX_REGISTRY_CHARS - MIN_SECRET_CHARS - used
    registry.register(plainSecret(blocks, Math.max(remainder, MIN_SECRET_CHARS)))
    used += Math.max(remainder, MIN_SECRET_CHARS)
    expect(used).toBe(MAX_REGISTRY_CHARS - MIN_SECRET_CHARS)
    // MIN_SECRET_CHARS of budget left: a secret one character longer is refused.
    const sizeBefore = registry.size
    expect(() => registry.register(plainSecret(blocks + 3, MIN_SECRET_CHARS + 1))).toThrow(SecretRegistryFullError)
    expect(registry.size).toBe(sizeBefore)
    // MIN_SECRET_CHARS left: a secret of that length fits ...
    registry.register(plainSecret(blocks + 1, MIN_SECRET_CHARS))
    const size = registry.size
    // ... and the budget is now spent: the next secret is refused.
    expect(() => registry.register(plainSecret(blocks + 2, MIN_SECRET_CHARS))).toThrow(SecretRegistryFullError)
    expect(registry.size).toBe(size)
  })

  test("a plain-ASCII value of MAX_REGISTRY_CHARS characters registers as one entry; one character more is refused and the registry stays empty", () => {
    const fits = new SecretRegistry()
    fits.register("a".repeat(MAX_REGISTRY_CHARS))
    expect(fits.size).toBe(1)
    const over = new SecretRegistry()
    expect(() => over.register("a".repeat(MAX_REGISTRY_CHARS + 1))).toThrow(SecretRegistryFullError)
    expect(over.size).toBe(0)
  })

  test("the typed refusal names the entry limit in its message and carries no secret text", () => {
    const registry = new SecretRegistry({ maxEntries: 1, maxChars: MAX_REGISTRY_CHARS })
    registry.register(makeSecret(20))
    const refused = makeSecret(21)
    let message = ""
    try {
      registry.register(refused)
    } catch (err) {
      message = (err as Error).message
    }
    expect(message).toContain("1 entries")
    assertNoSecret("registry-full message", refused, message)
  })
})

describe("scrub", () => {
  test("replaces the longest registered secret first when one contains another", () => {
    const registry = new SecretRegistry({ maxEntries: 64, maxChars: 4096 })
    const inner = "innersecret1234"
    const outer = `${inner}-and-more-text`
    registry.register(inner)
    registry.register(outer)
    expect(registry.scrub(`x ${outer} y`)).toBe(`x ${REDACTED} y`)
  })

  test("scrubs an UNREGISTERED credential in Bearer form, in Bearer, bearer and BEARER case", () => {
    const unregistered = makeSecret(8)
    for (const scheme of ["Bearer", "bearer", "BEARER"]) {
      assertNoSecret(scheme, unregistered, scrub(`oops ${scheme} ${unregistered} tail`))
    }
  })

  test("coerces non-strings safely and survives a value whose toString throws", () => {
    expect(scrub(undefined)).toBe("undefined")
    const hostile = { toString: () => { throw new Error("no") } }
    expect(() => {
      scrub(hostile)
    }).not.toThrow()
  })
})

describe("redactValue", () => {
  test("scrubs strings, object keys and array members in a nested object and array", () => {
    const secret = makeSecret(9, "\n")
    registerSecret(secret)
    const out = JSON.stringify(
      redactValue({ [`k-${secret}`]: "v", nested: { deeper: { list: [secret, { k: secret }] } }, plain: `x ${secret}` }),
    )
    assertNoSecret("redactValue plain", secret, out)
  })

  test("turns an Error with a cause chain of three errors into a plain object whose bottom error keeps its TypeError name, with the registered secret absent from the serialised result", () => {
    const secret = makeSecret(10, "\n")
    registerSecret(secret)
    const err = new Error(`top ${secret}`, {
      cause: new Error(`middle ${secret}`, { cause: new TypeError(`bottom ${secret}`) }),
    })
    Object.assign(err, { code: `E_${secret}`, header: `Bearer ${secret}` })
    const redacted = redactValue(err) as { cause: { cause: { name: string } } }
    expect(redacted.cause.cause.name).toBe("TypeError")
    const text = JSON.stringify(redacted)
    assertNoSecret("redacted error", secret, text)
    expect(text).toContain(REDACTED)
  })

  test("covers AggregateError members, Map, Set, and replaces binary data with a placeholder", () => {
    const secret = makeSecret(11, "\r\n")
    registerSecret(secret)
    const value = {
      aggregate: new AggregateError([new Error(secret), `s ${secret}`], `agg ${secret}`),
      map: new Map([[secret, secret]]),
      set: new Set([secret]),
      binary: Buffer.from(secret),
    }
    const text = JSON.stringify(redactValue(value))
    assertNoSecret("redacted structures", secret, text)
    expect(text).toContain("[binary]")
  })

  test("marks a cycle as [circular] and a 200-deep chain as [max-depth]", () => {
    const cyclic: Record<string, unknown> = { name: "loop" }
    cyclic.self = cyclic
    expect(JSON.stringify(redactValue(cyclic))).toContain("[circular]")
    let deep: Record<string, unknown> = { end: true }
    for (let i = 0; i < 200; i += 1) deep = { child: deep }
    expect(JSON.stringify(redactValue(deep))).toContain("[max-depth]")
  })

  test("a throwing getter is reported as unreadable and its secret-bearing message is absent from the output", () => {
    const secret = makeSecret(12, "\n")
    registerSecret(secret)
    const hostile = {}
    Object.defineProperty(hostile, "boom", {
      enumerable: true,
      get() {
        throw new Error(`getter ${secret}`)
      },
    })
    const text = JSON.stringify(redactValue(hostile))
    expect(text).toContain("[unreadable]")
    assertNoSecret("hostile getter", secret, text)
  })

  test("throws (so a caller can fail CLOSED) when the structure itself is not enumerable (a Proxy whose getPrototypeOf throws)", () => {
    const hostile = new Proxy({}, { getPrototypeOf() { throw new Error("no prototype") } })
    expect(() => redactValue({ nested: hostile })).toThrow()
  })
})

describe("errText", () => {
  test("returns the scrubbed message of an Error and the scrubbed text of other values", () => {
    const secret = makeSecret(13, "\n")
    registerSecret(secret)
    assertNoSecret("errText Error", secret, errText(nodeHeadersError(`Bearer ${secret}`)))
    assertNoSecret("errText string", secret, errText(`raw ${secret}`))
    assertNoSecret("errText object", secret, errText({ toString: () => `obj ${secret}` }))
    expect(errText(new Error("plain message"))).toBe("plain message")
  })
})

describe("ScrubbedError", () => {
  test("scrubs its message and a four-link cause chain at construction, and is an Error instance", () => {
    const secret = makeSecret(14, "\n")
    registerSecret(secret)
    const err = new ScrubbedError(`outer ${secret}`, {
      cause: new Error(`middle ${secret}`, { cause: new Error(`bottom ${secret}`, { cause: nodeHeadersError(secret) }) }),
    })
    expect(err).toBeInstanceOf(Error)
    for (const [label, text] of errorArtifacts(err)) assertNoSecret(`ScrubbedError ${label}`, secret, text)
  })
})

describe("scrubError", () => {
  test("copies a foreign error: message, stack and cause chain carry no fragment of the secret, and the TypeError name is kept", () => {
    const secret = makeSecret(15, "\n")
    registerSecret(secret)
    const foreign = nodeHeadersError(`Bearer ${secret}`)
    Object.assign(foreign, { header: secret })
    foreign.cause = new Error(`cause ${secret}`, { cause: new Error(`deeper ${secret}`) })
    const copy = scrubError(foreign)
    expect(copy).toBeInstanceOf(Error)
    expect(copy.name).toBe("TypeError")
    for (const [label, text] of errorArtifacts(copy)) assertNoSecret(`scrubError ${label}`, secret, text)
  })

  test("keeps an AbortError name so abort handling still recognises it", () => {
    const abort = new Error("Aborted")
    abort.name = "AbortError"
    expect(scrubError(abort).name).toBe("AbortError")
  })

  test("wraps a thrown non-Error and terminates on a cyclic cause", () => {
    const secret = makeSecret(16)
    registerSecret(secret)
    assertNoSecret("thrown string", secret, scrubError(`not an Error: Bearer ${secret}`).message)
    const a = new Error("a")
    const b = new Error("b", { cause: a })
    a.cause = b
    expect(() => {
      scrubError(a)
    }).not.toThrow()
  })
})

describe("scrubOutcome", () => {
  test("scrubs title and output and keeps the extra field", () => {
    const secret = makeSecret(17, "\n")
    registerSecret(secret)
    const out = scrubOutcome({ title: `t ${secret}`, output: `o ${secret}`, extra: 1 })
    assertNoSecret("scrubOutcome", secret, JSON.stringify(out))
    expect(out.extra).toBe(1)
  })
})

describe("a very long secret", () => {
  test("a 64 KiB secret registered with maxSegmentedChars is scrubbed from an echo of the host error", () => {
    const secret = makeLongSecret()
    expect(secret.length).toBeGreaterThanOrEqual(64 * 1024)
    registerSecret(secret, { maxSegmentedChars: 512 })
    const out = scrub(String(nodeHeadersError(secret).message))
    assertNoSecret("long secret", secret, out)
  })
})
