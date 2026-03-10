import { mkdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import type { Tool } from "../types.js"
import { gitBranchTool, gitCommitTool, gitDiffTool, gitStatusTool } from "./git.js"
import { resolveReadPath, resolveWritePath } from "../utils/path.js"

const readArgs = z.object({
  path: z.string().min(1),
})

const writeArgs = z.object({
  path: z.string().min(1),
  content: z.string(),
})

const utf8 = new TextEncoder()

function baseDirectory(ctx: Parameters<Tool["execute"]>[1]) {
  return ctx.sandboxWorkingDirectory ?? ctx.workingDirectory
}

export const fsReadTool: Tool = {
  name: "fs.read",
  description: "Read a UTF-8 file inside allowedRoots",
  parameters: readArgs,
  idempotent: true,
  validateArgs(args) {
    const parsed = readArgs.safeParse(args)
    return parsed.success ? { ok: true, value: parsed.data } : { ok: false, error: parsed.error.message }
  },
  async toPermissionRequest(args, ctx) {
    const input = readArgs.parse(args)
    const file = await resolveReadPath(input.path, baseDirectory(ctx), ctx.allowedRoots)
    return {
      kind: "read",
      tool: "fs.read",
      args,
      sessionId: ctx.runId,
      pattern: file,
      reason: `Read ${file}`,
    }
  },
  async execute(args, ctx) {
    const input = readArgs.parse(args)
    const file = await resolveReadPath(input.path, baseDirectory(ctx), ctx.allowedRoots)
    return {
      path: file,
      content: await readFile(file, "utf8"),
    }
  },
}

export const fsWriteTool: Tool = {
  name: "fs.write",
  description: "Write a UTF-8 file inside allowedRoots",
  parameters: writeArgs,
  idempotent: false,
  validateArgs(args) {
    const parsed = writeArgs.safeParse(args)
    return parsed.success ? { ok: true, value: parsed.data } : { ok: false, error: parsed.error.message }
  },
  async toPermissionRequest(args, ctx) {
    const input = writeArgs.parse(args)
    const file = await resolveWritePath(input.path, baseDirectory(ctx), ctx.allowedRoots)
    return {
      kind: "write",
      tool: "fs.write",
      args,
      sessionId: ctx.runId,
      pattern: file,
      reason: `Write ${file}`,
    }
  },
  async execute(args, ctx) {
    const input = writeArgs.parse(args)
    const file = await resolveWritePath(input.path, baseDirectory(ctx), ctx.allowedRoots)
    await mkdir(path.dirname(file), { recursive: true })
    await writeFile(file, input.content, "utf8")
    return { path: file, bytes: utf8.encode(input.content).byteLength }
  },
}

export const BUILT_IN_TOOL_NAMES = ["fs.read", "fs.write", "git.status", "git.diff", "git.branch", "git.commit"] as const

export function builtInTools() {
  return [fsReadTool, fsWriteTool, gitStatusTool, gitDiffTool, gitBranchTool, gitCommitTool]
}
