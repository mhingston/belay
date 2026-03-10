import type { LanguageModel } from "ai"
import type { ZodType } from "zod"
import type { RedactPattern } from "./secrets/redact.js"

export type { RedactPattern }

export interface Agent {
  name: string
  model: string
  prompt: string
  tools: string[]
  skills: string[]
  mode?: "primary" | "subagent" | "all"
  hidden?: boolean
  permission?: PermissionRuleset
}

export interface ToolExecutionContext {
  runId: string
  workingDirectory: string
  sandboxWorkingDirectory?: string
  allowedRoots: string[]
  abortSignal: AbortSignal
  toolCallId?: string
}

export interface Tool {
  name: string
  description: string
  parameters: ZodType
  validateArgs?(args: unknown): { ok: true; value: unknown } | { ok: false; error: string }
  idempotent?: boolean
  execute(args: unknown, ctx: ToolExecutionContext): Promise<unknown>
  toPermissionRequest?(args: unknown, ctx: ToolExecutionContext): Promise<PermissionRequest>
  overridesBuiltInTool?: boolean
}

export interface DenoSandboxPermissions {
  read: boolean
  write: boolean
  net: boolean
  env: boolean
  run: boolean
}

export interface SandboxConfigInput {
  kind?: "host" | "deno"
  deno?: {
    cwd?: string
    permissions?: Partial<DenoSandboxPermissions>
  }
}

export type ResolvedSandboxConfig =
  | { kind: "host" }
  | {
      kind: "deno"
      deno: {
        cwd: string
        permissions: DenoSandboxPermissions
      }
    }

export interface SandboxExecutionCall {
  tool: Tool
  args: unknown
  ctx: ToolExecutionContext
  toolCallId: string
  config: ResolvedSandboxConfig
}

export interface ToolSandbox {
  kind: ResolvedSandboxConfig["kind"]
  config: ResolvedSandboxConfig
  execute(call: SandboxExecutionCall): Promise<unknown>
}

export interface HookInvocation {
  sessionId: string
}

export interface Hooks {
  onSessionStart?: (
    input: { source: string; agent?: string; metadata?: Record<string, unknown> },
    invocation: HookInvocation,
  ) => Promise<{ systemAppend?: string } | null>
  onUserPromptSubmitted?: (
    input: { prompt: string },
    invocation: HookInvocation,
  ) => Promise<{ prompt?: string } | null>
  onPreToolUse?: (
    input: { tool: string; args: unknown; permissionRequest: PermissionRequest },
    invocation: HookInvocation,
  ) => Promise<{ permissionDecision?: PermissionDecision; args?: unknown } | null>
  onPostToolUse?: (
    input: { tool: string; args: unknown; result: unknown },
    invocation: HookInvocation,
  ) => Promise<{ result?: unknown } | null>
  onSessionEnd?: (
    input: { ok: boolean; summary?: string },
    invocation: HookInvocation,
  ) => Promise<void>
  onErrorOccurred?: (
    input: { error: unknown; phase: "llm" | "tool" | "system" | "user-input"; recoverable: boolean },
    invocation: HookInvocation,
  ) => Promise<{ handling?: "retry" | "skip" | "abort" } | void>
}

export interface Plugin {
  name: string
  requires?: {
    core?: string
  }
  tools?: Tool[]
  hooks?: Partial<Hooks>
  events?: Array<(event: RunEvent) => void | Promise<void>>
}

export type SessionHistoryEntry =
  | { kind: "assistant"; content: string }
  | { kind: "assistant-tool-calls"; calls: ToolCall[] }
  | { kind: "tool"; callId: string; name: string; result: unknown }

export interface PersistedSession {
  id: string
  createdAt: string
  updatedAt: string
  kind?: "agent"
  agent?: string
  model?: string
  /** Set by /model to override the agent's default model for subsequent turns. */
  modelOverride?: string
  workingDirectory?: string
  allowedRoots?: string[]
  loadWorkspaceInstructions?: boolean
  maxInputTokens?: number
  history: SessionHistoryEntry[]
  messages: PromptMessage[]
  permissionCache?: Array<{ key: string; decision: PermissionDecision }>
}

export interface Skill {
  name: string
  description: string
  prompt: string
  parameters?: ZodType
  outputs?: ZodType
}

export interface WorkflowStep {
  id: string
  agent: string
  input?: string
  metadata?: Record<string, unknown>
}

export interface Workflow {
  name: string
  description?: string
  steps: WorkflowStep[]
}

export interface RunEvent<T = unknown> {
  id: string
  timestamp: string
  parentId: string | null
  type: string
  data: T
  ephemeral?: boolean
  telemetry?: {
    interactionId?: string
    model?: string
    provider?: string
    tokenUsage?: { input: number; output: number }
    costUsd?: number
    latencyMs?: number
  }
}

