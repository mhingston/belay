import { execFile } from "node:child_process"
import { realpath } from "node:fs/promises"
import { z } from "zod"
import { fail } from "../errors.js"
import type { Tool, ToolExecutionContext } from "../types.js"
import { isWithinRoots } from "../utils/path.js"

const gitDiffArgs = z.object({
  cached: z.boolean().optional().default(false),
})

const gitBranchArgs = z.object({
  name: z.string().min(1),
  startPoint: z.string().min(1).optional(),
  checkout: z.boolean().optional().default(true),
})

const gitCommitArgs = z.object({
  message: z.string().trim().min(1),
  all: z.boolean().optional().default(false),
})

export function runGit(args: string[], cwd: string, ctx: ToolExecutionContext) {
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd,
        signal: ctx.abortSignal,
        maxBuffer: 1024 * 1024,
      },
      (error, stdout, stderr) => {
        if (error) {
          reject(Object.assign(error, { stdout, stderr }))
          return
        }
        resolve({ stdout, stderr })
      },
    )
  })
}

export async function resolveRepository(ctx: ToolExecutionContext) {
  let stdout = ""
  let stderr = ""
  try {
    ;({ stdout, stderr } = await runGit(["rev-parse", "--show-toplevel"], ctx.workingDirectory, ctx))
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    const detail =
      (error as { stderr?: string; stdout?: string } | undefined)?.stderr ??
      (error as { stdout?: string } | undefined)?.stdout ??
      stderr ??
      stdout
    if (`${message}\n${detail}`.toLowerCase().includes("not a git repository")) {
      fail("tool.execution_failed", "Working directory is not inside a git repository", "tool", false, {
        workingDirectory: ctx.workingDirectory,
      })
    }
    throw error
  }

  const root = await realpath(stdout.trim())
  if (!isWithinRoots(root, ctx.allowedRoots)) {
    fail("permission.denied", `Git repository outside allowedRoots: ${root}`, "permission", false, { root })
  }
  return root
}

export async function validateBranchName(name: string, root: string, ctx: ToolExecutionContext) {
  try {
    await runGit(["check-ref-format", "--branch", name], root, ctx)
  } catch {
    fail("tool.validation_failed", `Invalid git branch name: ${name}`, "tool", false, { branch: name })
  }
}

export async function currentHead(root: string, ctx: ToolExecutionContext) {
  const [{ stdout: branch }, { stdout: head }] = await Promise.all([
    runGit(["rev-parse", "--abbrev-ref", "HEAD"], root, ctx),
    runGit(["rev-parse", "HEAD"], root, ctx),
  ])
  return {
    branch: branch.trim(),
    head: head.trim(),
  }
}

function parseBranchLine(line: string) {
  const normalized = line.replace(/^##\s+/, "").trim()
  const trackingMatch = normalized.match(/^(?<branch>.+?)\.\.\.(?<upstream>[^\s]+)(?: \[(?<tracking>[^\]]+)\])?$/)
  if (trackingMatch?.groups) {
    const tracking = trackingMatch.groups.tracking ?? ""
    const aheadMatch = tracking.match(/ahead (\d+)/)
    const behindMatch = tracking.match(/behind (\d+)/)
    return {
      branch: trackingMatch.groups.branch,
      upstream: trackingMatch.groups.upstream,
      ahead: aheadMatch ? Number(aheadMatch[1]) : 0,
      behind: behindMatch ? Number(behindMatch[1]) : 0,
      detached: false,
    }
  }

  if (normalized === "HEAD (no branch)") {
    return { branch: null, upstream: null, ahead: 0, behind: 0, detached: true }
  }

  const noCommitsMatch = normalized.match(/^No commits yet on (.+)$/)
  if (noCommitsMatch) {
    return { branch: noCommitsMatch[1], upstream: null, ahead: 0, behind: 0, detached: false }
  }

  return { branch: normalized || null, upstream: null, ahead: 0, behind: 0, detached: false }
}

function parseStatusEntries(lines: string[]) {
  return lines
    .filter(Boolean)
    .map((line) => {
      const indexStatus = line[0] ?? " "
      const workingTreeStatus = line[1] ?? " "
      const payload = line.slice(3)
      const rename = payload.match(/^(.*) -> (.*)$/)
      return {
        indexStatus,
        workingTreeStatus,
        path: rename ? rename[2] : payload,
        originalPath: rename ? rename[1] : undefined,
      }
    })
}

