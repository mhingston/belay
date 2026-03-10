import { loadProjectConfig } from "../config/load.js"
import { runAgent } from "../gateway/run.js"
import { SessionPermissionCache } from "../permissions/cache.js"
import { loadPersistedSession } from "../session/store.js"
import type {
  PersistedSession,
  PermissionCache,
  PermissionHandler,
  PermissionRequest,
  RunEvent,
  RunOptions,
  RunResult,
} from "../types.js"

export interface PromptIo {
  prompt(message: string): Promise<string | null>
}

export interface AgentTurnInput {
  agent: string
  input: string
  workingDirectory: string
  allowedRoots?: string[]
  session?: PersistedSession
  metadata?: Record<string, unknown>
  source?: string
  options?: RunOptions
  permissionHandler?: PermissionHandler
  onEvent?(event: RunEvent): void | Promise<void>
}

export interface AgentTurnResult {
  runId: string
  result: RunResult
  session?: PersistedSession
  events: RunEvent[]
}

function restorePermissionCache(session: PersistedSession | undefined, options: RunOptions | undefined): PermissionCache | undefined {
  if (options?.permissionCache) return options.permissionCache
  if (!session?.permissionCache?.length) return undefined
  return SessionPermissionCache.fromSnapshot(session.permissionCache)
}

async function resolveTracesDir(workingDirectory: string, options: RunOptions | undefined) {
  const project = await loadProjectConfig(workingDirectory)
  return options?.tracesDir ?? project.config.tracesDir ?? workingDirectory
}

function describePattern(pattern: PermissionRequest["pattern"]) {
  if (!pattern) return "unspecified target"
  return Array.isArray(pattern) ? pattern.join(", ") : pattern
}

export function createInteractivePermissionHandler(io: PromptIo): PermissionHandler {
  return async (request) => {
    const answer = (
      await io.prompt(
        [
          `Permission request: ${request.kind} via ${request.tool}`,
          `Target: ${describePattern(request.pattern)}`,
          request.reason ? `Reason: ${request.reason}` : undefined,
          "Approve? [Y]es / [a]lways for this session / [n]o: ",
        ]
          .filter(Boolean)
          .join("\n"),
      )
    )?.trim().toLowerCase()

    if (!answer || answer === "y" || answer === "yes") return { kind: "approved", scope: "once" }
    if (answer === "a" || answer === "always" || answer === "s" || answer === "session") {
      return { kind: "approved", scope: "session" }
    }
    return { kind: "denied-interactively-by-user", reason: "Denied by user" }
  }
}

function switchedSessionId(events: RunEvent[]) {
  for (let index = events.length - 1; index >= 0; index -= 1) {
    const event = events[index]
    if (event.type !== "command.completed" || !event.data || typeof event.data !== "object") continue
    const sessionId = (event.data as { sessionId?: unknown }).sessionId
    if (typeof sessionId === "string" && sessionId) return sessionId
  }
  return undefined
}

export async function runAgentTurn(input: AgentTurnInput): Promise<AgentTurnResult> {
  const workingDirectory = input.session?.workingDirectory ?? input.workingDirectory
  const tracesDir = await resolveTracesDir(workingDirectory, input.options)
  const permissionHandler = input.permissionHandler ?? input.options?.permissionHandler
  const handle = runAgent(
    {
      source: input.source ?? "manual",
      agent: input.session?.agent ?? input.agent,
      input: input.input,
      workingDirectory,
      allowedRoots: input.session?.allowedRoots ?? input.allowedRoots,
      loadWorkspaceInstructions: input.session?.loadWorkspaceInstructions ?? input.options?.loadWorkspaceInstructions ?? true,
      maxInputTokens: input.session?.maxInputTokens ?? input.options?.maxInputTokens,
      metadata: input.metadata,
    },
    {
      ...input.options,
      tracesDir,
      persistSession: true,
      permissionHandler,
      permissionCache: restorePermissionCache(input.session, input.options),
      resumeSession: input.session,
    },
  )

  const eventsPromise = (async () => {
    const events: RunEvent[] = []
    for await (const event of handle.events) {
      events.push(event)
      await input.onEvent?.(event)
    }
    return events
  })()

  const result = await handle.result
  const events = await eventsPromise
  const producedSession = events.some((event) => event.type === "run.started") && !events.some((event) => event.type === "command.started")
  const sessionId = switchedSessionId(events)
  const session = sessionId
    ? await loadPersistedSession(tracesDir, sessionId)
    : producedSession
      ? await loadPersistedSession(tracesDir, handle.runId)
      : input.session
  return { runId: handle.runId, result, session, events }
}
