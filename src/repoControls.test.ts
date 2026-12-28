// Repository controls: CODEOWNERS, the pull request template's verdict gate, the
// README "Repository controls" section, the gitleaks configuration, the
// shape of the actionlint and security workflows, the verdict gate's
// required-checks input mirror, and the every-workflow uses: pin check.
//
// These are plain file assertions (no mocks): each test reads the real files in
// the working tree, so deleting or weakening a control fails here.
import { describe, expect, test } from "bun:test"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
import { fileURLToPath } from "node:url"

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "..")

const codeownersPath = join(repoRoot, ".github/CODEOWNERS")
const templatePath = join(repoRoot, ".github/PULL_REQUEST_TEMPLATE.md")
const actionlintPath = join(repoRoot, ".github/workflows/actionlint.yml")
const securityPath = join(repoRoot, ".github/workflows/security.yml")
const gitleaksTomlPath = join(repoRoot, ".gitleaks.toml")
const readmePath = join(repoRoot, "README.md")

/** The one account that owns every path in this repository. */
const owner = "@matthew-dresden"

/** Paths whose changes must always route to the owner through an explicit CODEOWNERS rule. */
const guardedPaths = [
  "/.github/",
  "/.gitleaks.toml",
  "/scripts/",
  "/ci/",
  "/package.json",
  "/bun.lock",
  "/tsconfig.json",
]

const fillInLabels = ["Head sha:", "CI run (exact head):", "Panel started:", "Judge session ids:"]
const judges = ["code", "test", "doc", "security", "changes-manifest"]

/** SHA-256 of the pinned actionlint v1.7.12 linux_amd64 release tarball. */
const actionlintSha256 = "8aca8db96f1b94770f1b0d72b6dddcb1ebb8123cb3712530b08cc387b349a3d8"

/** SHA-256 of the pinned gitleaks v8.30.1 linux_x64 release tarball (from the official checksums file). */
const gitleaksSha256 = "551f6fc83ea457d62a0d98237cbad105af8d557003051f41f3e7ca7b3f2470eb"

/** The actions/checkout v7.0.1 commit. */
const checkoutSha = "3d3c42e5aac5ba805825da76410c181273ba90b1"

interface Rule {
  pattern: string
  owners: string[]
}

/** Parses CODEOWNERS into ordered rules, skipping blanks and comments. */
function parseCodeowners(): Rule[] {
  return readFileSync(codeownersPath, "utf8")
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line !== "" && !line.startsWith("#"))
    .map((line) => {
      const [pattern = "", ...owners] = line.split(/\s+/)
      return { pattern, owners }
    })
}

/** Returns the body of the `## heading` section up to the next `## ` heading. */
function section(markdown: string, heading: string): string {
  const lines = markdown.split("\n")
  const start = lines.findIndex((line) => line.trim() === `## ${heading}`)
  if (start === -1) return ""
  const end = lines.findIndex((line, index) => index > start && line.startsWith("## "))
  return lines.slice(start + 1, end === -1 ? undefined : end).join("\n")
}

/** Returns the checklist item (first line plus indented continuation lines) matching `opener`. */
function bullet(block: string, opener: RegExp): string {
  const lines = block.split("\n")
  const start = lines.findIndex((line) => opener.test(line))
  if (start === -1) return ""
  const end = lines.findIndex((line, index) => index > start && !/^\s+\S/.test(line))
  return lines.slice(start, end === -1 ? undefined : end).join("\n")
}

