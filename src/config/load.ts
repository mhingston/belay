import { readFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { fail } from "../errors.js"
import { resolveSandboxConfig, sandboxConfigInputSchema } from "../sandbox/index.js"
import type { McpServerConfig } from "../mcp/adapter.js"
import type { WorkspaceModelConfig } from "../models/workspace.js"
import type { PermissionRule, PermissionRuleset, RedactPattern, RetryPolicy, RunLimits, RunOptions } from "../types.js"

const PROJECT_CONFIG_FILE = "belay.config.json"

const positiveInteger = z.number().int().positive()

const permissionRule = z.object({
  permission: z.string().min(1),
  pattern: z.string().min(1),
  action: z.enum(["allow", "ask", "deny"]),
})

const redactPatternSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("literal"),
    value: z.string().min(1),
    replacement: z.string().optional(),
  }),
  z.object({
    kind: z.literal("regex"),
    pattern: z.string().min(1),
    flags: z.string().optional(),
    replacement: z.string().optional(),
  }),
])

const mcpServerConfigSchema = z
  .object({
    name: z.string().min(1),
    transport: z.literal("stdio"),
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    env: z.record(z.string(), z.string()).optional(),
    allowedTools: z.array(z.string().min(1)).optional(),
    namespace: z.union([z.boolean(), z.string()]).optional(),
    requestTimeoutMs: positiveInteger.optional(),
  })
  .strict()

