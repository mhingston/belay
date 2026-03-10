import { z } from "zod"
import type { Plugin, Tool, ToolExecutionContext } from "../types.js"
import { resolveReadPath, resolveWritePath } from "../utils/path.js"
import { currentHead, resolveRepository, runGit, validateBranchName } from "../tools/git.js"

const createArgs = z.object({
  path: z.string().min(1),
  branch: z.string().min(1).optional(),
  startPoint: z.string().min(1).optional(),
  detach: z.boolean().optional().default(false),
})

const removeArgs = z.object({
  path: z.string().min(1),
  force: z.boolean().optional().default(false),
})

function createToolContext(ctx: ToolExecutionContext): ToolExecutionContext {
  return ctx
}

const gitWorktreeCreateTool: Tool = {
  name: "git.worktree.create",
  description: "Create a git worktree inside allowedRoots",
  parameters: createArgs,
  idempotent: false,
  validateArgs(args) {
    const parsed = createArgs.safeParse(args)
    return parsed.success ? { ok: true, value: parsed.data } : { ok: false, error: parsed.error.message }
  },
  async toPermissionRequest(args, ctx) {
    const input = createArgs.parse(args)
    const target = await resolveWritePath(input.path, ctx.workingDirectory, ctx.allowedRoots)
    return {
      kind: "write",
      tool: "git.worktree.create",
      args: input,
      sessionId: ctx.runId,
      pattern: target,
      reason: `Create git worktree at ${target}`,
    }
  },
  async execute(args, ctx) {
    const input = createArgs.parse(args)
    const toolCtx = createToolContext(ctx)
    const root = await resolveRepository(toolCtx)
    const target = await resolveWritePath(input.path, toolCtx.workingDirectory, toolCtx.allowedRoots)
    const command = ["worktree", "add"]
    if (input.detach) command.push("--detach")
    if (input.branch) {
      await validateBranchName(input.branch, root, toolCtx)
      command.push("-b", input.branch)
    }
    command.push(target)
    if (input.startPoint) command.push(input.startPoint)
    const { stdout } = await runGit(command, root, toolCtx)
    const head = await currentHead(root, toolCtx)
    return {
      root,
      path: target,
      branch: input.branch ?? null,
      startPoint: input.startPoint ?? null,
      detach: input.detach,
      currentBranch: head.branch,
      raw: stdout.trimEnd(),
    }
  },
}

const gitWorktreeRemoveTool: Tool = {
  name: "git.worktree.remove",
  description: "Remove a git worktree inside allowedRoots",
  parameters: removeArgs,
  idempotent: false,
  validateArgs(args) {
    const parsed = removeArgs.safeParse(args)
    return parsed.success ? { ok: true, value: parsed.data } : { ok: false, error: parsed.error.message }
  },
  async toPermissionRequest(args, ctx) {
    const input = removeArgs.parse(args)
    const target = await resolveReadPath(input.path, ctx.workingDirectory, ctx.allowedRoots)
    return {
      kind: "write",
      tool: "git.worktree.remove",
      args: input,
      sessionId: ctx.runId,
      pattern: target,
      reason: `Remove git worktree at ${target}`,
    }
  },
  async execute(args, ctx) {
    const input = removeArgs.parse(args)
    const toolCtx = createToolContext(ctx)
    const root = await resolveRepository(toolCtx)
    const target = await resolveReadPath(input.path, toolCtx.workingDirectory, toolCtx.allowedRoots)
    const command = ["worktree", "remove"]
    if (input.force) command.push("--force")
    command.push(target)
    const { stdout, stderr } = await runGit(command, root, toolCtx)
    const output = stdout.trimEnd() || stderr.trimEnd()
    return {
      root,
      path: target,
      force: input.force,
      removed: true,
      raw: output,
    }
  },
}

export function createGitWorktreePlugin(): Plugin {
  return {
    name: "git-worktree-plugin",
    tools: [gitWorktreeCreateTool, gitWorktreeRemoveTool],
  }
}
