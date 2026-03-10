import { access, readFile, realpath } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { loadAgent } from "../agents/load.js"
import { executeSlashCommand, parseSlashCommand } from "../commands/slash.js"
import { loadProjectConfig, resolveConfig } from "../config/load.js"
import { EventBus } from "../events/bus.js"
import { createTraceWriter } from "../events/trace.js"
import { fail, isAbortError, toProviderRuntimeError, toRuntimeError } from "../errors.js"
import { completeWithVercelModel } from "../models/vercel.js"
import { loadWorkspaceModels } from "../models/workspace.js"
import { SessionPermissionCache } from "../permissions/cache.js"
import { resolvePermission } from "../permissions/index.js"
import { attachPluginSubscribers, createRuntimeEvent, invokePluginHook } from "../plugins/runtime.js"
import { withRetry } from "../retry.js"
import { createToolSandbox } from "../sandbox/index.js"
import { createScriptedModel } from "../models/scripted.js"
import { loadPlugins } from "../plugins/load.js"
import { branchSession, compactSession, persistManagedSessionSnapshot, persistSessionSnapshot } from "../session/store.js"
import { loadSkills } from "../skills/load.js"
import { builtInTools } from "../tools/fs.js"
import { createRedactor } from "../secrets/redact.js"
import type {
  Agent,
  GatewayInvocation,
  PersistedSession,
  PermissionDecision,
  Skill,
  ModelDefinition,
  ModelResponse,
  PermissionCache,
  PromptMessage,
  RunEvent,
  RunHandle,
  RunLimits,
  RunOptions,
  RunResult,
  ToolCall,
  Tool,
} from "../types.js"
import { canonicalRoots } from "../utils/path.js"

const CORE_INSTRUCTIONS = [
  "You are Belay Stage 1A.",
  "Follow the provided instructions in deterministic order.",
  "Use only the listed tools.",
  "When multiple tool calls are needed, expect them to run serially.",
].join("\n")

const TOOL_RESULT_PREVIEW = 400

function createEvent(type: string, data: unknown, parentId: string | null = null, ephemeral = false): RunEvent {
  return createRuntimeEvent(type, data, parentId, ephemeral)
}

function toolRegistry(extraTools: Tool[] = []) {
  const registry = new Map<string, Tool>()
  for (const tool of [...builtInTools(), ...extraTools]) {
    const current = registry.get(tool.name)
    if (current && !tool.overridesBuiltInTool) {
      fail("config.invalid", `Tool collision for ${tool.name}`, "config", false, { tool: tool.name })
    }
    registry.set(tool.name, tool)
  }
  return registry
}

function restoreHistory(session: PersistedSession | undefined) {
  return [...(session?.history ?? [])]
}

function summarizePermissionCache(session: PersistedSession | undefined) {
  const entries = session?.permissionCache ?? []
  const approved = entries.filter((entry) => entry.decision.kind === "approved").length
  const denied = entries.length - approved
  return `${entries.length} entries${entries.length ? ` (approved: ${approved}, denied: ${denied})` : ""}`
}

function formatSessionMetadata(input: {
  session?: PersistedSession
  agent?: string
  workingDirectory: string
  allowedRoots: string[]
}) {
  const session = input.session
  const effectiveModel = session?.modelOverride ?? session?.model ?? "(not resolved yet)"
  const modelDisplay =
    session?.modelOverride && session.model && session.modelOverride !== session.model
      ? `${session.modelOverride} (overrides agent default: ${session.model})`
      : effectiveModel
  return [
    `Session: ${session?.id ?? "(not yet persisted)"}`,
    `agent: ${session?.agent ?? input.agent ?? "(unset)"}`,
    `model: ${modelDisplay}`,
    `cwd: ${session?.workingDirectory ?? input.workingDirectory}`,
    `allowed roots: ${input.allowedRoots.length ? input.allowedRoots.join(", ") : "(none)"}`,
    `history entries: ${session?.history.length ?? 0}`,
    `message count: ${session?.messages.length ?? 0}`,
    `permission cache: ${summarizePermissionCache(session)}`,
  ].join("\n")
}

function requirePersistedSession(session: PersistedSession | undefined, action: "fork" | "compact" | "model-switch") {
  if (session) return session
  fail("command.failed", `No active persisted session to ${action}`, "system", false)
}

function resolveForkIndex(session: PersistedSession, requestedIndex: number | undefined) {
  const fallbackIndex = session.history.length - 1
  const index = requestedIndex ?? fallbackIndex
  if (!Number.isInteger(index) || index < -1 || index >= session.history.length) {
    fail("command.failed", `History index out of range: ${index}`, "system", false, {
      historyLength: session.history.length,
      allowedRange: session.history.length ? `-1..${session.history.length - 1}` : "-1",
    })
  }
  return index
}