export interface PermissionRequest {
  kind: "shell" | "write" | "read" | "network" | "custom-tool"
  tool: string
  args?: unknown
  sessionId: string
  toolCallId?: string
  pattern?: string | string[]
  reason?: string
}

export type PermissionDecision =
  | { kind: "approved"; scope?: "once" | "session" }
  | { kind: "denied-interactively-by-user"; reason?: string }
  | { kind: "denied-no-approval-rule"; reason?: string }

export type PermissionAction = "allow" | "ask" | "deny"

export interface PermissionRule {
  permission: string
  pattern: string
  action: PermissionAction
}

export type PermissionRuleset = PermissionRule[]

export interface PermissionCache {
  get(request: PermissionRequest): PermissionDecision | undefined
  set(request: PermissionRequest, decision: PermissionDecision): void
}

export type RuntimeErrorCode =
  | "context.overflow"
  | "command.failed"
  | "permission.denied"
  | "permission.timeout"
  | "tool.not_allowed"
  | "tool.validation_failed"
  | "tool.execution_failed"
  | "llm.provider_error"
  | "run.limit_exceeded"
  | "run.cancelled"
  | "config.invalid"
  | "plugin.incompatible"

export interface RuntimeError {
  code: RuntimeErrorCode
  message: string
  phase: "config" | "prompt" | "llm" | "tool" | "permission" | "system"
  retryable: boolean
  details?: Record<string, unknown>
}

export interface RetryPolicy {
  enabled: boolean
  maxAttempts: number
  initialDelayMs: number
  backoffFactor: number
  maxDelayMs: number
}

export interface RunLimits {
  maxTurns: number
  maxToolCalls: number
  maxRuntimeMs: number
}

export interface GatewayInvocation {
  source: string
  input: string
  agent?: string
  workingDirectory?: string
  allowedRoots?: string[]
  runLimits?: Partial<RunLimits>
  metadata?: Record<string, unknown>
  abortSignal?: AbortSignal
  maxInputTokens?: number
  loadWorkspaceInstructions?: boolean
}

export interface WorkflowInvocation {
  source: string
  workflow: string
  input: string
  workingDirectory?: string
  allowedRoots?: string[]
  runLimits?: Partial<RunLimits>
  metadata?: Record<string, unknown>
  abortSignal?: AbortSignal
  maxInputTokens?: number
  loadWorkspaceInstructions?: boolean
}

export interface RunResult {
  runId: string
  ok: boolean
  output?: string
  error?: RuntimeError
}

export interface RunHandle {
  runId: string
  events: AsyncIterable<RunEvent>
  result: Promise<RunResult>
  cancel(): Promise<void>
}

export interface ToolCall {
  id: string
  name: string
  args: unknown
}

export interface PromptMessage {
  role: "system" | "user" | "assistant" | "tool"
  content: string
  toolCallId?: string
  toolName?: string
  toolCalls?: ToolCall[]
  toolResult?: unknown
}

export interface ModelResponse {
  outputText?: string
  toolCalls?: ToolCall[]
  telemetry?: RunEvent["telemetry"]
}

export interface ModelRequest {
  runId: string
  messages: PromptMessage[]
  tools: Array<{ name: string; description: string; inputSchema: unknown }>
  abortSignal: AbortSignal
  metadata?: Record<string, unknown>
}

export interface ModelDefinition {
  id: string
  provider: string
  capabilities: { toolCalls: boolean }
  maxInputTokens?: number
  countTokens?: (messages: PromptMessage[]) => number
  sdkModel: LanguageModel
}

export interface RunOptions {
  agentsDir?: string
  skillsDir?: string
  workflowsDir?: string
  pluginsDir?: string
  tracesDir?: string
  persistSession?: boolean
  models?: Record<string, ModelDefinition>
  permissionRules?: PermissionRuleset
  permissionHandler?: PermissionHandler
  permissionCache?: PermissionCache
  permissionTimeoutMs?: number
  runLimits?: Partial<RunLimits>
  loadWorkspaceInstructions?: boolean
  maxInputTokens?: number
  sandbox?: SandboxConfigInput
  toolSandbox?: ToolSandbox
  pluginsEnabled?: boolean
  plugins?: Plugin[]
  allowedToolNames?: string[]
  resumeSession?: PersistedSession
  /** Patterns used to scrub secrets from tool output before it enters session history. */
  secretPatterns?: RedactPattern[]
}

export type PermissionHandler = (
  request: PermissionRequest,
  ctx: { sessionId: string; agent?: string }
) => Promise<PermissionDecision>