const projectConfigSchema = z
  .object({
    agentsDir: z.string().min(1).optional(),
    skillsDir: z.string().min(1).optional(),
    workflowsDir: z.string().min(1).optional(),
    pluginsDir: z.string().min(1).optional(),
    tracesDir: z.string().min(1).optional(),
    persistSession: z.boolean().optional(),
    permissionRules: z.array(permissionRule).optional(),
    permissionTimeoutMs: positiveInteger.optional(),
    runLimits: z
      .object({
        maxTurns: positiveInteger.optional(),
        maxToolCalls: positiveInteger.optional(),
        maxRuntimeMs: positiveInteger.optional(),
      })
      .strict()
      .optional(),
    loadWorkspaceInstructions: z.boolean().optional(),
    maxInputTokens: positiveInteger.optional(),
    sandbox: sandboxConfigInputSchema.optional(),
    pluginsEnabled: z.boolean().optional(),
    secretPatterns: z.array(redactPatternSchema).optional(),
    mcpServers: z.array(mcpServerConfigSchema).optional(),
    models: z
      .record(
        z.string().min(1),
        z
          .object({
            provider: z.string().min(1),
            package: z.string().min(1),
            export: z.string().min(1).optional(),
            modelId: z.string().min(1),
            maxInputTokens: positiveInteger,
            charsPerToken: z.number().positive().optional(),
            toolCalls: z.boolean().optional(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict()

const resolvedConfigSchema = z.object({
  agentsDir: z.string().min(1),
  skillsDir: z.string().min(1),
  workflowsDir: z.string().min(1),
  pluginsDir: z.string().min(1),
  tracesDir: z.string().min(1),
  persistSession: z.boolean(),
  permissionRules: z.array(permissionRule),
  permissionTimeoutMs: positiveInteger,
  runLimits: z.object({
    maxTurns: positiveInteger,
    maxToolCalls: positiveInteger,
    maxRuntimeMs: positiveInteger,
  }),
  retryPolicy: z.object({
    enabled: z.boolean(),
    maxAttempts: positiveInteger,
    initialDelayMs: positiveInteger,
    backoffFactor: z.number().positive(),
    maxDelayMs: positiveInteger,
  }),
  loadWorkspaceInstructions: z.boolean(),
  maxInputTokens: positiveInteger.optional(),
  sandbox: z.union([
    z.object({ kind: z.literal("host") }).strict(),
    z
      .object({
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
      })
      .strict(),
  ]),
})

export interface ProjectConfig {
  agentsDir?: string
  skillsDir?: string
  workflowsDir?: string
  pluginsDir?: string
  tracesDir?: string
  persistSession?: boolean
  permissionRules?: PermissionRuleset
  permissionTimeoutMs?: number
  runLimits?: Partial<RunLimits>
  loadWorkspaceInstructions?: boolean
  maxInputTokens?: number
  sandbox?: RunOptions["sandbox"]
  pluginsEnabled?: boolean
  secretPatterns?: RedactPattern[]
  mcpServers?: McpServerConfig[]
  models?: Record<string, WorkspaceModelConfig>
}

export interface LoadedProjectConfig {
  path: string | null
  config: ProjectConfig
}

export interface ResolvedConfig {
  agentsDir: string
  skillsDir: string
  workflowsDir: string
  pluginsDir: string
  tracesDir: string
  persistSession: boolean
  pluginsEnabled: boolean
  permissionRules: PermissionRuleset
  permissionTimeoutMs: number
  runLimits: RunLimits
  retryPolicy: RetryPolicy
  loadWorkspaceInstructions: boolean
  maxInputTokens?: number
  projectConfigPath: string | null
  sandbox: ReturnType<typeof resolveSandboxConfig>
  secretPatterns: RedactPattern[]
  mcpServers: McpServerConfig[]
}

function formatIssues(issues: z.ZodIssue[]) {
  return issues.map((issue) => ({
    path: issue.path.length ? issue.path.join(".") : "$",
    message: issue.message,
  }))
}

function dedupeRules(rules: PermissionRule[]) {
  const seen = new Set<string>()
  const merged: PermissionRule[] = []
  for (const rule of rules) {
    const key = JSON.stringify(rule)
    if (seen.has(key)) continue
    seen.add(key)
    merged.push(rule)
  }
  return merged
}

function resolveConfigPath(root: string, input: string | undefined) {
  if (!input) return undefined
  return path.isAbsolute(input) ? input : path.resolve(root, input)
}

function mergeRunLimits(...inputs: Array<Partial<RunLimits> | undefined>): RunLimits {
  const merged = inputs.reduce<Partial<RunLimits>>((current, value) => ({ ...current, ...(value ?? {}) }), {})
  return {
    maxTurns: merged.maxTurns ?? 8,
    maxToolCalls: merged.maxToolCalls ?? 16,
    maxRuntimeMs: merged.maxRuntimeMs ?? 30_000,
  }
}

export async function loadProjectConfig(startDirectory: string): Promise<LoadedProjectConfig> {
  let current = path.resolve(startDirectory)
  while (true) {
    const file = path.join(current, PROJECT_CONFIG_FILE)
    try {
      const raw = await readFile(file, "utf8")
      let parsedJson: unknown
      try {
        parsedJson = JSON.parse(raw)
      } catch (error) {
        fail("config.invalid", `Invalid JSON in ${PROJECT_CONFIG_FILE}`, "config", false, {
          source: "project",
          path: file,
          error: error instanceof Error ? error.message : String(error),
        })
      }
      const parsed = projectConfigSchema.safeParse(parsedJson)
      if (!parsed.success) {
        fail("config.invalid", `Invalid project config at ${file}`, "config", false, {
          source: "project",
          path: file,
          issues: formatIssues(parsed.error.issues),
        })
      }
      return {
        path: file,
        config: {
          ...parsed.data,
          agentsDir: resolveConfigPath(current, parsed.data.agentsDir),
          skillsDir: resolveConfigPath(current, parsed.data.skillsDir),
          workflowsDir: resolveConfigPath(current, parsed.data.workflowsDir),
          pluginsDir: resolveConfigPath(current, parsed.data.pluginsDir),
          tracesDir: resolveConfigPath(current, parsed.data.tracesDir),
        },
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return { path: null, config: {} }
}

export function resolveConfig(input: {
  cwd: string
  source: string
  invocation: {
    runLimits?: Partial<RunLimits>
    loadWorkspaceInstructions?: boolean
    maxInputTokens?: number
  }
  options: RunOptions
  project: LoadedProjectConfig
}): ResolvedConfig {
  const defaults = {
    agentsDir: path.join(input.cwd, "agents"),
    skillsDir: path.join(input.cwd, "skills"),
    workflowsDir: path.join(input.cwd, "workflows"),
    pluginsDir: path.join(input.cwd, "plugins"),
    tracesDir: input.cwd,
    persistSession: false,
    permissionRules: [] as PermissionRule[],
    permissionTimeoutMs: 50,
    runLimits: mergeRunLimits(undefined),
    retryPolicy: {
      enabled: true,
      maxAttempts: 4,
      initialDelayMs: 2_000,
      backoffFactor: 2,
      maxDelayMs: 30_000,
    } satisfies RetryPolicy,
    loadWorkspaceInstructions: input.source === "manual",
    maxInputTokens: undefined as number | undefined,
    sandbox: resolveSandboxConfig(input.cwd, undefined, undefined),
    pluginsEnabled: false,
  }

  const merged: ResolvedConfig = {
    agentsDir: input.options.agentsDir ?? input.project.config.agentsDir ?? defaults.agentsDir,
    skillsDir: input.options.skillsDir ?? input.project.config.skillsDir ?? defaults.skillsDir,
    workflowsDir: input.options.workflowsDir ?? input.project.config.workflowsDir ?? defaults.workflowsDir,
    pluginsDir: input.options.pluginsDir ?? input.project.config.pluginsDir ?? defaults.pluginsDir,
    tracesDir: input.options.tracesDir ?? input.project.config.tracesDir ?? defaults.tracesDir,
    persistSession: input.options.persistSession ?? input.project.config.persistSession ?? defaults.persistSession,
    permissionRules: dedupeRules([
      ...defaults.permissionRules,
      ...(input.project.config.permissionRules ?? []),
      ...(input.options.permissionRules ?? []),
    ]),
    permissionTimeoutMs:
      input.options.permissionTimeoutMs ?? input.project.config.permissionTimeoutMs ?? defaults.permissionTimeoutMs,
    runLimits: mergeRunLimits(defaults.runLimits, input.project.config.runLimits, input.options.runLimits, input.invocation.runLimits),
    retryPolicy: defaults.retryPolicy,
    loadWorkspaceInstructions:
      input.invocation.loadWorkspaceInstructions ??
      input.options.loadWorkspaceInstructions ??
      input.project.config.loadWorkspaceInstructions ??
      defaults.loadWorkspaceInstructions,
    maxInputTokens: input.invocation.maxInputTokens ?? input.options.maxInputTokens ?? input.project.config.maxInputTokens,
    projectConfigPath: input.project.path,
    sandbox: resolveSandboxConfig(input.cwd, input.project.config.sandbox, input.options.sandbox),
    pluginsEnabled: input.options.pluginsEnabled ?? input.project.config.pluginsEnabled ?? defaults.pluginsEnabled,
    secretPatterns: [
      ...(input.project.config.secretPatterns ?? []),
      ...(input.options.secretPatterns ?? []),
    ],
    mcpServers: input.project.config.mcpServers ?? [],
  }

  const parsed = resolvedConfigSchema.safeParse(merged)
  if (!parsed.success) {
    fail("config.invalid", "Invalid invocation config", "config", false, {
      source: "invocation",
      issues: formatIssues(parsed.error.issues),
      projectConfigPath: input.project.path,
    })
  }

  return merged
}