/** Normalizes a CODEOWNERS pattern to the repo-relative path it names. */
function repoRelative(pattern: string): string {
  return pattern.replace(/^\//, "").replace(/\/$/, "")
}

/** Lines that are neither blank nor comments. */
function code(lines: string[]): string[] {
  return lines.filter((line) => line.trim() !== "" && !line.trim().startsWith("#"))
}

/** Lines of the top-level `key:` block of a workflow, up to the next top-level key. */
function topLevelBlock(workflow: string, key: string): string[] {
  const lines = workflow.split("\n")
  const start = lines.findIndex((line) => line.trimEnd() === `${key}:`)
  if (start === -1) return []
  const end = lines.findIndex((line, index) => index > start && /^[^\s#]/.test(line))
  return lines.slice(start + 1, end === -1 ? undefined : end)
}

/** Every uncommented `uses:` line of a workflow. */
function usesLines(workflow: string): string[] {
  return workflow.split("\n").filter((line) => /\buses:/.test(line) && !line.trim().startsWith("#"))
}

interface Job {
  id: string
  /** The name GitHub reports as the check: the job's `name:` if it has one, else its id. */
  check: string
}

/** The jobs of a workflow, in file order. */
function workflowJobs(workflow: string): Job[] {
  const jobs: Job[] = []
  for (const line of topLevelBlock(workflow, "jobs")) {
    const id = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line)?.[1]
    if (id) {
      jobs.push({ id, check: id })
      continue
    }
    const name = /^ {4}name:\s*(.+?)\s*$/.exec(line)?.[1]
    const current = jobs[jobs.length - 1]
    if (name && current) current.check = name
  }
  return jobs
}

const workflowDir = join(repoRoot, ".github/workflows")

/** Workflow files (repo-relative) that run on `pull_request`, with the checks their jobs report. */
function pullRequestWorkflows(): Map<string, string[]> {
  const found = new Map<string, string[]>()
  for (const file of readdirSync(workflowDir).filter((name) => /\.ya?ml$/.test(name)).sort()) {
    const text = readFileSync(join(workflowDir, file), "utf8")
    const triggers = topLevelBlock(text, "on")
    if (triggers.some((line) => /^ {2}pull_request(?:_target)?:/.test(line))) {
      found.set(`.github/workflows/${file}`, workflowJobs(text).map((job) => job.check))
    }
  }
  return found
}

/** The raw lines of one job of a workflow (the job key line through its last line). */
function jobLines(workflow: string, id: string): string[] {
  const lines = topLevelBlock(workflow, "jobs")
  const start = lines.findIndex((line) => line.trimEnd() === `  ${id}:`)
  if (start === -1) return []
  const end = lines.findIndex((line, index) => index > start && /^ {2}[A-Za-z0-9_-]+:\s*$/.test(line))
  return lines.slice(start, end === -1 ? undefined : end)
}

/** The step blocks (text from `- ` to the next step) of one job. */
function stepBlocks(workflow: string, id: string): string[] {
  return jobLines(workflow, id)
    .join("\n")
    .split(/^ {6}- /m)
    .slice(1)
}

/** Uncommented lines that gate or soften a job or step: `if:` and `continue-on-error`. */
function gatingLines(text: string): string[] {
  return code(text.split("\n")).filter((line) => /^\s*(- )?(if|continue-on-error):/.test(line))
}

/** Backtick-quoted tokens of one line. */
function backticked(line: string): string[] {
  return [...line.matchAll(/`([^`]+)`/g)].map((match) => match[1] ?? "")
}

describe("CODEOWNERS routes every path, and the guarded baseline paths explicitly, to the owner", () => {
  test("the file exists", () => {
    expect(existsSync(codeownersPath)).toBe(true)
  })

  test("every rule has a pattern and at least one owner, and the only owner is the repository owner", () => {
    const rules = parseCodeowners()
    expect(rules.length).toBeGreaterThan(0)
    for (const rule of rules) {
      expect(rule.owners.length, `rule "${rule.pattern}" has no owner`).toBeGreaterThan(0)
      expect(
        rule.owners.filter((candidate) => candidate !== owner),
        `rule "${rule.pattern}" names an owner other than ${owner}`,
      ).toEqual([])
    }
  })

  test("the default rule for * exists once and is the first rule, because the last match wins", () => {
    const rules = parseCodeowners()
    expect(rules.filter((rule) => rule.pattern === "*")).toHaveLength(1)
    expect(rules[0]?.pattern).toBe("*")
  })

  test.each(guardedPaths)("guarded path %s has an explicit rule", (guarded) => {
    expect(parseCodeowners().map((rule) => rule.pattern)).toContain(guarded)
  })

  test("the comment's claim that the default comes first and the explicit rules follow it holds", () => {
    const text = readFileSync(codeownersPath, "utf8").replace(/\n# /g, " ")
    expect(text).toContain("The last matching pattern wins, so the default comes first")
    const patterns = parseCodeowners().map((rule) => rule.pattern)
    expect(patterns[0]).toBe("*")
    expect(patterns.slice(1)).not.toContain("*")
    expect(patterns.length).toBeGreaterThan(1)
  })

  test("the comments say CODEOWNERS routes review requests and only blocks a merge when branch protection requires Code Owners review", () => {
    const text = readFileSync(codeownersPath, "utf8").replace(/\n# /g, " ")
    expect(text).toMatch(/CODEOWNERS routes review requests to the owner/)
    expect(text).toContain("GitHub does not request a review from a pull request's own author")
    expect(text).toContain(
      'It blocks a merge only when "Require review from Code Owners" is enabled in branch protection',
    )
    expect(text).not.toMatch(/this (file|change) (does not|doesn't) (change|make)/i)
  })

  test("every explicit rule names a path that exists in the repository", () => {
    const missing = parseCodeowners()
      .filter((rule) => rule.pattern !== "*")
      .filter((rule) => !existsSync(join(repoRoot, repoRelative(rule.pattern))))
      .map((rule) => rule.pattern)
    expect(missing).toEqual([])
  })
})

describe("pull request template carries the verdict gate", () => {
  /** Read per test, unconditionally, so a missing template fails with a clear ENOENT. */
  const readTemplate = () => readFileSync(templatePath, "utf8")
  const gate = () => section(readTemplate(), "Verdict gate")

  test("the file exists", () => {
    expect(existsSync(templatePath)).toBe(true)
  })

  test.each(["## Summary", "## Verification", "## Changes manifest", "## Verdict gate"])(
    "has the %s section",
    (heading) => {
      expect(readTemplate()).toContain(heading)
    },
  )

  test.each(judges)("the stays-draft item of the Verdict gate names the %s judge", (judge) => {
    const draftItem = bullet(gate(), /stays draft/i)
    expect(draftItem).not.toBe("")
    expect(draftItem).toMatch(new RegExp(`(?<![\\w-])${judge}(?![\\w-])`, "i"))
  })

  test("the stays-draft item says all five verdicts must cover the current head", () => {
    const draftItem = bullet(gate(), /stays draft/i)
    expect(draftItem).toMatch(/stays draft until all five judge verdicts/i)
    expect(draftItem).toMatch(/current head/i)
  })

  test("the Verdict gate states that any new commit voids prior verdicts", () => {
    const voidItem = bullet(gate(), /new commit voids/i)
    expect(voidItem).not.toBe("")
    expect(voidItem).toMatch(/prior verdicts/i)
  })

  test("the Verdict gate states a merge needs a registered verdict-marker approval plus green required checks, never green CI alone", () => {
    const mergeItem = bullet(gate(), /verdict-marker approval/i)
    expect(mergeItem).not.toBe("")
    expect(mergeItem).toMatch(/verdict-marker approval from an authorized actor/i)
    expect(mergeItem).toMatch(/required checks/i)
    expect(mergeItem).toMatch(/never green CI alone/i)
    expect(mergeItem).toContain(
      "The registry of markers and authorized actors is declared by the repository owner outside this repository.",
    )
    expect(mergeItem).not.toMatch(/declared verdict-marker registry/i)
  })

  test.each(fillInLabels)("the Verdict gate has the fill-in label %s as its own bullet", (label) => {
    expect(gate().split("\n")).toContain(`- ${label}`)
  })

  test("the four fill-in bullets come after the checklist, in order", () => {
    const lines = gate().split("\n")
    const positions = fillInLabels.map((label) => lines.indexOf(`- ${label}`))
    expect(positions.every((position) => position !== -1)).toBe(true)
    expect([...positions].sort((a, b) => a - b)).toEqual(positions)
    const lastChecklist = lines.reduce((last, line, index) => (line.startsWith("- [ ] ") ? index : last), -1)
    expect(lastChecklist).toBeGreaterThan(-1)
    expect(positions[0]).toBeGreaterThan(lastChecklist)
  })

  test("does not invent a marker syntax", () => {
    const template = readTemplate()
    expect(template).not.toBe("")
    expect(template).not.toContain("<!--")
  })
})

describe("README documents the repository controls without overstating them", () => {
  const readmeSection = () => section(readFileSync(readmePath, "utf8"), "Repository controls")

  test("has a Repository controls section", () => {
    expect(readmeSection()).not.toBe("")
  })

  test.each(guardedPaths)("lists the guarded path %s", (guarded) => {
    expect(readmeSection()).toContain(`\`${guarded.replace(/^\//, "")}\``)
  })

  test("says CODEOWNERS blocks a merge only when branch protection requires code-owner review", () => {
    const text = readmeSection()
    expect(text).toContain("Require review from Code Owners")
    expect(text).toMatch(/branch protection/i)
  })

  test("does not claim the baseline can only change by reviewed pull request", () => {
    expect(readmeSection()).not.toBe("")
    expect(readmeSection()).not.toMatch(/(may|can) only change by (a )?reviewed (pull request|PR)/i)
    expect(readmeSection()).not.toMatch(/only change[s]? by (a )?reviewed (pull request|PR)/i)
  })

  test("names the full path of this test file", () => {
    expect(readmeSection()).toContain("src/repoControls.test.ts")
  })

  test("states the verdict gate needs a verdict-marker approval, never green CI alone", () => {
    const text = readmeSection()
    expect(text).toMatch(/verdict-marker approval from an authorized actor/i)
    expect(text).toMatch(/never green CI alone/i)
  })

  test("pins the README's own verdict gate wording", () => {
    const text = readmeSection().replace(/\s+/g, " ")
    expect(text).toContain("This is process policy: a merge needs a registered verdict-marker approval from an authorized actor plus green required checks, never green CI alone.")
    expect(text).toContain("Any new commit voids prior verdicts.")
    expect(text).toContain("The marker registry is declared by the repository owner, not by this repository.")
    expect(text).toContain("Which of them are required is configured in branch protection settings; this list does not say.")
    expect(text).not.toMatch(/technically enforced(?!, is configured)/i)
  })

  test("the README stays-draft sentence names all five judges and the current head", () => {
    const text = readmeSection().replace(/\s+/g, " ")
    const sentence = /A PR stays draft until [^.]*\./.exec(text)?.[0] ?? ""
    expect(sentence).not.toBe("")
    expect(sentence).toMatch(/all cover the current head/)
    for (const judge of judges) {
      expect(sentence).toMatch(new RegExp(`(?<![\\w-])${judge}(?![\\w-])`, "i"))
    }
    expect(sentence).toMatch(/judge verdicts/)
  })

  test("pins the README's CODEOWNERS caveat, with its only-when qualifier, exactly", () => {
    const text = readmeSection().replace(/\s+/g, " ")
    expect(text).toContain('It blocks a merge only when "Require review from Code Owners" is enabled in branch protection')
  })

  test("makes no exhaustive claim about what branch protection enforces", () => {
    const text = readmeSection()
    expect(text).not.toBe("")
    expect(text).not.toMatch(/enforces only/i)
    expect(text).not.toMatch(/only enforces/i)
    expect(text).not.toMatch(/enforces\s+(just|solely)/i)
  })

  test("says CODEOWNERS routes review requests and GitHub does not request a review from a PR's own author", () => {
    const text = readmeSection()
    expect(text).toMatch(/CODEOWNERS routes review requests to the owner/)
    expect(text).toContain("GitHub does not request a review from a pull request's own author")
    expect(text).toMatch(/setting configured outside this repository's files/)
    expect(text).not.toMatch(/this change (does not|doesn't) make/i)
  })

  test("documents, per pull_request workflow file, exactly the checks its jobs report", () => {
    const documented = readmeSection().split("\n")
    const workflows = pullRequestWorkflows()
    expect([...workflows.keys()]).toEqual([
      ".github/workflows/actionlint.yml",
      ".github/workflows/automerge.yml",
      ".github/workflows/ci.yml",
      ".github/workflows/dependabot-auto-merge.yml",
      ".github/workflows/security.yml",
      ".github/workflows/verdict-gate.yml",
    ])
    for (const [file, checks] of workflows) {
      const lines = documented.filter((line) => backticked(line).includes(file) && /^\s+- /.test(line))
      expect(lines, `README must list ${file} on exactly one nested bullet`).toHaveLength(1)
      const names = backticked(lines[0] ?? "").filter((token) => token !== file)
      expect([...names].sort(), `checks listed for ${file}`).toEqual([...checks].sort())
    }
  })

  test("covers the checks this change adds", () => {
    const all = [...pullRequestWorkflows().values()].flat()
    expect(all).toContain("actionlint")
    expect(all).toContain("gitleaks full-history scan")
  })

  test("says the list covers only this repository's pull_request workflows and that some jobs are skipped by design", () => {
    const text = readmeSection().replace(/\s+/g, " ")
    expect(text).toContain("only checks defined in this repository's workflows that run on `pull_request`")
    expect(text).toMatch(/some jobs are skipped by design/i)
    expect(text).not.toMatch(/always runs?\b|every check always/i)
  })

  test("says which checks are required, and whether a verdict approval is technically enforced, is configured in branch protection settings", () => {
    expect(readmeSection()).toContain(
      "Which checks are required, and whether a verdict approval is technically enforced, is configured in the repository's branch protection settings, not by this repository's files.",
    )
  })
})

describe("the new test file is wired into the commands CI runs", () => {
  const packageJson = () => JSON.parse(readFileSync(join(repoRoot, "package.json"), "utf8")) as { scripts: Record<string, string> }
  const testPath = "src/repoControls.test.ts"

  test("the test file exists at the path the README documents and matches bun's *.test.ts discovery pattern", () => {
    expect(existsSync(join(repoRoot, testPath))).toBe(true)
    expect(testPath).toMatch(/\.test\.ts$/)
  })

  test("the package.json test script is exactly bun test, with nothing chained or appended", () => {
    const script = packageJson().scripts.test ?? ""
    expect(script).toMatch(/^bun test$/)
    expect(script).not.toMatch(/\|\||;|&&|\|/)
  })

  test("no bunfig.toml narrows or excludes the tests bun discovers", () => {
    expect(existsSync(join(repoRoot, "bunfig.toml"))).toBe(false)
  })

  test.each([
    ["ci.yml", "test"],
    ["main-validation.yml", "validate"],
  ])("%s runs bun test exactly, in a step with no if or continue-on-error", (file, jobId) => {
    const workflow = readFileSync(join(workflowDir, file), "utf8")
    const steps = stepBlocks(workflow, jobId).filter((step) => /^\s+run: bun test\b/m.test(step))
    expect(steps, `${file} job ${jobId} must have exactly one bun test step`).toHaveLength(1)
    const step = steps[0] ?? ""
    const runLines = step.split("\n").filter((line) => /^\s+run:/.test(line))
    expect(runLines.map((line) => line.trim())).toEqual(["run: bun test"])
    expect(gatingLines(step)).toEqual([])
  })

  test("ci.yml gates neither the test job nor any of its steps", () => {
    const workflow = readFileSync(join(workflowDir, "ci.yml"), "utf8")
    expect(jobLines(workflow, "test").length).toBeGreaterThan(0)
    expect(gatingLines(jobLines(workflow, "test").join("\n"))).toEqual([])
  })

  test("main-validation.yml's validate job does not use continue-on-error", () => {
    const workflow = readFileSync(join(workflowDir, "main-validation.yml"), "utf8")
    expect(jobLines(workflow, "validate").length).toBeGreaterThan(0)
    expect(gatingLines(jobLines(workflow, "validate").join("\n")).filter((line) => /continue-on-error/.test(line))).toEqual([])
  })

  test("the test file is not excluded from typechecking", () => {
    const tsconfig = readFileSync(join(repoRoot, "tsconfig.json"), "utf8")
    expect(tsconfig).toContain('"src/**/*"')
    expect(tsconfig).not.toMatch(/"exclude":\s*\[[^\]]*src/)
  })
})

interface PinnedToolWorkflow {
  file: string
  workflowName: string
  jobId: string
  /** The job's explicit `name:`, or undefined when the job reports under its id. */
  jobName: string | undefined
  /** Prefix of the step env vars (`<PREFIX>_VERSION`, `<PREFIX>_SHA256`) and of the tarball name. */
  envPrefix: string
  tarball: string
  version: string
  sha256: string
  releaseUrl: RegExp
  fullHistory: boolean
}

const pinnedToolWorkflows: PinnedToolWorkflow[] = [
  {
    file: actionlintPath,
    workflowName: "actionlint",
    jobId: "actionlint",
    jobName: undefined,
    envPrefix: "ACTIONLINT",
    tarball: "actionlint.tgz",
    version: "1\\.7\\.12",
    sha256: actionlintSha256,
    releaseUrl: /https:\/\/github\.com\/rhysd\/actionlint\/releases\/download\//,
    fullHistory: false,
  },
  {
    file: securityPath,
    workflowName: "security",
    jobId: "gitleaks",
    jobName: "gitleaks full-history scan",
    envPrefix: "GITLEAKS",
    tarball: "gitleaks.tgz",
    version: "8\\.30\\.1",
    sha256: gitleaksSha256,
    releaseUrl: /https:\/\/github\.com\/gitleaks\/gitleaks\/releases\/download\//,
    fullHistory: true,
  },
]

describe.each(pinnedToolWorkflows)("$workflowName workflow runs one ungated job with a pinned, digest-verified tool", (spec) => {
  const readWorkflow = () => readFileSync(spec.file, "utf8")
  const steps = () => stepBlocks(readWorkflow(), spec.jobId)

  test("the file exists and carries the expected workflow name", () => {
    expect(existsSync(spec.file)).toBe(true)
    expect(readWorkflow()).toMatch(new RegExp(`^name: ${spec.workflowName}\\s*$`, "m"))
  })

  test("never uses pull_request_target or workflow_run", () => {
    expect(readWorkflow()).not.toMatch(/pull_request_target/)
    expect(readWorkflow()).not.toMatch(/workflow_run/)
  })

  test("permissions are exactly contents: read, declared once at the top level, with none at job level", () => {
    const workflow = readWorkflow()
    expect(workflow.match(/^\s*permissions:/gm) ?? []).toHaveLength(1)
    expect(code(topLevelBlock(workflow, "permissions")).map((line) => line.trim())).toEqual(["contents: read"])
    expect(topLevelBlock(workflow, "jobs").filter((line) => /^ {4}permissions:/.test(line))).toEqual([])
  })

  test("has exactly one job, with the expected id and reported name, on ubuntu-latest", () => {
    const workflow = readWorkflow()
    const jobs = workflowJobs(workflow)
    expect(jobs.map((job) => job.id)).toEqual([spec.jobId])
    expect(jobs[0]?.check).toBe(spec.jobName ?? spec.jobId)
    expect(topLevelBlock(workflow, "jobs").some((line) => /^ {4}runs-on: ubuntu-latest\s*$/.test(line))).toBe(true)
  })

  test("no job or step has an if or a continue-on-error, so nothing can skip or soften the check", () => {
    expect(gatingLines(topLevelBlock(readWorkflow(), "jobs").join("\n"))).toEqual([])
  })

  test("every uses: is pinned to a 40-hex commit SHA", () => {
    const uses = usesLines(readWorkflow())
    expect(uses.length).toBeGreaterThan(0)
    for (const line of uses) {
      expect(line, `unpinned action: ${line.trim()}`).toMatch(/uses:\s*[\w./-]+@[0-9a-f]{40}(\s|$)/)
    }
  })

  test("the only action is checkout at the v7.0.1 commit, without persisted credentials", () => {
    expect(usesLines(readWorkflow()).map((line) => line.trim().replace(/^- /, ""))).toEqual([`uses: actions/checkout@${checkoutSha} # v7.0.1`])
    const checkout = steps().find((step) => /uses: actions\/checkout@/.test(step))
    expect(checkout, "checkout step missing").toBeDefined()
    expect(checkout).toMatch(/persist-credentials: false/)
    expect(/fetch-depth: 0/.test(checkout ?? "")).toBe(spec.fullHistory)
  })

  test("the install step uses shell: bash with set -euo pipefail and verifies the pinned sha256 before extracting", () => {
    const install = steps().find((step) => step.includes(`${spec.envPrefix}_SHA256`) && /sha256sum/.test(step))
    expect(install, "install step missing").toBeDefined()
    const text = install ?? ""
    expect(text).toMatch(/shell: bash/)
    expect(text).toMatch(/set -euo pipefail/)
    expect(
      text.split("\n").some((line) => line.trim() === `${spec.envPrefix}_SHA256: ${spec.sha256}`),
      "pinned digest missing from install step env",
    ).toBe(true)
    expect(text).toMatch(new RegExp(`${spec.envPrefix}_VERSION: ${spec.version}\\s*$`, "m"))
    const lines = text.split("\n").map((line) => line.trim())
    const verifyAt = lines.indexOf(`echo "\${${spec.envPrefix}_SHA256}  ${spec.tarball}" | sha256sum -c -`)
    expect(verifyAt, "sha256 verification line missing, or something is chained after it").not.toBe(-1)
    const extractAt = lines.findIndex((line) => line.startsWith("tar "))
    expect(extractAt, "extraction step missing").not.toBe(-1)
    expect(verifyAt, "digest must be verified before extraction").toBeLessThan(extractAt)
  })

  test("the install step downloads only the release tarball and does not rely on a checksums file", () => {
    const install = steps().find((step) => /sha256sum/.test(step))
    expect(install).toBeDefined()
    expect(install).toMatch(spec.releaseUrl)
    expect(install).not.toMatch(/checksums/i)
  })

  test("the last step runs the tool with shell: bash", () => {
    const last = steps()[steps().length - 1] ?? ""
    expect(last).toMatch(/shell: bash/)
  })
})

describe("actionlint workflow reports on every pull request", () => {
  const readWorkflow = () => readFileSync(actionlintPath, "utf8")

  test("pull_request is bare: no paths, branches, or types filter, so the required check always reports", () => {
    const onBlock = topLevelBlock(readWorkflow(), "on")
    const at = onBlock.findIndex((line) => /^ {2}pull_request:\s*$/.test(line))
    expect(at, "pull_request trigger missing or not bare").not.toBe(-1)
    const next = code(onBlock.slice(at + 1))[0] ?? ""
    expect(next, "pull_request must be followed by a sibling trigger, not a filter").toMatch(/^ {2}[a-z_]+:/)
  })

  test("also runs on push to main and on workflow_dispatch", () => {
    const onText = topLevelBlock(readWorkflow(), "on").join("\n")
    expect(onText).toMatch(/^ {2}push:\s*\n {4}branches: \[main\]\s*$/m)
    expect(onText).toMatch(/^ {2}workflow_dispatch: \{\}\s*$/m)
  })

  test("the job has no name and no if, and its last step runs ./actionlint -color", () => {
    const jobBody = jobLines(readWorkflow(), "actionlint")
    expect(jobBody.filter((line) => /^ {4}(name|if):/.test(line))).toEqual([])
    const last = stepBlocks(readWorkflow(), "actionlint").at(-1) ?? ""
    expect(last).toMatch(/run: \.\/actionlint -color\s*$/)
  })
})

describe("security workflow scans the full history on every push and pull request", () => {
  const readWorkflow = () => readFileSync(securityPath, "utf8")

  test("triggers on push to every branch and on a bare pull_request", () => {
    const onBlock = topLevelBlock(readWorkflow(), "on")
    expect(code(onBlock)).toEqual(["  push:", "    branches:", '      - "**"', "  pull_request:"])
  })

  test("the last step scans the full history, redacted, with set -euo pipefail", () => {
    const last = stepBlocks(readWorkflow(), "gitleaks").at(-1) ?? ""
    expect(last).toMatch(/set -euo pipefail/)
    expect(last).toMatch(/gitleaks" detect --source \. --redact --verbose\s*$/)
  })
})

describe(".gitleaks.toml extends the default rules and adds the PEM private key rule", () => {
  const readToml = () => readFileSync(gitleaksTomlPath, "utf8")

  test("the file exists", () => {
    expect(existsSync(gitleaksTomlPath)).toBe(true)
  })

  test("keeps the house-rule header", () => {
    expect(readToml()).toMatch(/^# House rule: No secret-shaped material \(real, test, or synthetic\) in code or\n# history, ever\./)
  })

  test("extends the gitleaks default rules", () => {
    expect(readToml()).toMatch(/^\[extend\]\nuseDefault = true$/m)
  })

  test("defines the PEM private key rule", () => {
    const toml = readToml()
    expect(toml).toMatch(/^\[\[rules\]\]\nid = "pem-private-key-block"$/m)
    expect(toml).toContain("regex = '''-----BEGIN [A-Z ]*PRIVATE KEY-----'''")
  })
})

describe("the verdict gate's required-checks input mirrors the emitted checks minus the documented exclusions plus the CodeQL default-setup Analyze (...) contexts", () => {
  /** Parses the gate's quoted required-checks literal into its context names, failing fast when the quoted input is missing. */
  const gateChecks = () => {
    const text = readFileSync(join(repoRoot, ".github/workflows/verdict-gate.yml"), "utf8")
    const match = /^ *required-checks: "([^"]+)"/m.exec(text)
    expect(match, "the gate's required-checks input must be a quoted string").not.toBeNull()
    return (match![1] ?? "").split(",").map((name) => name.trim()).filter((name) => name !== "")
  }

  test("the gate requires exactly the emitted checks minus the documented exclusions plus the CodeQL default-setup Analyze (...) contexts", () => {
    const gate = gateChecks()
    const emitted = new Set([...pullRequestWorkflows().values()].flat())
    // The gate cannot attest itself (its own run is in flight while it runs);
    // version-immutability is skipped by design for release-bot PRs; the
    // automerge enablement checks are not branch-protection required; the
    // release emission (AzDO #3249) acts only on a closed+merged Dependabot
    // pull request, so it is skipped on every open pull request - and the
    // gate refuses every conclusion but success, so a skipped conclusion
    // must never be required. The Analyze (...) contexts are platform-emitted and declared in the
    // constant.
    const exclusions = new Set(["version-immutability", "enable-automerge", "dependabot-auto-merge", "verdict-gate", "emit-release-dispatch"])
    // CodeQL default setup emits these check runs from the platform's
    // configuration, not from a workflow file; main's branch protection
    // requires them, so the gate's verdict must attest them too. The CodeQL
    // summary check stays out: it concludes neutral on some release-bot pull
    // requests, and the gate action refuses every conclusion but success.
    const codeqlRequiredChecks = ["Analyze (actions)", "Analyze (javascript-typescript)", "Analyze (python)"]
    const expected = [...[...emitted].filter((name) => !exclusions.has(name)), ...codeqlRequiredChecks].sort()
    expect([...gate].sort()).toEqual(expected)
  })

  test("the gate does not list the contexts it cannot attest by construction (itself, version-immutability, CodeQL)", () => {
    const gate = gateChecks()
    // The gate cannot attest its own run, and it refuses the skipped and
    // neutral conclusions that branch protection counts as passing, so the
    // three by-construction exclusions must stay out of the input.
    for (const name of ["verdict-gate", "version-immutability", "CodeQL"]) {
      expect(!gate.includes(name), `the gate must not list ${name}`).toBe(true)
    }
  })

  test("the gate never skips: sole pull_request trigger with the labeled type, no issue_comment re-run, no job-level if", () => {
    const text = readFileSync(join(repoRoot, ".github/workflows/verdict-gate.yml"), "utf8")
    expect(text).toMatch(/^ {2}pull_request:\n {4}types: \[opened, synchronize, reopened, labeled\]$/m)
    expect(text).not.toMatch(/^ {2}issue_comment:/m)
    expect(text).not.toMatch(/^ {4}if:/m)
  })
})

describe("every workflow action is pinned to a commit SHA (AzDO #3114)", () => {
  const PINNED_USES = /^\s*(?:- )?uses:\s*[\w./-]+@[0-9a-f]{40}\s+#\s+\S/
  const USES_KEY = /(?:^|[{,\s])["']?uses["']?\s*:/
  const TAG_REF = /[\w.-]+\/[\w./-]+@(?:v\d[\w.-]*|main|master)\b/

  test("every uses: in every .yml and .yaml workflow is a block-style <action>@<40-hex sha> followed by a trailing comment, and no tag-form action reference remains", () => {
    const offenders: string[] = []
    let examined = 0
    for (const file of readdirSync(workflowDir).filter((name) => /\.ya?ml$/.test(name)).sort()) {
      readFileSync(join(workflowDir, file), "utf8")
        .split("\n")
        .forEach((line, index) => {
          if (line.trimStart().startsWith("#")) return
          const codeText = line.replace(/\s+#.*$/, "")
          if (USES_KEY.test(codeText)) {
            examined += 1
            if (!PINNED_USES.test(line)) offenders.push(`${file}:${index + 1}: ${line.trim()}`)
          }
          if (TAG_REF.test(codeText)) offenders.push(`${file}:${index + 1}: tag-form action reference: ${line.trim()}`)
        })
    }
    expect(examined > 0, "no uses: lines found under .github/workflows").toBe(true)
    expect(offenders, "unpinned, non-block-style, comment-less or tag-form uses: lines found").toEqual([])
  })
})
