/**
 * Property test: the log, error, fetch and tool-return sites discovered in the
 * plugin's own code are routed through the redaction choke point. The sites
 * are discovered from the code itself rather than from a hand-written list.
 *
 * The test scans the shipped source files (the non-test .ts/.tsx files under
 * src/, plus tui.tsx; test/ is not scanned). Rules 1, 2b and 5 parse the file
 * with the TypeScript compiler API; rules 2, 3, 4 and 6 match regular
 * expressions over a comment- and string-blind text "skeleton" of it. It
 * checks programmatically:
 *
 *   1. log sinks   - console.*, process.stdout/stderr.write and
 *                    appendFile/appendFileSync calls: the arguments that
 *                    carry the written value must be scrub() calls
 *                    themselves (a scrub elsewhere in the arguments does not
 *                    count). A createWriteStream call is flagged.
 *   2. error-to-string formatting - a `.message` / `.stack` / `.cause`
 *                    read, `String(x)` of a variable named err, error, e,
 *                    cause, reason or ex, `${x}` of err, error, e, cause or
 *                    ex, and `JSON.stringify(` followed by err, error, e or
 *                    cause: it must sit inside a call to a choke function.
 *   2b. caught values - a catch binding (under its own name) formatted with
 *                    String(x), a template or `+` must sit inside a call to
 *                    a choke function.
 *   3. error construction and throw sites - `new XError(` and `extends
 *                    ...Error` for names ending in Error, and `throw`:
 *                    ScrubbedError and the classes found in the shipped
 *                    sources that extend it may be constructed or extended,
 *                    and a throw is a member of that family, scrubError(...),
 *                    or the rethrow of a caught binding.
 *   4. network boundary - a bare `fetch(` call under src/ is flagged outside
 *                    the guarded wrapper; tui.tsx may call it when its
 *                    arguments mention neither auth, token nor bearer.
 *   5. tool return sites - an `execute` in a shipped file: its return
 *                    statements (nested functions excluded) return scrubbing
 *                    calls, branch by branch. A same-file helper counts when
 *                    its own returns are such calls.
 *   6. ad-hoc masking - a `.slice` / `.substring` / `.substr` call on a name
 *                    containing token, secret, apikey or credential outside
 *                    src/redact.ts is flagged.
 *
 * The detectors are pure functions over a file map, and the suite seeds a
 * violation per rule to show that the detector flags it (a property
 * test without a failing case proves little). The test does not cover emit
 * paths other than these (for example the relay server's HTTP data
 * responses).
 */
import { describe, expect, test } from "bun:test"
import { readdirSync, readFileSync, statSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { fileURLToPath } from "node:url"
import ts from "typescript"

const SRC_DIR = dirname(fileURLToPath(import.meta.url))
const REPO_DIR = join(SRC_DIR, "..")

/** The one module that implements redaction; it is the choke point itself and is exempt from rules 2-3. */
const CHOKE_FILE = "src/redact.ts"
/** Callees whose arguments are scrubbed. Discovered shape: exported from the choke file (checked below). */
const CHOKE_CALLEES = ["scrub", "errText", "scrubError", "ScrubbedError", "scrubOutcome"]
/** The scrubbed error family root (rule 3 flags a class whose name ends in Error and does not descend from it). */
const ERROR_ROOT = "ScrubbedError"
/** The one network wrapper that applies scrubError to host errors. */
const FETCH_WRAPPER_FILE = "src/transport/relayFetch.ts"

// ---------------------------------------------------------------------------
// Source discovery and the comment/string-blind skeleton.
// ---------------------------------------------------------------------------

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = join(dir, name)
    if (statSync(full).isDirectory()) walk(full, out)
    else if (/\.(ts|tsx)$/.test(name) && !/\.test\.tsx?$/.test(name)) out.push(full)
  }
  return out
}

function shippedSources(): Map<string, string> {
  const files = [...walk(SRC_DIR), join(REPO_DIR, "tui.tsx")]
  return new Map(files.map((f) => [relative(REPO_DIR, f), readFileSync(f, "utf8")]))
}

/**
 * Blanks comments, string-literal contents and template text (keeping the
 * offsets and newlines), leaving code and `${...}` expressions. Throws when the
 * scan ends inside a string/template/comment, so a scan that loses its place
 * fails the suite instead of continuing.
 */
