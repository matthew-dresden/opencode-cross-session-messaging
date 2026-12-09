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

  test("classifies every malformed shape, in precedence order", () => {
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
    test(`refuses ${variant.name} whole with a typed error naming the source and reason, never the secret`, () => {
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

describe("every token load path refuses a malformed token and names its source", () => {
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
