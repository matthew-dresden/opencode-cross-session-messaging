import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MAX_RELAY_TOKEN_CHARS, MIN_SECRET_CHARS } from "../constants.ts"
import { getRelayToken } from "../config.ts"
import {
  assertNoSecret,
  errorArtifacts,
  MALFORMED_VARIANTS,
  makeSecret,
} from "../secretFixtures.test.ts"
import { getStateDir } from "../xdg.ts"
import {
  adoptRelayToken,
  InvalidRelayTokenError,
  relayTokenPath,
  relayTokenShapeReason,
  resolveRelayToken,
  tokenRefusalDetail,
  tokenSourceDescription,
} from "./token.ts"

let stateDir: string
let originalXDG: string | undefined
const TOKEN_ENV_KEYS = ["RELAY_TOKEN", "CROSS_SESSION_RELAY_TOKEN"] as const

beforeEach(() => {
  originalXDG = process.env.XDG_STATE_HOME
  stateDir = mkdtempSync(join(tmpdir(), "xsm-token-shape-test-"))
  process.env.XDG_STATE_HOME = stateDir
  for (const key of TOKEN_ENV_KEYS) delete process.env[key]
})

afterEach(() => {
  if (originalXDG === undefined) delete process.env.XDG_STATE_HOME
  else process.env.XDG_STATE_HOME = originalXDG
  for (const key of TOKEN_ENV_KEYS) delete process.env[key]
  rmSync(stateDir, { recursive: true, force: true })
})

function refusalOf(fn: () => unknown): InvalidRelayTokenError {
  try {
    fn()
  } catch (err) {
    expect(err).toBeInstanceOf(InvalidRelayTokenError)
    return err as InvalidRelayTokenError
  }
  throw new Error("expected a typed InvalidRelayTokenError refusal, but nothing was thrown")
}

describe("relayTokenShapeReason", () => {
  test("accepts visible ASCII between MIN_SECRET_CHARS and MAX_RELAY_TOKEN_CHARS", () => {
    expect(relayTokenShapeReason("a".repeat(MIN_SECRET_CHARS))).toBeNull()
    expect(relayTokenShapeReason("a".repeat(MAX_RELAY_TOKEN_CHARS))).toBeNull()
    expect(relayTokenShapeReason("Zq-._~+/=0123456789")).toBeNull()
  })

  test("classifies the five single malformed shapes (too-long, control-character, whitespace, non-ascii, too-short) and reports too-long before control-character", () => {
    expect(relayTokenShapeReason("a".repeat(MAX_RELAY_TOKEN_CHARS + 1))).toBe("too-long")
    expect(relayTokenShapeReason(`${"a\n".repeat(MAX_RELAY_TOKEN_CHARS)}`)).toBe("too-long")
    expect(relayTokenShapeReason("abcd\nefghijkl")).toBe("control-character")
    expect(relayTokenShapeReason("abcd efghijkl")).toBe("whitespace")
    expect(relayTokenShapeReason("abcdefghijkl\u00e9")).toBe("non-ascii")
    expect(relayTokenShapeReason("a".repeat(MIN_SECRET_CHARS - 1))).toBe("too-short")
  })
})

describe("adoptRelayToken", () => {
  for (const variant of MALFORMED_VARIANTS) {
    test(`refuses ${variant.name} with a typed error naming the source and reason, with no fragment of the secret in its artifacts`, () => {
      const secret = variant.make(1)
      const err = refusalOf(() => adoptRelayToken(secret, "unit-test source"))
      expect(err.source).toBe("unit-test source")
      expect<string>(err.reason).toBe(variant.reason)
      expect(err.message).toContain("unit-test source")
      expect(err.message).toContain(variant.reason)
      for (const [label, text] of errorArtifacts(err)) assertNoSecret(`refusal ${label}`, secret, text)
    })
  }

  test("returns a well-formed token unchanged (no normalisation)", () => {
    const token = makeSecret(2)
    expect(adoptRelayToken(token, "unit-test source")).toBe(token)
  })
})