export function skeletonOf(source: string): string {
  let out = ""
  let i = 0
  const exprBraces: number[] = [] // brace depth inside an open template expression
  type Mode = "code" | "single" | "double" | "template"
  let mode: Mode = "code"
  const blank = (ch: string): string => (ch === "\n" ? "\n" : " ")
  while (i < source.length) {
    const ch = source[i]!
    const next = source[i + 1]
    if (mode === "code") {
      if (ch === "/" && next === "/") {
        while (i < source.length && source[i] !== "\n") out += (i++, " ")
        continue
      }
      if (ch === "/" && next === "*") {
        const end = source.indexOf("*/", i + 2)
        if (end === -1) throw new Error("unterminated block comment")
        for (; i < end + 2; i += 1) out += blank(source[i]!)
        continue
      }
      if (ch === "\\") {
        out += "  " // regex escape: skip the pair so \/ does not start a comment
        i += 2
        continue
      }
      if (ch === "'") mode = "single"
      else if (ch === '"') mode = "double"
      else if (ch === "`") mode = "template"
      else if (ch === "{" && exprBraces.length > 0) exprBraces[exprBraces.length - 1]! += 1
      else if (ch === "}" && exprBraces.length > 0) {
        exprBraces[exprBraces.length - 1]! -= 1
        if (exprBraces[exprBraces.length - 1] === 0) {
          exprBraces.pop()
          mode = "template"
          out += "}"
          i += 1
          continue
        }
      }
      out += mode === "code" ? ch : " "
      i += 1
      continue
    }
    if (ch === "\\") {
      out += blank(ch) + blank(next ?? " ")
      i += 2
      continue
    }
    // A single- or double-quoted string does not span lines: a bare newline ends it
    // (an apostrophe in JSX text must not swallow the rest of the file).
    if ((mode === "single" || mode === "double") && ch === "\n") mode = "code"
    else if (mode === "single" && ch === "'") mode = "code"
    else if (mode === "double" && ch === '"') mode = "code"
    else if (mode === "template") {
      if (ch === "`") mode = "code"
      else if (ch === "$" && next === "{") {
        exprBraces.push(1)
        mode = "code"
        out += "${"
        i += 2
        continue
      }
    }
    out += blank(ch)
    i += 1
  }
  if (mode !== "code" || exprBraces.length > 0) throw new Error(`scanner ended in ${mode} mode`)
  return out
}

/** Index of the paren/brace/bracket that closes the one at `open`. */
function closerOf(skeleton: string, open: number): number {
  const pairs: Record<string, string> = { "(": ")", "{": "}", "[": "]" }
  const stack: string[] = []
  for (let i = open; i < skeleton.length; i += 1) {
    const ch = skeleton[i]!
    if (pairs[ch]) stack.push(pairs[ch]!)
    else if (ch === ")" || ch === "}" || ch === "]") {
      if (stack.pop() !== ch) throw new Error(`unbalanced at ${i}`)
      if (stack.length === 0) return i
    }
  }
  throw new Error(`no closer for ${open}`)
}

/** Callee identifiers of the calls enclosing `index`, innermost first. */
function enclosingCallees(skeleton: string, index: number): string[] {
  const callees: string[] = []
  const stack: number[] = []
  for (let i = 0; i < index; i += 1) {
    const ch = skeleton[i]!
    if (ch === "(") stack.push(i)
    else if (ch === ")") stack.pop()
  }
  for (const open of stack.reverse()) {
    const before = skeleton.slice(0, open).match(/([A-Za-z_$][\w$]*)\s*$/)
    if (before) callees.push(before[1]!)
  }
  return callees
}

/** Catch bindings of the `catch (x) {` blocks enclosing `index`. */
function enclosingCatchBindings(skeleton: string, index: number): string[] {
  const bindings: string[] = []
  const stack: number[] = []
  for (let i = 0; i < index; i += 1) {
    const ch = skeleton[i]!
    if (ch === "{") stack.push(i)
    else if (ch === "}") stack.pop()
  }
  for (const open of stack) {
    const m = skeleton.slice(0, open).match(/catch\s*\(\s*([A-Za-z_$][\w$]*)\s*(?::\s*[\w$]+\s*)?\)\s*$/)
    if (m) bindings.push(m[1]!)
  }
  return bindings
}

function lineOf(source: string, index: number): number {
  return source.slice(0, index).split("\n").length
}

// ---------------------------------------------------------------------------
// AST helpers (the TypeScript compiler API is already a devDependency).
// ---------------------------------------------------------------------------

function parse(file: string, source: string): ts.SourceFile {
  return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS)
}

function visit(node: ts.Node, fn: (node: ts.Node) => void): void {
  fn(node)
  ts.forEachChild(node, (child) => visit(child, fn))
}

type IsScrubber = (name: string) => boolean

/**
 * True when the expression is a call to a scrubber, a conditional whose
 * branches are both such expressions, or an object literal whose properties
 * are plain literals or such calls (`{ content: scrub(x) }`). Other
 * expressions - an identifier, a spread, a property holding raw data - are
 * not scrubbed.
 */