async function exists(file: string) {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}

async function resolveWorkspaceInstructions(
  enabled: boolean,
  workingDirectory: string,
  allowedRoots: string[],
) {
  if (!enabled) {
    return {
      enabled,
      path: null as string | null,
      paths: [] as string[],
      content: null as string | null,
      reason: "disabled",
    }
  }
  const resolved: Array<{ path: string; content: string }> = []
  let current = workingDirectory
  while (true) {
    const candidate = path.join(current, "AGENTS.md")
    if (await exists(candidate)) {
      const real = await realpath(candidate)
      const allowed = allowedRoots.some((root) => real === root || real.startsWith(`${root}${path.sep}`))
      if (allowed) {
        resolved.push({ path: real, content: await readFile(candidate, "utf8") })
      }
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  if (!resolved.length) {
    return {
      enabled,
      path: null as string | null,
      paths: [] as string[],
      content: null as string | null,
      reason: "absent",
    }
  }
  const ordered = resolved.reverse()
  return {
    enabled,
    path: ordered.at(-1)?.path ?? null,
    paths: ordered.map((entry) => entry.path),
    content:
      ordered.length === 1
        ? ordered[0].content
        : ordered.map((entry) => `Instructions from ${entry.path}:\n${entry.content}`).join("\n\n"),
    reason: ordered.length === 1 ? "resolved" : "merged",
  }
}

function renderToolResult(entry: { callId: string; name: string; result: unknown }, compact: boolean) {
  const payload = JSON.stringify({
    toolCallId: entry.callId,
    tool: entry.name,
    result: entry.result,
  })
  if (!compact || payload.length <= TOOL_RESULT_PREVIEW) return payload
  return `${payload.slice(0, TOOL_RESULT_PREVIEW)}…[truncated ${payload.length - TOOL_RESULT_PREVIEW} chars]`
}

function buildMessages(input: {
  agentPrompt: string
  skills: Array<Skill & { path?: string }>
  userInput: string
  metadata?: Record<string, unknown>
  workspace: { enabled: boolean; path: string | null; paths: string[]; content: string | null; reason: string }
  history: Array<
    | { kind: "assistant"; content: string }
    | { kind: "assistant-tool-calls"; calls: ToolCall[] }
    | { kind: "tool"; callId: string; name: string; result: unknown }
  >
  maxInputTokens: number
  countTokens: (messages: PromptMessage[]) => number
}) {
  const systemParts = [
    CORE_INSTRUCTIONS,
    input.workspace.content
      ? input.workspace.paths.length > 1
        ? `Workspace instructions:\n${input.workspace.content}`
        : `Workspace instructions (${input.workspace.path}):\n${input.workspace.content}`
      : "",
    `Agent prompt:\n${input.agentPrompt}`,
    ...input.skills.map((skill) => `Skill instructions (${skill.name}):\n${skill.prompt}`),
    input.metadata ? `Invocation metadata:\n${JSON.stringify(input.metadata, null, 2)}` : "",
  ].filter(Boolean)

  const systemMessage: PromptMessage = { role: "system", content: systemParts.join("\n\n") }
  const userMessage: PromptMessage = { role: "user", content: input.userInput }

  const rawMessages = [
    systemMessage,
    ...input.history.map((entry) =>
      entry.kind === "assistant"
        ? ({ role: "assistant", content: entry.content } satisfies PromptMessage)
        : entry.kind === "assistant-tool-calls"
          ? ({
              role: "assistant",
              content: `Tool calls: ${entry.calls.map((call) => `${call.name}#${call.id}`).join(", ")}`,
              toolCalls: entry.calls,
            } satisfies PromptMessage)
        : ({
            role: "tool",
            content: renderToolResult(entry, false),
            toolCallId: entry.callId,
            toolName: entry.name,
            toolResult: entry.result,
          } satisfies PromptMessage),
    ),
    userMessage,
  ]

  const compactMessages = [
    systemMessage,
    ...input.history.map((entry) =>
      entry.kind === "assistant"
        ? ({ role: "assistant", content: entry.content } satisfies PromptMessage)
        : entry.kind === "assistant-tool-calls"
          ? ({
              role: "assistant",
              content: `Tool calls: ${entry.calls.map((call) => `${call.name}#${call.id}`).join(", ")}`,
              toolCalls: entry.calls,
            } satisfies PromptMessage)
        : ({
            role: "tool",
            content: renderToolResult(entry, true),
            toolCallId: entry.callId,
            toolName: entry.name,
            toolResult: entry.result,
          } satisfies PromptMessage),
    ),
    userMessage,
  ]

  const usable = Math.floor(input.maxInputTokens * 0.7)
  const rawTokens = input.countTokens(rawMessages)
  const compactTokens = input.countTokens(compactMessages)
  if (compactTokens > usable) {
    fail("context.overflow", `Prompt requires ${compactTokens} tokens but budget is ${usable}`, "prompt", false, {
      rawTokens,
      compactTokens,
      usableTokens: usable,
      maxInputTokens: input.maxInputTokens,
    })
  }

  return {
    messages: compactMessages,
    diagnostics: {
      order: [
        "core runtime system instructions",
        "workspace AGENTS.md",
        "agent prompt",
        "agent skills",
        "invocation metadata",
        "user input",
      ],
      workspaceInstructions: {
        enabled: input.workspace.enabled,
        path: input.workspace.path,
        paths: input.workspace.paths,
        reason: input.workspace.reason,
      },
      skillInstructions: input.skills.map((skill) => ({
        name: skill.name,
        description: skill.description,
        path: skill.path ?? null,
      })),
      tokenBudget: {
        maxInputTokens: input.maxInputTokens,
        usableTokens: usable,
        rawTokens,
        compactTokens,
      },
    },
  }
}

function createModels(
  workspaceModels: Record<string, ModelDefinition>,
  runtimeModels?: Record<string, ModelDefinition>,
): Record<string, ModelDefinition> {
  return {
    "scripted.local": createScriptedModel(),
    ...workspaceModels,
    ...(runtimeModels ?? {}),
  }
}

function toolDescriptions(tools: Tool[]) {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.parameters,
  }))
}