describe("the token load paths exercised below (env, --token, token file, config file) refuse a malformed token and name its source", () => {
  for (const variant of MALFORMED_VARIANTS) {
    if (variant.envSafe) {
      for (const env of ["CROSS_SESSION_RELAY_TOKEN", "RELAY_TOKEN"] as const) {
        test(`getRelayToken (${env}) refuses ${variant.name}`, () => {
          const secret = variant.make(3)
          process.env[env] = secret
          const err = refusalOf(() => getRelayToken())
          expect(err.source).toBe(`${env} env`)
          expect<string>(err.reason).toBe(variant.reason)
          for (const [label, text] of errorArtifacts(err)) assertNoSecret(`${env} ${label}`, secret, text)
        })
      }
      test(`resolveRelayToken (RELAY_TOKEN env) refuses ${variant.name}`, () => {
        const secret = variant.make(4)
        process.env.RELAY_TOKEN = secret
        const err = refusalOf(() => resolveRelayToken({}))
        expect(err.source).toBe("RELAY_TOKEN env")
        for (const [label, text] of errorArtifacts(err)) assertNoSecret(`server env ${label}`, secret, text)
      })
    }

    test(`resolveRelayToken (--token option) refuses ${variant.name}`, () => {
      const secret = variant.make(5)
      const err = refusalOf(() => resolveRelayToken({ token: secret }))
      expect(err.source).toBe("--token option")
      for (const [label, text] of errorArtifacts(err)) assertNoSecret(`--token ${label}`, secret, text)
    })

    test(`resolveRelayToken (token file) refuses ${variant.name} and names the file`, () => {
      const secret = variant.make(6)
      const dir = getStateDir()
      rmSync(dir, { recursive: true, force: true })
      mkdirSync(dir, { recursive: true })
      writeFileSync(relayTokenPath(), secret)
      const err = refusalOf(() => resolveRelayToken({}))
      expect(err.source).toBe(`token file ${relayTokenPath()}`)
      for (const [label, text] of errorArtifacts(err)) assertNoSecret(`token file ${label}`, secret, text)
    })

    test(`getRelayToken (config file) refuses ${variant.name} and names the file and field`, () => {
      const secret = variant.make(7)
      const dir = getStateDir()
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, "cross-session-relay.json"), JSON.stringify({ token: secret }))
      const err = refusalOf(() => getRelayToken())
      expect(err.source).toContain(join(dir, "cross-session-relay.json"))
      expect(err.source).toContain("token")
      for (const [label, text] of errorArtifacts(err)) assertNoSecret(`config file ${label}`, secret, text)
    })
  }

  test("a surrounding newline in the token FILE is still trimmed (existing, documented behaviour)", () => {
    const token = makeSecret(8)
    mkdirSync(getStateDir(), { recursive: true })
    writeFileSync(relayTokenPath(), `${token}\n`)
    expect(resolveRelayToken({})).toBe(token)
  })
})

/**
 * What is enforced per source, pinned (README "Security Model" documents the
 * same table): surrounding whitespace is trimmed from the env vars, `--token`
 * and the token file, and a source that is empty after trimming counts as
 * unset; the `connect_relay` argument, the config-file token and the
 * `writeRelayUrl` argument are validated as given.
 */
describe("per-source trimming", () => {
  const padded = (token: string): string => `  ${token}\n\t `

  function writeConfigToken(raw: unknown): void {
    mkdirSync(getStateDir(), { recursive: true })
    writeFileSync(join(getStateDir(), "cross-session-relay.json"), JSON.stringify({ token: raw }))
  }

  describe("trimmed sources", () => {
    for (const env of ["CROSS_SESSION_RELAY_TOKEN", "RELAY_TOKEN"] as const) {
      test(`getRelayToken trims ${env} and treats an empty value, or one made of whitespace, as unset`, () => {
        const token = makeSecret(120)
        process.env[env] = padded(token)
        expect(getRelayToken()).toBe(token)
        for (const blank of ["", "   ", "\n", " \t\r\n "]) {
          process.env[env] = blank
          expect(getRelayToken()).toBeNull()
        }
      })
    }

    test("an empty CROSS_SESSION_RELAY_TOKEN falls through to RELAY_TOKEN", () => {
      const token = makeSecret(121)
      process.env.CROSS_SESSION_RELAY_TOKEN = "  "
      process.env.RELAY_TOKEN = token
      expect(getRelayToken()).toBe(token)
    })

    test("resolveRelayToken trims RELAY_TOKEN and falls through when it is blank", () => {
      const token = makeSecret(122)
      process.env.RELAY_TOKEN = padded(token)
      expect(resolveRelayToken({})).toBe(token)
      process.env.RELAY_TOKEN = "  \n"
      const generated = resolveRelayToken({})
      expect(generated).not.toBe("")
      expect(generated).not.toContain(" ")
    })

    test("resolveRelayToken trims --token, and a blank --token falls through to RELAY_TOKEN", () => {
      const token = makeSecret(123)
      expect(resolveRelayToken({ token: padded(token) })).toBe(token)
      const fromEnv = makeSecret(124)
      process.env.RELAY_TOKEN = fromEnv
      expect(resolveRelayToken({ token: " \n " })).toBe(fromEnv)
    })

    test("resolveRelayToken trims the token file and a blank file falls through to a generated token", () => {
      const token = makeSecret(125)
      mkdirSync(getStateDir(), { recursive: true })
      writeFileSync(relayTokenPath(), padded(token))
      expect(resolveRelayToken({})).toBe(token)
      writeFileSync(relayTokenPath(), " \n")
      expect(resolveRelayToken({})).not.toBe(token)
    })
  })

  describe("untrimmed sources", () => {
    test("the config-file token is validated as stored: a trailing newline or leading space is refused rather than trimmed", () => {
      const token = makeSecret(126)
      writeConfigToken(`${token}\n`)
      expect(refusalOf(() => getRelayToken()).reason).toBe("control-character")
      writeConfigToken(` ${token}`)
      expect(refusalOf(() => getRelayToken()).reason).toBe("whitespace")
    })

    test("an empty config-file token is unset; one made of spaces is refused", () => {
      writeConfigToken("")
      expect(getRelayToken()).toBeNull()
      writeConfigToken("   ")
      expect(refusalOf(() => getRelayToken()).reason).toBe("whitespace")
    })

    test("adoptRelayToken (the persistence and argument path) does not trim: a leading space, a trailing newline and an empty string are refused", () => {
      const token = makeSecret(127)
      expect(refusalOf(() => adoptRelayToken(` ${token}`, "arg")).reason).toBe("whitespace")
      expect(refusalOf(() => adoptRelayToken(`${token}\n`, "arg")).reason).toBe("control-character")
      expect(refusalOf(() => adoptRelayToken("", "arg")).reason).toBe("too-short")
    })
  })
})