function isScrubbedExpression(expr: ts.Expression, isScrubber: IsScrubber): boolean {
  if (ts.isParenthesizedExpression(expr) || ts.isAwaitExpression(expr) || ts.isAsExpression(expr) || ts.isNonNullExpression(expr)) {
    return isScrubbedExpression(expr.expression, isScrubber)
  }
  if (ts.isConditionalExpression(expr)) {
    return isScrubbedExpression(expr.whenTrue, isScrubber) && isScrubbedExpression(expr.whenFalse, isScrubber)
  }
  if (ts.isObjectLiteralExpression(expr)) {
    return expr.properties.every(
      (property) =>
        ts.isPropertyAssignment(property) &&
        (ts.isStringLiteral(property.initializer) ||
          ts.isNoSubstitutionTemplateLiteral(property.initializer) ||
          ts.isNumericLiteral(property.initializer) ||
          isScrubbedExpression(property.initializer, isScrubber)),
    )
  }
  return ts.isCallExpression(expr) && ts.isIdentifier(expr.expression) && isScrubber(expr.expression.text)
}

interface SinkCall {
  call: ts.CallExpression
  /** Indexes of the arguments that carry the written value; null = not provable (a stream sink). */
  dataArgs: number[] | null
}

/** The log-like sink calls in the file, with the arguments that carry what is written. */
function sinkCalls(sourceFile: ts.SourceFile): SinkCall[] {
  const found: SinkCall[] = []
  visit(sourceFile, (node) => {
    if (!ts.isCallExpression(node)) return
    const callee = node.expression.getText(sourceFile)
    if (/^console\.\w+$/.test(callee)) found.push({ call: node, dataArgs: node.arguments.map((_, i) => i) })
    else if (/^process\.(?:stdout|stderr)\.write$/.test(callee)) found.push({ call: node, dataArgs: [0] })
    else if (/(?:^|\.)appendFile(?:Sync)?$/.test(callee)) found.push({ call: node, dataArgs: [1] })
    else if (/(?:^|\.)createWriteStream$/.test(callee)) found.push({ call: node, dataArgs: null })
  })
  return found
}

/** The `execute` functions of tool definitions (method or function-valued property). */
function executeFunctions(sourceFile: ts.SourceFile): ts.FunctionLikeDeclaration[] {
  const found: ts.FunctionLikeDeclaration[] = []
  visit(sourceFile, (node) => {
    if (ts.isMethodDeclaration(node) && node.name.getText(sourceFile) === "execute") found.push(node)
    if (ts.isPropertyAssignment(node) && node.name.getText(sourceFile) === "execute") {
      if (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer)) found.push(node.initializer)
    }
  })
  return found
}

/** The expressions a function returns: the return statements' own expressions (null for a bare return), or an arrow's concise body. Nested functions are not entered. */
function returnedExpressions(fn: ts.FunctionLikeDeclaration): Array<{ expr: ts.Expression | null; node: ts.Node }> {
  const out: Array<{ expr: ts.Expression | null; node: ts.Node }> = []
  if (ts.isArrowFunction(fn) && !ts.isBlock(fn.body)) return [{ expr: fn.body, node: fn.body }]
  const walkBody = (node: ts.Node): void => {
    if (ts.isReturnStatement(node)) out.push({ expr: node.expression ?? null, node })
    if (ts.isFunctionLike(node) && node !== fn) return
    ts.forEachChild(node, walkBody)
  }
  if (fn.body) walkBody(fn.body)
  return out
}

// ---------------------------------------------------------------------------
// Detectors: pure functions over a { file -> source } map.
// ---------------------------------------------------------------------------

export interface Finding {
  rule: string
  where: string
  text: string
}

export interface Discovery {
  logSinks: number
  formattingSites: number
  errorConstructions: number
  throwSites: number
  fetchSites: number
  toolExecuteSites: number
  toolReturnSites: number
  loggerCallSites: number
}

function emptyDiscovery(): Discovery {
  return {
    logSinks: 0,
    formattingSites: 0,
    errorConstructions: 0,
    throwSites: 0,
    fetchSites: 0,
    toolExecuteSites: 0,
    toolReturnSites: 0,
    loggerCallSites: 0,
  }
}