function createForwardedSubagentEvent(input: {
  event: RunEvent
  toolCallId: string
  agentName: string
  parentSessionId: string
  subSessionId: string
}): RunEvent {
  return {
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    parentId: null,
    type: `subagent.${input.event.type}`,
    data: {
      toolCallId: input.toolCallId,
      agentName: input.agentName,
      parentSessionId: input.parentSessionId,
      subSessionId: input.subSessionId,
      payload: input.event.data,
    },
    ephemeral: input.event.ephemeral,
    telemetry: input.event.telemetry,
  }
}

function createCallAgentTool(input: {
  sessionId: string
  cwd: string
  roots: string[]
  bus: EventBus
  config: ReturnType<typeof resolveConfig>
  options: RunOptions
  availableToolNames: string[]
  permissionCache: PermissionCache
  toolSandbox: ReturnType<typeof createToolSandbox>
  currentAgent: Agent
}): Tool {
  const argsSchema = z.object({
    agent: z.string().min(1),
    input: z.string(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })

  return {
    name: "call_agent",
    description: "Invoke a configured subagent with the current workspace and permission boundaries",
    parameters: argsSchema,
    idempotent: false,
    validateArgs(args) {
      const parsed = argsSchema.safeParse(args)
      return parsed.success ? { ok: true, value: parsed.data } : { ok: false, error: parsed.error.message }
    },
    async toPermissionRequest(args) {
      const parsed = argsSchema.parse(args)
      return {
        kind: "custom-tool",
        tool: "call_agent",
        args: parsed,
        sessionId: input.sessionId,
        pattern: `agent:${parsed.agent}`,
        reason: `Invoke subagent ${parsed.agent}`,
      }
    },
    async execute(args, ctx) {
      const parsed = argsSchema.parse(args)
      const toolCallId = ctx.toolCallId ?? "subagent_tool_call_missing_id"
      const emitFailed = (error: unknown, subSessionId: string | null = null) => {
        input.bus.emit(createEvent("subagent.failed", {
          toolCallId,
          agentName: parsed.agent,
          parentSessionId: input.sessionId,
          subSessionId,
          error: error instanceof Error ? toRuntimeError(error) : error,
        }))
      }

      let child: RunHandle
      try {
        const target = await loadAgent(input.config.agentsDir, parsed.agent, input.availableToolNames)
        if (!["subagent", "all"].includes(target.mode ?? "primary")) {
          fail("tool.not_allowed", `Agent ${parsed.agent} is not available as a subagent`, "tool", false, {
            agent: parsed.agent,
            mode: target.mode ?? "primary",
          })
        }

        child = runAgent(
          {
            source: "manual",
            agent: parsed.agent,
            input: parsed.input,
            workingDirectory: input.cwd,
            allowedRoots: input.roots,
            metadata: {
              ...(parsed.metadata ?? {}),
              subagent: {
                parentSessionId: input.sessionId,
                toolCallId,
                agentName: parsed.agent,
              },
            },
            abortSignal: ctx.abortSignal,
            maxInputTokens: input.config.maxInputTokens,
            loadWorkspaceInstructions: input.config.loadWorkspaceInstructions,
            runLimits: input.config.runLimits,
          },
           {
             agentsDir: input.config.agentsDir,
             skillsDir: input.config.skillsDir,
             workflowsDir: input.config.workflowsDir,
             pluginsDir: input.config.pluginsDir,
             tracesDir: input.config.tracesDir,
             permissionRules: input.config.permissionRules,
             permissionHandler: input.options.permissionHandler,
             permissionCache: input.permissionCache,
             permissionTimeoutMs: input.config.permissionTimeoutMs,
             runLimits: input.config.runLimits,
             loadWorkspaceInstructions: input.config.loadWorkspaceInstructions,
             maxInputTokens: input.config.maxInputTokens,
             models: input.options.models,
             sandbox: input.config.sandbox,
             toolSandbox: input.toolSandbox,
             persistSession: input.config.persistSession,
             pluginsEnabled: input.config.pluginsEnabled,
             plugins: input.options.plugins,
             allowedToolNames: input.availableToolNames,
           },
         )
      } catch (error) {
        emitFailed(error)
        throw error
      }

      input.bus.emit(createEvent("subagent.started", {
        toolCallId,
        agentName: parsed.agent,
        parentSessionId: input.sessionId,
        subSessionId: child.runId,
      }))

      for await (const event of child.events) {
        input.bus.emit(
          createForwardedSubagentEvent({
            event,
            toolCallId,
            agentName: parsed.agent,
            parentSessionId: input.sessionId,
            subSessionId: child.runId,
          }),
        )
      }

      const childResult = await child.result
      if (!childResult.ok) {
        emitFailed(childResult.error ?? new Error(`Subagent ${parsed.agent} failed`), child.runId)
        if (!childResult.error) {
          fail("tool.execution_failed", `Subagent ${parsed.agent} failed`, "tool", false, {
            agent: parsed.agent,
            parentSessionId: input.sessionId,
            subSessionId: child.runId,
          })
        }
        fail(childResult.error.code, childResult.error.message, childResult.error.phase, childResult.error.retryable, {
          ...(childResult.error.details ?? {}),
          subagent: {
            toolCallId,
            agentName: parsed.agent,
            parentSessionId: input.sessionId,
            subSessionId: child.runId,
          },
        })
      }

      input.bus.emit(createEvent("subagent.completed", {
        toolCallId,
        agentName: parsed.agent,
        parentSessionId: input.sessionId,
        subSessionId: child.runId,
        output: childResult.output ?? "",
      }))

      return {
        agent: parsed.agent,
        runId: child.runId,
        output: childResult.output ?? "",
      }
    },
  }
}

export function runAgent(invocation: GatewayInvocation, options: RunOptions = {}): RunHandle {
  const runId = `run_${crypto.randomUUID()}`
  const sessionId = options.resumeSession?.id ?? runId
  const createdAt = new Date().toISOString()
  const bus = new EventBus()
  const permissionCache = options.permissionCache ?? new SessionPermissionCache()
  const rootsPromise = (async () => {
    if (!invocation.workingDirectory && !invocation.allowedRoots?.length) {
      fail("config.invalid", "workingDirectory or allowedRoots is required", "config")
    }
    const cwd = path.resolve(invocation.workingDirectory ?? invocation.allowedRoots?.[0]!)
    const roots = invocation.allowedRoots?.length ? invocation.allowedRoots : invocation.source === "manual" ? [cwd] : [cwd]
    return { cwd, roots: await canonicalRoots(roots) }
  })()
  const controller = new AbortController()
  let cancelRequested = false
  let trace: Awaited<ReturnType<typeof createTraceWriter>> | undefined
  let loadedPlugins: Awaited<ReturnType<typeof loadPlugins>> = []
  let finalOutcome: { ok: boolean; summary?: string } | undefined
  let shouldPersistSession = false

  const cancel = async () => {
    if (cancelRequested) return
    cancelRequested = true
    bus.emit(createEvent("run.cancel.requested", { runId }))
    controller.abort(new DOMException("Aborted", "AbortError"))
  }

  invocation.abortSignal?.addEventListener("abort", () => {
    void cancel()
  })

  const result = (async (): Promise<RunResult> => {
    let persistedSession: PersistedSession | undefined
    try {
      const { cwd, roots } = await rootsPromise
      const projectConfig = await loadProjectConfig(cwd)
      const config = resolveConfig({
        cwd,
        source: invocation.source,
        invocation,
        options,
        project: projectConfig,
      })
      const toolSandbox = options.toolSandbox ?? createToolSandbox(config.sandbox)
      const sandboxWorkingDirectory = toolSandbox.config.kind === "deno" ? toolSandbox.config.deno.cwd : cwd
      const tracesDir = config.tracesDir
      trace = await createTraceWriter(tracesDir, runId)
      const writer = trace
      bus.on("*", (event) => writer.write(event))
      const plugins = await loadPlugins({
        enabled: config.pluginsEnabled,
        pluginsDir: config.pluginsDir,
        injected: options.plugins,
      })
      loadedPlugins = plugins
      attachPluginSubscribers(bus, plugins)
      const sessionInvocation = { sessionId }
      const sessionStartHooks = await invokePluginHook<{ systemAppend?: string }>({
        plugins,
        bus,
        name: "onSessionStart",
        payload: { source: invocation.source, agent: invocation.agent, metadata: invocation.metadata },
        invocation: sessionInvocation,
      })
      const userPromptHooks = await invokePluginHook<{ prompt?: string }>({
        plugins,
        bus,
        name: "onUserPromptSubmitted",
        payload: { prompt: invocation.input },
        invocation: sessionInvocation,
      })
      const systemAppend = sessionStartHooks.map((entry) => entry.systemAppend).filter(Boolean).join("\n")
      const userInput = userPromptHooks.reduce((current, entry) => entry.prompt ?? current, invocation.input)

      bus.emit(
        createEvent("config.resolved", {
          projectConfigPath: config.projectConfigPath,
          resolved: {
            agentsDir: config.agentsDir,
            skillsDir: config.skillsDir,
            tracesDir: config.tracesDir,
            persistSession: config.persistSession,
            pluginsDir: config.pluginsDir,
            pluginsEnabled: config.pluginsEnabled,
            plugins: plugins.map((plugin) => plugin.name),
            permissionTimeoutMs: config.permissionTimeoutMs,
            permissionRules: config.permissionRules.length,
            runLimits: config.runLimits,
            retryPolicy: config.retryPolicy,
            loadWorkspaceInstructions: config.loadWorkspaceInstructions,
            maxInputTokens: config.maxInputTokens ?? null,
            sandbox: config.sandbox,
          },
        }),
      )
      shouldPersistSession = config.persistSession
      for (const plugin of plugins) {
        bus.emit(createEvent("plugin.loaded", { plugin: plugin.name, path: plugin.path }))
      }

      const limits = config.runLimits
      const startedAt = Date.now()
      const parsedCommand = parseSlashCommand(userInput)
      let registry = toolRegistry(plugins.flatMap((plugin) => plugin.plugin.tools ?? []))
      let allowedToolNames = options.allowedToolNames ?? [...registry.keys(), "call_agent"]

      const workspaceModels = await loadWorkspaceModels(projectConfig.config.models ?? {})
      const allModels = createModels(workspaceModels, options.models)

      if (parsedCommand.kind !== "none") {
        const runStarted = createEvent("run.started", {
          runId,
          source: invocation.source,
          command: parsedCommand.kind === "command" ? parsedCommand.command.name : null,
          allowedRoots: roots,
          limits,
        })
        bus.emit(runStarted)

        if (parsedCommand.kind === "error") {
          const runtime = {
            code: "command.failed" as const,
            message: parsedCommand.message,
            phase: "system" as const,
            retryable: false,
              details: { input: userInput },
          }
          bus.emit(createEvent("command.failed", { command: null, args: [], error: runtime }, runStarted.id))
          fail(runtime.code, runtime.message, runtime.phase, runtime.retryable, runtime.details)
        }

        const commandStarted = createEvent(
          "command.started",
          { command: parsedCommand.command.name, args: parsedCommand.command.args },
          runStarted.id,
        )
        bus.emit(commandStarted)
        try {
          const commandResult = await executeSlashCommand(parsedCommand.command, {
            agentsDir: config.agentsDir,
            pluginsDir: config.pluginsDir,
            skillsDir: config.skillsDir,
            workflowsDir: config.workflowsDir,
            allowedTools: allowedToolNames,
            describeSession: () =>
              formatSessionMetadata({
                session: options.resumeSession,
                agent: invocation.agent,
                workingDirectory: cwd,
                allowedRoots: roots,
              }),
            forkSession: async (afterHistoryIndex) => {
              const currentSession = requirePersistedSession(options.resumeSession, "fork")
              const index = resolveForkIndex(currentSession, afterHistoryIndex)
              const nextSession = branchSession(currentSession, index)
              await persistManagedSessionSnapshot(config.tracesDir, nextSession)
              const retainedEntries = index < 0 ? 0 : index + 1
              return {
                output: [
                  `Forked session: ${currentSession.id} -> ${nextSession.id}`,
                  `retained history: ${retainedEntries}/${currentSession.history.length} entries`,
                  `messages reset: ${currentSession.messages.length} -> ${nextSession.messages.length}`,
                ].join("\n"),
                sessionId: nextSession.id,
              }
            },
            compactSession: async (summary) => {
              const currentSession = requirePersistedSession(options.resumeSession, "compact")
              const nextSession = compactSession(currentSession, summary)
              await persistManagedSessionSnapshot(config.tracesDir, nextSession)
              return {
                output: [
                  `Compacted session: ${nextSession.id}`,
                  `history: ${currentSession.history.length} -> ${nextSession.history.length} entry`,
                  `messages reset: ${currentSession.messages.length} -> ${nextSession.messages.length}`,
                ].join("\n"),
                sessionId: nextSession.id,
              }
            },
            listModels: () => Object.keys(allModels).sort(),
            getActiveModel: () =>
              options.resumeSession?.modelOverride ??
              options.resumeSession?.model ??
              "(agent default, not yet resolved)",
            switchModel: async (modelId) => {
              const currentSession = requirePersistedSession(options.resumeSession, "model-switch")
              if (!allModels[modelId]) {
                fail("command.failed", `Unknown model "${modelId}". Available: ${Object.keys(allModels).sort().join(", ")}`, "system", false, {
                  model: modelId,
                  available: Object.keys(allModels).sort(),
                })
              }
              const previous = currentSession.modelOverride ?? currentSession.model ?? "(unknown)"
              const nextSession: PersistedSession = { ...currentSession, modelOverride: modelId, updatedAt: new Date().toISOString() }
              await persistManagedSessionSnapshot(config.tracesDir, nextSession)
              return {
                output: [`Model: ${previous} → ${modelId}`, `Session: ${nextSession.id}`].join("\n"),
                sessionId: nextSession.id,
              }
            },
          })
          finalOutcome = { ok: true, summary: commandResult.output }
          bus.emit(
            createEvent(
              "command.completed",
              {
                command: parsedCommand.command.name,
                args: parsedCommand.command.args,
                output: commandResult.output,
                sessionId: commandResult.sessionId ?? null,
              },
              commandStarted.id,
            ),
          )
          bus.emit(createEvent("run.finished", { runId, ok: true, output: commandResult.output }, runStarted.id))
          return { runId, ok: true, output: commandResult.output }
        } catch (error) {
          const runtime = toRuntimeError(error)
          bus.emit(
            createEvent(
              "command.failed",
              { command: parsedCommand.command.name, args: parsedCommand.command.args, error: runtime },
              commandStarted.id,
            ),
          )
          throw error
        }
      }

      const agent = await loadAgent(config.agentsDir, invocation.agent ?? "coding", allowedToolNames)
      if (!options.allowedToolNames || options.allowedToolNames.includes("call_agent")) {
        registry = toolRegistry([
          ...plugins.flatMap((plugin) => plugin.plugin.tools ?? []),
           createCallAgentTool({
             sessionId,
             cwd,
             roots,
             bus,
             config,
             options,
             availableToolNames: allowedToolNames,
             permissionCache,
             toolSandbox,
             currentAgent: agent,
           }),
        ])
        allowedToolNames = options.allowedToolNames ?? [...registry.keys()]
      }
      const skills = await loadSkills(config.skillsDir, agent.skills)
      const effectiveModelId = options.resumeSession?.modelOverride ?? agent.model
      const model = allModels[effectiveModelId]
      if (!model) fail("config.invalid", `Unknown model ${effectiveModelId}`, "config", false, { model: effectiveModelId })
      if (!model.capabilities.toolCalls) {
        fail("config.invalid", `Model ${effectiveModelId} does not support tool calls`, "config", false, { model: effectiveModelId })
      }
      const maxInputTokens = config.maxInputTokens ?? model.maxInputTokens
      if (!maxInputTokens) fail("config.invalid", "maxInputTokens is required", "config")
      if (!model.countTokens) fail("config.invalid", `No token estimator configured for ${effectiveModelId}`, "config")
      const workspace = await resolveWorkspaceInstructions(config.loadWorkspaceInstructions, cwd, roots)

      const tools = agent.tools.map((name) => registry.get(name)).filter(Boolean) as Tool[]
      const redact = createRedactor(config.secretPatterns)
      const history: Array<
        | { kind: "assistant"; content: string }
        | { kind: "assistant-tool-calls"; calls: ToolCall[] }
        | { kind: "tool"; callId: string; name: string; result: unknown }
      > = restoreHistory(options.resumeSession)
      let lastMessages: PromptMessage[] = options.resumeSession?.messages ?? []
      const updatePersistedSession = () => {
        persistedSession = {
          id: sessionId,
          createdAt: options.resumeSession?.createdAt ?? createdAt,
          updatedAt: new Date().toISOString(),
          kind: "agent",
          agent: agent.name,
          model: agent.model,
          modelOverride: options.resumeSession?.modelOverride,
          workingDirectory: cwd,
          allowedRoots: roots,
          loadWorkspaceInstructions: config.loadWorkspaceInstructions,
          maxInputTokens,
          history,
          messages: lastMessages,
          permissionCache:
            permissionCache instanceof SessionPermissionCache ? permissionCache.snapshot() : options.resumeSession?.permissionCache,
        }
      }
      updatePersistedSession()
      let turns = 0
      let toolCalls = 0

      const runStarted = createEvent("run.started", {
        runId,
        source: invocation.source,
        agent: agent.name,
        model: effectiveModelId,
        allowedRoots: roots,
        limits,
      })
      bus.emit(runStarted)

      while (true) {
        if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError")
        if (Date.now() - startedAt > limits.maxRuntimeMs) {
          const error = {
            code: "run.limit_exceeded" as const,
            message: "Run exceeded maxRuntimeMs",
            phase: "system" as const,
            retryable: false,
            details: { limits, reason: "maxRuntimeMs" },
          }
          bus.emit(createEvent("run.limit_exceeded", { runId, reason: "maxRuntimeMs", limits }))
          return { runId, ok: false, error }
        }
        if (turns >= limits.maxTurns) {
          const error = {
            code: "run.limit_exceeded" as const,
            message: "Run exceeded maxTurns",
            phase: "system" as const,
            retryable: false,
            details: { limits, reason: "maxTurns" },
          }
          bus.emit(createEvent("run.limit_exceeded", { runId, reason: "maxTurns", limits }))
          return { runId, ok: false, error }
        }

        const prompt = buildMessages({
          agentPrompt: agent.prompt,
          skills,
          userInput,
          metadata: invocation.metadata,
          workspace,
          history,
          maxInputTokens,
          countTokens: model.countTokens,
        })
        if (systemAppend) {
          prompt.messages[0] = {
            ...prompt.messages[0],
            content: `${prompt.messages[0].content}\n\nPlugin session instructions:\n${systemAppend}`,
          }
        }
        lastMessages = prompt.messages
        updatePersistedSession()

        bus.emit(createEvent("prompt.built", prompt.diagnostics))
        const llmCalled = createEvent("llm.called", { model: model.id, provider: model.provider }, null, true)
        bus.emit(llmCalled)
        turns += 1
        const response: ModelResponse = await withRetry({
          signal: controller.signal,
          policy: config.retryPolicy,
          classify: toProviderRuntimeError,
          execute: () =>
            completeWithVercelModel(model, {
              runId,
              messages: prompt.messages,
              tools: toolDescriptions(tools),
              abortSignal: controller.signal,
               metadata: { ...invocation.metadata, runId },
             }),
          onRetry: ({ attempt, nextAttempt, delayMs, strategy, error }) => {
            bus.emit(
              createEvent(
                "retry.waiting",
                {
                  scope: "llm",
                  attempt,
                  nextAttempt,
                  delayMs,
                  strategy,
                  error,
                },
                llmCalled.id,
                true,
              ),
            )
          },
          onRecovered: ({ attempts }) => {
            bus.emit(createEvent("retry.completed", { scope: "llm", attempts }, llmCalled.id, true))
          },
        })
        bus.emit(
          createEvent(
            "llm.response",
            { toolCalls: response.toolCalls?.length ?? 0, outputText: response.outputText },
            llmCalled.id,
            true,
          ),
        )

        if (!response.toolCalls?.length) {
          const output = response.outputText ?? ""
          history.push({ kind: "assistant", content: output })
          updatePersistedSession()
          finalOutcome = { ok: true, summary: output }
          bus.emit(createEvent("run.finished", { runId, ok: true, output }, runStarted.id))
          return { runId, ok: true, output }
        }

        history.push({ kind: "assistant-tool-calls", calls: response.toolCalls })

        for (const call of response.toolCalls) {
          if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError")
          if (toolCalls >= limits.maxToolCalls) {
            const error = {
              code: "run.limit_exceeded" as const,
              message: "Run exceeded maxToolCalls",
              phase: "system" as const,
              retryable: false,
              details: { limits, reason: "maxToolCalls" },
            }
            bus.emit(createEvent("run.limit_exceeded", { runId, reason: "maxToolCalls", limits }))
            return { runId, ok: false, error }
          }

          const tool = registry.get(call.name)
          if (!tool || !agent.tools.includes(call.name)) {
            fail("tool.not_allowed", `Tool not allowed: ${call.name}`, "tool", false, { tool: call.name })
          }
          const validated = tool.validateArgs?.(call.args)
          if (validated && !validated.ok) {
            fail("tool.validation_failed", validated.error, "tool", false, { tool: call.name })
          }
           let args = validated?.ok ? validated.value : call.args
            const ctx = {
              runId: sessionId,
              workingDirectory: cwd,
              sandboxWorkingDirectory,
              allowedRoots: roots,
              abortSignal: controller.signal,
              toolCallId: call.id,
           }
           const request = tool.toPermissionRequest
             ? await tool.toPermissionRequest(args, ctx)
            : {
                kind: "custom-tool" as const,
                tool: tool.name,
                args,
                sessionId,
              }
           const [preToolHook] = await invokePluginHook<{ permissionDecision?: PermissionDecision; args?: unknown }>({
             plugins,
             bus,
             name: "onPreToolUse",
             payload: { tool: call.name, args, permissionRequest: { ...request, toolCallId: call.id } },
             invocation: sessionInvocation,
           })
           if (preToolHook?.args !== undefined) args = preToolHook.args
           if (preToolHook?.permissionDecision?.kind !== "approved") {
             await resolvePermission({
               bus,
               request: { ...request, toolCallId: call.id },
               handler: options.permissionHandler,
               cache: permissionCache,
               rules: config.permissionRules,
               agent,
               timeoutMs: config.permissionTimeoutMs,
             })
           } else if (permissionCache instanceof SessionPermissionCache && preToolHook.permissionDecision.scope === "session") {
             permissionCache.set({ ...request, toolCallId: call.id }, preToolHook.permissionDecision)
           }

           const called = createEvent("tool.called", { tool: call.name, toolCallId: call.id, args })
          bus.emit(called)
          toolCalls += 1
          try {
             let result = await withRetry({
              signal: controller.signal,
              policy: {
                ...config.retryPolicy,
                enabled: config.retryPolicy.enabled && tool.idempotent !== false,
              },
              classify: toRuntimeError,
              execute: () =>
                toolSandbox.execute({
                  tool,
                  args,
                  ctx,
                  toolCallId: call.id,
                  config: config.sandbox,
                }),
              onRetry: ({ attempt, nextAttempt, delayMs, strategy, error }) => {
                bus.emit(
                  createEvent(
                    "retry.waiting",
                    {
                      scope: "tool",
                      tool: call.name,
                      toolCallId: call.id,
                      attempt,
                      nextAttempt,
                      delayMs,
                      strategy,
                      error,
                    },
                    called.id,
                    true,
                  ),
                )
              },
              onRecovered: ({ attempts }) => {
                bus.emit(
                  createEvent(
                    "retry.completed",
                    { scope: "tool", tool: call.name, toolCallId: call.id, attempts },
                    called.id,
                    true,
                  ),
                )
              },
            })
             const [postToolHook] = await invokePluginHook<{ result?: unknown }>({
               plugins,
               bus,
               name: "onPostToolUse",
               payload: { tool: call.name, args, result },
               invocation: sessionInvocation,
             })
              if (postToolHook?.result !== undefined) result = postToolHook.result
              const redactedResult = redact(result)
              history.push({ kind: "tool", callId: call.id, name: call.name, result: redactedResult })
              updatePersistedSession()
              bus.emit(createEvent("tool.completed", { tool: call.name, toolCallId: call.id, ok: true, result: redactedResult }, called.id))
           } catch (error) {
              const runtime = toRuntimeError(error)
             await invokePluginHook({
               plugins,
               bus,
               name: "onErrorOccurred",
               payload: { error: runtime, phase: "tool", recoverable: runtime.retryable },
               invocation: sessionInvocation,
              })
              finalOutcome = { ok: false, summary: runtime.message }
              bus.emit(createEvent("tool.completed", { tool: call.name, toolCallId: call.id, ok: false, error: runtime }, called.id))
              bus.emit(createEvent("run.failed", { runId, error: runtime }))
              return { runId, ok: false, error: runtime }
           }
         }
       }
      } catch (error) {
        const runtime = toRuntimeError(error)
        const sessionInvocation = { sessionId }
        await invokePluginHook({
          plugins: loadedPlugins,
          bus,
          name: "onErrorOccurred",
          payload: { error: runtime, phase: runtime.phase === "tool" ? "tool" : runtime.phase === "llm" ? "llm" : "system", recoverable: runtime.retryable },
          invocation: sessionInvocation,
        })
        finalOutcome = { ok: false, summary: runtime.message }
        if (runtime.code === "run.cancelled") bus.emit(createEvent("run.cancelled", { runId }))
        else if (runtime.code !== "run.limit_exceeded") bus.emit(createEvent("run.failed", { runId, error: runtime }))
        return { runId, ok: false, error: runtime }
      } finally {
        if (finalOutcome) {
          await invokePluginHook<void>({
            plugins: loadedPlugins,
            bus,
            name: "onSessionEnd",
            payload: finalOutcome,
            invocation: { sessionId },
          })
        }
        if (shouldPersistSession && trace?.dir && persistedSession) await persistSessionSnapshot(trace.dir, persistedSession)
        await trace?.close()
        bus.close()
      }
   })()

  return {
    runId,
    events: bus.events(),
    result,
    cancel,
  }
}