export const gitStatusTool: Tool = {
  name: "git.status",
  description: "Inspect the current git repository status from the workspace root",
  parameters: z.object({}),
  idempotent: true,
  validateArgs() {
    return { ok: true, value: {} }
  },
  async toPermissionRequest(_args, ctx) {
    const root = await resolveRepository(ctx)
    return {
      kind: "read",
      tool: "git.status",
      sessionId: ctx.runId,
      pattern: root,
      reason: `Inspect git status for ${root}`,
    }
  },
  async execute(_args, ctx) {
    const root = await resolveRepository(ctx)
    const { stdout } = await runGit(["status", "--short", "--branch", "--untracked-files=all"], root, ctx)
    const lines = stdout.trimEnd().split("\n").filter(Boolean)
    const hasBranchLine = lines[0]?.startsWith("## ") ?? false
    const branch = hasBranchLine ? parseBranchLine(lines[0]) : parseBranchLine("## HEAD (no branch)")
    const entries = parseStatusEntries(hasBranchLine ? lines.slice(1) : lines)
    return {
      root,
      branch: branch.branch,
      upstream: branch.upstream,
      ahead: branch.ahead,
      behind: branch.behind,
      detached: branch.detached,
      clean: entries.length === 0,
      entries,
      raw: stdout.trimEnd(),
    }
  },
}

export const gitDiffTool: Tool = {
  name: "git.diff",
  description: "Read the current git diff from the workspace repository",
  parameters: gitDiffArgs,
  idempotent: true,
  validateArgs(args) {
    const parsed = gitDiffArgs.safeParse(args)
    return parsed.success ? { ok: true, value: parsed.data } : { ok: false, error: parsed.error.message }
  },
  async toPermissionRequest(args, ctx) {
    const root = await resolveRepository(ctx)
    const input = gitDiffArgs.parse(args)
    return {
      kind: "read",
      tool: "git.diff",
      args: input,
      sessionId: ctx.runId,
      pattern: root,
      reason: `Read git ${input.cached ? "staged " : ""}diff for ${root}`,
    }
  },
  async execute(args, ctx) {
    const input = gitDiffArgs.parse(args)
    const root = await resolveRepository(ctx)
    const command = ["diff", "--no-ext-diff", "--no-color"]
    if (input.cached) command.push("--cached")
    const { stdout } = await runGit(command, root, ctx)
    const diff = stdout.trimEnd()
    return {
      root,
      cached: input.cached,
      empty: diff.length === 0,
      diff,
    }
  },
}

export const gitBranchTool: Tool = {
  name: "git.branch",
  description: "Create a git branch within the workspace repository",
  parameters: gitBranchArgs,
  idempotent: false,
  validateArgs(args) {
    const parsed = gitBranchArgs.safeParse(args)
    return parsed.success ? { ok: true, value: parsed.data } : { ok: false, error: parsed.error.message }
  },
  async toPermissionRequest(args, ctx) {
    const root = await resolveRepository(ctx)
    const input = gitBranchArgs.parse(args)
    return {
      kind: "write",
      tool: "git.branch",
      args: input,
      sessionId: ctx.runId,
      pattern: root,
      reason: `${input.checkout ? "Create and switch to" : "Create"} branch ${input.name} in ${root}`,
    }
  },
  async execute(args, ctx) {
    const input = gitBranchArgs.parse(args)
    const root = await resolveRepository(ctx)
    await validateBranchName(input.name, root, ctx)
    const command = input.checkout ? ["switch", "--create", input.name] : ["branch", input.name]
    if (input.startPoint) command.push(input.startPoint)
    const { stdout } = await runGit(command, root, ctx)
    const head = await currentHead(root, ctx)
    return {
      root,
      name: input.name,
      startPoint: input.startPoint ?? null,
      checkedOut: input.checkout,
      currentBranch: head.branch,
      head: head.head,
      raw: stdout.trimEnd(),
    }
  },
}

export const gitCommitTool: Tool = {
  name: "git.commit",
  description: "Create a git commit within the workspace repository",
  parameters: gitCommitArgs,
  idempotent: false,
  validateArgs(args) {
    const parsed = gitCommitArgs.safeParse(args)
    return parsed.success ? { ok: true, value: parsed.data } : { ok: false, error: parsed.error.message }
  },
  async toPermissionRequest(args, ctx) {
    const root = await resolveRepository(ctx)
    const input = gitCommitArgs.parse(args)
    return {
      kind: "write",
      tool: "git.commit",
      args: input,
      sessionId: ctx.runId,
      pattern: root,
      reason: `Create git commit in ${root}: ${input.message}`,
    }
  },
  async execute(args, ctx) {
    const input = gitCommitArgs.parse(args)
    const root = await resolveRepository(ctx)
    const command = ["commit", "--message", input.message, "--no-gpg-sign"]
    if (input.all) command.push("--all")
    const { stdout } = await runGit(command, root, ctx)
    const head = await currentHead(root, ctx)
    return {
      root,
      message: input.message,
      all: input.all,
      branch: head.branch,
      head: head.head,
      raw: stdout.trimEnd(),
    }
  },
}