const FORMATTING =
  /\.(?:message|stack|cause)\b|\bString\(\s*(?:err|error|e|cause|reason|ex)\s*\)|\$\{\s*(?:err|error|e|cause|ex)\s*\}|JSON\.stringify\(\s*(?:err|error|e|cause)\b/g
const LOGGER_CALL = /\blog\.(?:debug|info|warn|error)\(/g
const TOKEN_SLICE = /\b\w*(?:token|secret|apikey|credential)\w*\s*\.\s*(?:slice|substring|substr)\s*\(/gi

/** Classes that (transitively) extend the scrubbed error root, discovered from `class X extends Y`. */
function scrubbedErrorFamily(skeletons: Map<string, string>): Set<string> {
  const parents = new Map<string, string>()
  for (const skeleton of skeletons.values()) {
    for (const m of skeleton.matchAll(/\bclass\s+([A-Za-z_$][\w$]*)\s+extends\s+([A-Za-z_$][\w$]*)/g)) {
      parents.set(m[1]!, m[2]!)
    }
  }
  const family = new Set<string>([ERROR_ROOT])
  let grew = true
  while (grew) {
    grew = false
    for (const [child, parent] of parents) {
      if (family.has(parent) && !family.has(child)) {
        family.add(child)
        grew = true
      }
    }
  }
  return family
}

/**
 * A predicate for "this callee returns scrubbed text": a choke callee, or a
 * same-file function declaration that has at least one return and whose own
 * returns are scrubbed expressions (recursively; a cycle of helpers is not
 * trusted). A helper that merely contains a scrub call somewhere earns no
 * trust.
 */
function scrubbingHelperPredicate(sourceFile: ts.SourceFile): IsScrubber {
  const declarations = new Map<string, ts.FunctionDeclaration>()
  visit(sourceFile, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name && node.body) declarations.set(node.name.text, node)
  })
  const verdicts = new Map<string, boolean>()
  const trusted = (name: string, visiting: Set<string>): boolean => {
    if (CHOKE_CALLEES.includes(name)) return true
    const declaration = declarations.get(name)
    if (declaration === undefined) return false
    const known = verdicts.get(name)
    if (known !== undefined) return known
    if (visiting.has(name)) return false
    visiting.add(name)
    const returns = returnedExpressions(declaration)
    const verdict =
      returns.length > 0 &&
      returns.every(({ expr }) => expr !== null && isScrubbedExpression(expr, (callee) => trusted(callee, visiting)))
    visiting.delete(name)
    verdicts.set(name, verdict)
    return verdict
  }
  return (name) => trusted(name, new Set())
}

/** Catch-clause bindings formatted into text (String(x), `${x}`, "..." + x) outside a choke call. */
function caughtValueFormatting(sourceFile: ts.SourceFile): ts.Node[] {
  const offenders: ts.Node[] = []
  visit(sourceFile, (clause) => {
    if (!ts.isCatchClause(clause) || !clause.variableDeclaration || !ts.isIdentifier(clause.variableDeclaration.name)) return
    const binding = clause.variableDeclaration.name.text
    visit(clause.block, (node) => {
      if (!ts.isIdentifier(node) || node.text !== binding) return
      const parent = node.parent
      const formatted =
        (ts.isCallExpression(parent) && ts.isIdentifier(parent.expression) && parent.expression.text === "String" && parent.arguments[0] === node) ||
        (ts.isTemplateSpan(parent) && parent.expression === node) ||
        (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.PlusToken)
      if (!formatted) return
      for (let ancestor: ts.Node | undefined = parent; ancestor && ancestor !== clause.block; ancestor = ancestor.parent) {
        if (ts.isCallExpression(ancestor) && ts.isIdentifier(ancestor.expression) && CHOKE_CALLEES.includes(ancestor.expression.text)) return
      }
      offenders.push(node)
    })
  })
  return offenders
}

export function analyse(files: Map<string, string>): { findings: Finding[]; discovery: Discovery } {
  const findings: Finding[] = []
  const discovery = emptyDiscovery()
  const skeletons = new Map([...files].map(([file, source]) => [file, skeletonOf(source)]))
  const family = scrubbedErrorFamily(skeletons)

  for (const [file, source] of files) {
    const skeleton = skeletons.get(file)!
    const flag = (rule: string, index: number, text = ""): void => {
      findings.push({ rule, where: `${file}:${lineOf(source, index)}`, text: text || source.slice(index, index + 80).split("\n")[0]! })
    }
    const isChoke = file === CHOKE_FILE

    // 0. Logger call sites are counted for the discovery check. The fields passed at logger call sites are not inspected: routing is checked at the sink (rule 1: appendFileSync(scrub(line))) and for raw error formatting (rule 2).
    discovery.loggerCallSites += [...skeleton.matchAll(LOGGER_CALL)].length

    // 1. Log sinks: the value written must itself be a choke call (scrub, errText, ...).
    const parsed = parse(file, source)
    const isChokeCallee: IsScrubber = (name) => CHOKE_CALLEES.includes(name)
    for (const sink of sinkCalls(parsed)) {
      discovery.logSinks += 1
      const wrapped = sink.dataArgs !== null && sink.dataArgs.length > 0 && sink.dataArgs.every((i) => {
        const arg = sink.call.arguments[i]
        return arg !== undefined && isScrubbedExpression(arg, isChokeCallee)
      })
      if (!wrapped) flag("log-sink-not-scrubbed", sink.call.getStart(parsed))
    }

    // 2. Error-to-string formatting must sit inside a choke call.
    if (!isChoke) {
      for (const m of skeleton.matchAll(FORMATTING)) {
        discovery.formattingSites += 1
        if (!enclosingCallees(skeleton, m.index).some((c) => CHOKE_CALLEES.includes(c))) flag("error-formatting-outside-choke", m.index)
      }
    }

    // 2b. A caught value is not formatted into text outside a choke call, under its own binding name.
    if (!isChoke) {
      for (const node of caughtValueFormatting(parsed)) flag("caught-value-formatting-outside-choke", node.getStart(parsed))
    }

    // 3. Error construction and throw sites.
    if (!isChoke) {
      for (const m of skeleton.matchAll(/\bnew\s+([A-Za-z_$][\w$]*)/g)) {
        if (!m[1]!.endsWith("Error")) continue
        discovery.errorConstructions += 1
        if (!family.has(m[1]!)) flag("unscrubbed-error-class", m.index)
      }
      for (const m of skeleton.matchAll(/\bclass\s+[A-Za-z_$][\w$]*\s+extends\s+([A-Za-z_$][\w$]*)/g)) {
        if (m[1]!.endsWith("Error") && !family.has(m[1]!)) flag("error-class-outside-family", m.index)
      }
      for (const m of skeleton.matchAll(/\bthrow\s+([^;\n}]+)/g)) {
        discovery.throwSites += 1
        const expr = m[1]!.trim()
        const ok =
          /^new\s+([A-Za-z_$][\w$]*)/.test(expr) && family.has(/^new\s+([A-Za-z_$][\w$]*)/.exec(expr)![1]!)
            ? true
            : /^scrubError\(/.test(expr)
              ? true
              : /^[A-Za-z_$][\w$]*$/.test(expr) && enclosingCatchBindings(skeleton, m.index).includes(expr)
        if (!ok) flag("throw-not-scrubbed", m.index)
      }
    }

    // 4. Network boundary: a fetch( that could carry credentials lives in the one guarded wrapper.
    for (const m of skeleton.matchAll(/(?<![.\w])fetch\(/g)) {
      discovery.fetchSites += 1
      const open = m.index + m[0].length - 1
      const args = source.slice(open, closerOf(skeleton, open) + 1)
      const carriesCredentials = /auth|token|bearer/i.test(args)
      if (file === FETCH_WRAPPER_FILE) continue
      if (carriesCredentials || file.startsWith("src/")) flag("fetch-outside-guarded-wrapper", m.index)
    }
    if (file === FETCH_WRAPPER_FILE && !/\bscrubError\(/.test(skeleton)) flag("fetch-wrapper-does-not-scrub", 0, "the wrapper has no scrubError call")

    // 5. The execute functions of the tool definitions (in the shipped files): their returns are scrubbing calls, branch by branch.
    {
      const isScrubber = scrubbingHelperPredicate(parsed)
      const executes = executeFunctions(parsed)
      for (const fn of executes) {
        discovery.toolExecuteSites += 1
        for (const { expr, node } of returnedExpressions(fn)) {
          discovery.toolReturnSites += 1
          if (expr === null || !isScrubbedExpression(expr, isScrubber)) flag("tool-return-not-scrubbed", node.getStart(parsed))
        }
      }
      const v1 = [...skeleton.matchAll(/\btool\(\{/g)].length
      const v2 = [...skeleton.matchAll(/:\s*V2ToolDefinition\s*=\s*\{/g)].length
      if (executes.length !== v1 + v2) flag("tool-definition-without-discovered-execute", 0, `${file}: ${v1 + v2} definitions, ${executes.length} execute sites`)
    }

    // 6. Masking lives in maskSecret.
    if (!isChoke) {
      for (const m of skeleton.matchAll(TOKEN_SLICE)) flag("ad-hoc-secret-masking", m.index)
    }
  }
  return { findings, discovery }
}

// ---------------------------------------------------------------------------
// The property over the real sources.
// ---------------------------------------------------------------------------

describe("the log, error, fetch and tool-return sites found by the call-site rules go through the redaction choke point", () => {
  const files = shippedSources()
  const { findings, discovery } = analyse(files)

  test("the skeleton scanner finishes the shipped files without throwing and keeps their length", () => {
    expect(files.size).toBeGreaterThan(10)
    for (const [file, source] of files) {
      expect(() => skeletonOf(source), file).not.toThrow()
      expect(skeletonOf(source).length).toBe(source.length)
    }
  })

  test("the choke file exports the callees the rules trust, and maskSecret", () => {
    const source = files.get(CHOKE_FILE)!
    for (const callee of CHOKE_CALLEES) {
      expect(source, callee).toMatch(new RegExp(`export\\s+(?:function|class|const)\\s+${callee}\\b`))
    }
    expect(source).toMatch(/export\s+function\s+maskSecret\b/)
  })

  test("discovery is not silent: the scan counts at least one site of the kinds it reports (log sinks, formatting, constructions, throws, fetches, tool executes and returns, logger calls)", () => {
    for (const [name, count] of Object.entries(discovery)) {
      expect(count, `discovery found no ${name}; the scan lost its way`).toBeGreaterThan(0)
    }
  })

  test("the rules report no finding on the shipped sources", () => {
    expect(findings).toEqual([])
  })

  test("the shipped sources call maskSecret from src/transport/relay.ts (the init log line) and from no other file", () => {
    const callers = [...files].filter(([file, source]) => file !== CHOKE_FILE && /\bmaskSecret\(/.test(skeletonOf(source))).map(([file]) => file)
    expect(callers).toEqual(["src/transport/relay.ts"])
  })

  test("the tool definitions in src/tools and src/v2Tools.ts produce no tool-definition-without-discovered-execute finding", () => {
    const toolFiles = [...files.keys()].filter((f) => /^src\/tools\/[^/]+\.ts$/.test(f) || f === "src/v2Tools.ts")
    expect(toolFiles.length).toBeGreaterThan(1)
    expect(analyse(new Map(toolFiles.map((f) => [f, files.get(f)!]))).findings.filter((f) => f.rule === "tool-definition-without-discovered-execute")).toEqual([])
  })
})

describe("the detectors flag the seeded violations", () => {
  const family = `export class ScrubbedError extends Error {}\nexport function scrub(t: string): string { return t }\nexport function errText(e: unknown): string { return scrub(String(e)) }\n`
  const seed = (extra: string, file = "src/seeded.ts"): Finding[] =>
    analyse(new Map([[CHOKE_FILE, family], [file, extra]])).findings

  test("a console sink that does not scrub", () => {
    expect(seed(`console.log("x " + value)`).map((f) => f.rule)).toContain("log-sink-not-scrubbed")
    expect(seed(`console.log(scrub("x " + value))`)).toEqual([])
  })

  test("an appendFileSync sink that does not scrub", () => {
    expect(seed(`appendFileSync(path, line)`).map((f) => f.rule)).toContain("log-sink-not-scrubbed")
  })

  test("raw error formatting: String(err), err.message, ${err}, err.stack, JSON.stringify(err)", () => {
    for (const bad of [
      `const a = String(err)`,
      `const a = err.message`,
      "const a = `x ${err}`",
      `const a = err.stack`,
      `const a = JSON.stringify(err)`,
      `const a = err instanceof Error ? err.message : "x"`,
    ]) {
      expect(seed(bad).map((f) => f.rule), bad).toContain("error-formatting-outside-choke")
    }
    expect(seed(`const a = errText(err)`)).toEqual([])
    expect(seed(`const a = scrub(err.message)`)).toEqual([])
  })

  test("an unscrubbed error class, an error subclass outside the family, and a raw throw", () => {
    expect(seed(`throw new Error("x")`).map((f) => f.rule)).toEqual(expect.arrayContaining(["unscrubbed-error-class", "throw-not-scrubbed"]))
    expect(seed(`class Bad extends Error {}`).map((f) => f.rule)).toContain("error-class-outside-family")
    expect(seed(`class Good extends ScrubbedError {}\nthrow new Good("x")`)).toEqual([])
    expect(seed(`throw makeError()`).map((f) => f.rule)).toContain("throw-not-scrubbed")
    expect(seed(`try { a() } catch (err) { throw err }`)).toEqual([])
    expect(seed(`const e = new Error("x")\nthrow e`).map((f) => f.rule)).toContain("throw-not-scrubbed")
    expect(seed(`throw scrubError(err)`)).toEqual([])
  })

  test("a fetch outside the guarded wrapper", () => {
    expect(seed(`await fetch(url, { headers: { Authorization: token } })`).map((f) => f.rule)).toContain("fetch-outside-guarded-wrapper")
    expect(seed(`await fetch(url)`, "tui.tsx")).toEqual([])
    expect(seed(`await fetch(url, { headers })`, "src/x.ts").map((f) => f.rule)).toContain("fetch-outside-guarded-wrapper")
  })

  test("a tool return that is not scrubbed, and a tool definition without a discovered execute", () => {
    const tool = (ret: string): string => `export function make() { return tool({ async execute(args) { ${ret} } }) }`
    expect(seed(tool(`return { title: "t", output: raw }`), "src/tools/x.ts").map((f) => f.rule)).toContain("tool-return-not-scrubbed")
    expect(seed(tool(`return scrubOutcome({ title: "t", output: raw })`), "src/tools/x.ts")).toEqual([])
    expect(seed(`function wrap(o) { return scrubOutcome(o) }\n${tool(`return wrap(core())`)}`, "src/tools/x.ts")).toEqual([])
    expect(seed(`export function make() { return tool({ description: "d" }) }`, "src/tools/x.ts").map((f) => f.rule)).toContain("tool-definition-without-discovered-execute")
    expect(seed(`export function make() { return tool({ execute: async (args) => raw }) }`, "src/tools/x.ts").map((f) => f.rule)).toContain("tool-return-not-scrubbed")
    expect(seed(`export function make() { return tool({ execute: async (args) => scrubOutcome(raw) }) }`, "src/tools/x.ts")).toEqual([])
  })

  test("a return is judged on its own expression: an early raw return is flagged even when a later return is scrubbed", () => {
    const tool = (body: string): string => `export function make() { return tool({ async execute(args) {\n${body}\n} }) }`
    const rules = (body: string): string[] => seed(tool(body), "src/tools/x.ts").map((f) => f.rule)
    // The repo is semicolon-free: the early raw return is followed by a scrubbed one.
    expect(rules(`if (x) { return { title: "t", output: raw } }\nreturn scrubOutcome(core())`)).toContain("tool-return-not-scrubbed")
    expect(rules(`if (x) { return raw }\nreturn scrub(core())`)).toContain("tool-return-not-scrubbed")
    expect(rules(`if (x) return raw\nreturn scrub(core())`)).toContain("tool-return-not-scrubbed")
    expect(rules(`if (x) { return scrubOutcome(a()) } else { return raw }`)).toContain("tool-return-not-scrubbed")
    expect(rules(`try { return scrubOutcome(a()) } catch (err) { return { title: "t", output: raw } }`)).toContain("tool-return-not-scrubbed")
    expect(rules(`const outcome = await core()\nreturn "reply" in outcome ? outcome.reply : scrubOutcome(outcome)`)).toContain("tool-return-not-scrubbed")
    expect(rules(`if (x) { return }\nreturn scrubOutcome(core())`)).toContain("tool-return-not-scrubbed")
    expect(rules(`return raw; return scrubOutcome(core());`)).toContain("tool-return-not-scrubbed")
    // The raw return is reported, once (the length assertion below).
    expect(seed(tool(`if (x) { return raw }\nreturn scrubOutcome(core())`), "src/tools/x.ts").filter((f) => f.rule === "tool-return-not-scrubbed")).toHaveLength(1)
    // With the returns scrubbed (conditional branches included, nested functions ignored) there is no finding.
    expect(rules(`if (x) { return scrubOutcome(a()) }\nreturn scrubOutcome(core())`)).toEqual([])
    expect(rules(`const outcome = await core()\nreturn "reply" in outcome ? scrub(outcome.reply) : scrubOutcome(outcome)`)).toEqual([])
    expect(rules(`const f = () => { return raw }\nreturn scrubOutcome(f())`)).toEqual([])
    expect(rules(`return scrubOutcome(await core())`)).toEqual([])
  })

  test("a sink whose logged value is not itself wrapped by scrub is flagged, even with a scrub call elsewhere in its arguments", () => {
    expect(seed(`console.log(raw, scrub("x"))`).map((f) => f.rule)).toContain("log-sink-not-scrubbed")
    expect(seed(`console.log(scrub("x"), raw)`).map((f) => f.rule)).toContain("log-sink-not-scrubbed")
    expect(seed(`appendFileSync(scrub(path), line)`).map((f) => f.rule)).toContain("log-sink-not-scrubbed")
    expect(seed(`process.stderr.write(raw + scrub("x"))`).map((f) => f.rule)).toContain("log-sink-not-scrubbed")
    expect(seed(`console.log(scrub(raw))`)).toEqual([])
    expect(seed(`appendFileSync(path, scrub(line))`)).toEqual([])
    expect(seed(`process.stderr.write(scrub(raw))`)).toEqual([])
    expect(seed(`console.log(scrub(a), scrub(b))`)).toEqual([])
  })

  test("a same-file helper is trusted when its returns are direct choke calls, and is not trusted when it holds a raw return or merely contains a scrub call elsewhere", () => {
    const tool = (helpers: string, body: string): string =>
      `${helpers}\nexport function make() { return tool({ async execute(args) { ${body} } }) }`
    const rules = (helpers: string, body: string, file = "src/tools/x.ts"): string[] => seed(tool(helpers, body), file).map((f) => f.rule)
    // Missed by the old heuristic: a helper that merely contains a scrub call somewhere.
    expect(rules(`function h() { scrub("x")\n return raw }`, `return h()`)).toContain("tool-return-not-scrubbed")
    expect(
      rules(`async function h() { try { return await core() } catch (err) { log(errText(err))\n return { title: "t", output: raw } } }`, `return await h()`),
    ).toContain("tool-return-not-scrubbed")
    expect(rules(`function h(x) { if (x) { return scrubOutcome(x) }\n return raw }`, `return h(1)`)).toContain("tool-return-not-scrubbed")
    expect(rules(`function h() { return { content: raw } }`, `return h()`)).toContain("tool-return-not-scrubbed")
    expect(rules(`function h() { return { ...raw } }`, `return h()`)).toContain("tool-return-not-scrubbed")
    expect(rules(`function h() { return }`, `return h()`)).toContain("tool-return-not-scrubbed")
    expect(rules(`function h() { const x = 1 }`, `return h()`)).toContain("tool-return-not-scrubbed")
    // A cycle of helpers is not trusted (and the walk terminates).
    expect(rules(`function a() { return b() }\nfunction b() { return a() }`, `return a()`)).toContain("tool-return-not-scrubbed")
    expect(rules(`function a() { return a() }`, `return a()`)).toContain("tool-return-not-scrubbed")
    // Helpers whose returns are choke calls (directly, through an object of scrubbed fields, or through another trusted helper) pass.
    expect(rules(`function h(o) { return { content: scrub(o) } }`, `return h(core())`)).toEqual([])
    expect(rules(`function h(o) { return { title: "t", output: scrub(o) } }`, `return h(core())`)).toEqual([])
    expect(rules(`function inner(o) { return scrubOutcome(o) }\nfunction outer(o) { return inner(o) }`, `return outer(core())`)).toEqual([])
    expect(rules(`function h(o) { if (o) { return scrub(o) }\n return scrubOutcome(o) }`, `return h(core())`)).toEqual([])
    // The rule runs on the shipped files (src/anywhere.ts and tui.tsx below), and not just in the tool files.
    expect(rules(``, `return raw`, "src/anywhere.ts")).toContain("tool-return-not-scrubbed")
    expect(rules(``, `return scrubOutcome(raw)`, "src/anywhere.ts")).toEqual([])
    expect(rules(``, `return raw`, "tui.tsx")).toContain("tool-return-not-scrubbed")
  })

  test("a caught value formatted into text outside a choke call is flagged under the binding names boom, oops and e2", () => {
    const rules = (code: string): string[] => seed(code).map((f) => f.rule)
    for (const bad of [
      `try { a() } catch (boom) { const t = String(boom) }`,
      "try { a() } catch (boom) { const t = `failed: ${boom}` }",
      `try { a() } catch (boom) { const t = "failed: " + boom }`,
      `try { a() } catch (boom) { const t = boom + " failed" }`,
      `try { a() } catch (oops) { log.warn("x", { error: String(oops) }) }`,
      `try { a() } catch (e2) { return "failed: " + e2 }`,
    ]) {
      expect(rules(bad), bad).toContain("caught-value-formatting-outside-choke")
    }
    for (const good of [
      `try { a() } catch (boom) { const t = errText(boom) }`,
      "try { a() } catch (boom) { const t = scrub(`failed: ${boom}`) }",
      `try { a() } catch (boom) { const t = scrub("failed: " + boom) }`,
      `try { a() } catch (boom) { throw new ScrubbedError("failed", { cause: boom }) }`,
      `try { a() } catch (boom) { log.warn("x", { error: boom }) }`,
      `try { a() } catch (boom) { throw boom }`,
    ]) {
      expect(rules(good), good).toEqual([])
    }
  })

  test("ad-hoc masking of a token", () => {
    expect(seed(`const hint = token.slice(-4)`).map((f) => f.rule)).toContain("ad-hoc-secret-masking")
    expect(seed(`const hint = maskSecret(token)`)).toEqual([])
  })

  test("the skeleton blanks comments and string contents: the seeded prose produces no finding", () => {
    expect(seed(`// err.message throw new Error("x")\nconst s = "String(err) err.stack"\nconst t = \`plain \${scrub(x)}\``)).toEqual([])
  })
})
