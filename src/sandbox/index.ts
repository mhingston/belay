import path from "node:path"
import { z } from "zod"
import type { DenoSandboxPermissions, ResolvedSandboxConfig, SandboxConfigInput, ToolSandbox } from "../types.js"
import { createDenoSandbox, createHostSandbox } from "./default.js"

const sandboxPermissionsInputSchema = z
  .object({
    read: z.boolean().optional(),
    write: z.boolean().optional(),
    net: z.boolean().optional(),
    env: z.boolean().optional(),
    run: z.boolean().optional(),
  })
  .strict()

export const sandboxConfigInputSchema = z
  .object({
    kind: z.enum(["host", "deno"]).optional(),
    deno: z
      .object({
        cwd: z.string().min(1).optional(),
        permissions: sandboxPermissionsInputSchema.optional(),
      })
      .strict()
      .optional(),
  })
  .strict()

const resolvedSandboxSchema = z.union([
  z.object({
    kind: z.literal("host"),
  }),
  z.object({
    kind: z.literal("deno"),
    deno: z
      .object({
        cwd: z.string().min(1),
        permissions: z
          .object({
            read: z.boolean(),
            write: z.boolean(),
            net: z.boolean(),
            env: z.boolean(),
            run: z.boolean(),
          })
          .strict(),
      })
      .strict(),
  }),
])

function resolveConfigPath(root: string, input: string | undefined) {
  if (!input) return undefined
  return path.isAbsolute(input) ? input : path.resolve(root, input)
}

function mergePermissions(
  project: SandboxConfigInput["deno"] | undefined,
  options: SandboxConfigInput["deno"] | undefined,
): DenoSandboxPermissions {
  return {
    read: options?.permissions?.read ?? project?.permissions?.read ?? true,
    write: options?.permissions?.write ?? project?.permissions?.write ?? true,
    net: options?.permissions?.net ?? project?.permissions?.net ?? false,
    env: options?.permissions?.env ?? project?.permissions?.env ?? false,
    run: options?.permissions?.run ?? project?.permissions?.run ?? false,
  }
}

export function resolveSandboxConfig(
  cwd: string,
  project: SandboxConfigInput | undefined,
  options: SandboxConfigInput | undefined,
): ResolvedSandboxConfig {
  const kind = options?.kind ?? project?.kind ?? "host"
  if (kind === "host") {
    return { kind: "host" }
  }

  const deno = {
    cwd: resolveConfigPath(cwd, options?.deno?.cwd ?? project?.deno?.cwd) ?? cwd,
    permissions: mergePermissions(project?.deno, options?.deno),
  } satisfies Extract<ResolvedSandboxConfig, { kind: "deno" }>["deno"]

  return resolvedSandboxSchema.parse({
    kind,
    deno,
  }) as ResolvedSandboxConfig
}

export function createToolSandbox(config: ResolvedSandboxConfig): ToolSandbox {
  return config.kind === "deno" ? createDenoSandbox(config) : createHostSandbox(config)
}