describe("tokenSourceDescription names the source resolveRelayToken would use, trimming the same way", () => {
  test("a --token made of whitespace is not the source; a padded one is", () => {
    expect(tokenSourceDescription({ token: "  tok-padded  ", env: {} })).toBe("--token option")
    expect(tokenSourceDescription({ token: " \n ", env: { RELAY_TOKEN: "  env-tok \n" } })).toBe("RELAY_TOKEN env")
  })

  test("a RELAY_TOKEN made of whitespace falls through to the token file", () => {
    expect(tokenSourceDescription({ env: { RELAY_TOKEN: " \t\n" } })).toBe(`token file ${relayTokenPath()}`)
    expect(tokenSourceDescription({ env: {} })).toBe(`token file ${relayTokenPath()}`)
  })
})

describe("a refused token is not replaced by a lower-precedence source", () => {
  test("a malformed CROSS_SESSION_RELAY_TOKEN is refused even though RELAY_TOKEN is valid", () => {
    process.env.CROSS_SESSION_RELAY_TOKEN = makeSecret(130, "\n")
    process.env.RELAY_TOKEN = makeSecret(131)
    const err = refusalOf(() => getRelayToken())
    expect(err.source).toBe("CROSS_SESSION_RELAY_TOKEN env")
  })

  test("a malformed --token is refused even though RELAY_TOKEN is valid", () => {
    process.env.RELAY_TOKEN = makeSecret(132)
    const err = refusalOf(() => resolveRelayToken({ token: makeSecret(133, "\r") }))
    expect(err.source).toBe("--token option")
  })

  test("a malformed RELAY_TOKEN is refused even though the token file holds a valid token", () => {
    mkdirSync(getStateDir(), { recursive: true })
    writeFileSync(relayTokenPath(), makeSecret(134))
    process.env.RELAY_TOKEN = makeSecret(135, "\t")
    const err = refusalOf(() => resolveRelayToken({}))
    expect(err.source).toBe("RELAY_TOKEN env")
  })
})

describe("tokenRefusalDetail words the poller's log line by the actual refusal reason", () => {
  test("registry-full says the registry is full, not that the token is malformed", () => {
    const detail = tokenRefusalDetail(new InvalidRelayTokenError("RELAY_TOKEN env", "registry-full"))
    expect(detail).toContain("registry is full")
    expect(detail).toContain("restart the host")
    expect(detail).not.toContain("malformed")
  })

  test("the shape reasons too-long, control-character, whitespace, non-ascii and too-short say malformed and name the reason class", () => {
    for (const reason of ["too-long", "control-character", "whitespace", "non-ascii", "too-short"] as const) {
      const detail = tokenRefusalDetail(new InvalidRelayTokenError("RELAY_TOKEN env", reason))
      expect(detail).toContain("malformed")
      expect(detail).toContain(reason)
    }
  })

  test("an Error that is not a token refusal is not described as malformed and its message is not echoed", () => {
    const detail = tokenRefusalDetail(new Error("disk on fire"))
    expect(detail).not.toContain("malformed")
    expect(detail).not.toContain("disk on fire")
  })
})
