import { createInteractivePermissionHandler, runAgentTurn } from "./session.js"
import type { PersistedSession, RunEvent, RunOptions, RuntimeError } from "../types.js"
import type { PromptIo } from "./session.js"

export interface ChatIo extends PromptIo {
  write(message: string): void
}

export interface ChatTriggerEnvelope {
  input: string
  metadata?: Record<string, unknown>
}

export interface ChatTriggerSource {
  triggers: AsyncIterable<string | ChatTriggerEnvelope>
  close?(): Promise<void>
}

export interface RunChatSessionOptions {
  agent: string
  workingDirectory: string
  allowedRoots?: string[]
  metadata?: Record<string, unknown>
  io: ChatIo
  options?: RunOptions
  triggerSource?: ChatTriggerSource
}

export type ParsedChatTrigger =
  | { kind: "trigger"; value: ChatTriggerEnvelope }
  | { kind: "skip" }
  | { kind: "invalid"; error: RuntimeError; raw: unknown }

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function describePattern(pattern: unknown) {
  if (typeof pattern === "string") return pattern
  if (Array.isArray(pattern)) return pattern.filter((item): item is string => typeof item === "string").join(", ")
  return "unspecified target"
}

function formatChatEvent(event: RunEvent) {
  if (!isRecord(event.data)) return null

  switch (event.type) {
    case "plugin.loaded":
      return `[plugin] loaded ${String(event.data.plugin ?? "unknown")}`
    case "command.started":
      return `[command] /${String(event.data.command ?? "unknown")} started`
    case "command.completed":
      return `[command] /${String(event.data.command ?? "unknown")} completed`
    case "command.failed": {
      const error = isRecord(event.data.error) ? event.data.error : undefined
      return `[command] /${String(event.data.command ?? "unknown")} failed: ${String(error?.message ?? "command failed")}`
    }
    case "tool.called":
      return `[tool] ${String(event.data.tool ?? "unknown")} started`
    case "tool.completed":
      return event.data.ok === false
        ? `[tool] ${String(event.data.tool ?? "unknown")} failed: ${String((event.data.error as { message?: unknown } | undefined)?.message ?? "tool failed")}`
        : `[tool] ${String(event.data.tool ?? "unknown")} completed`
    case "retry.waiting": {
      const scope = String(event.data.scope ?? "run")
      const target = typeof event.data.tool === "string" ? ` ${event.data.tool}` : ""
      return `[retry] ${scope}${target} waiting ${String(event.data.delayMs ?? "?")}ms for attempt ${String(event.data.nextAttempt ?? "?")}`
    }
    case "retry.completed": {
      const scope = String(event.data.scope ?? "run")
      const target = typeof event.data.tool === "string" ? ` ${event.data.tool}` : ""
      return `[retry] ${scope}${target} recovered after ${String(event.data.attempts ?? "?")} attempts`
    }
    case "permission.requested": {
      const request = isRecord(event.data.request) ? event.data.request : {}
      return `[permission] requested ${String(request.kind ?? "unknown")} via ${String(request.tool ?? "unknown")} -> ${describePattern(request.pattern)}`
    }
    case "permission.resolved": {
      const request = isRecord(event.data.request) ? event.data.request : {}
      const decision = isRecord(event.data.decision) ? event.data.decision : {}
      if (decision.kind === "approved") {
        const suffix = event.data.cached === true ? " (cached)" : typeof decision.scope === "string" ? ` (${decision.scope})` : ""
        return `[permission] approved ${String(request.kind ?? "unknown")} via ${String(request.tool ?? "unknown")}${suffix}`
      }
      return `[permission] denied ${String(request.kind ?? "unknown")} via ${String(request.tool ?? "unknown")}: ${String(decision.reason ?? "permission denied")}`
    }
    case "run.finished":
      return "[run] finished"
    case "run.failed": {
      const error = isRecord(event.data.error) ? event.data.error : undefined
      return `[run] failed: ${String(error?.message ?? "run failed")}`
    }
    case "run.limit_exceeded":
      return `[run] limit exceeded: ${String(event.data.reason ?? "unknown")}`
    case "run.cancelled":
      return "[run] cancelled"
    default:
      return null
  }
}

function parseChatTriggerRecord(value: unknown): ParsedChatTrigger {
  if (!isRecord(value)) {
    return {
      kind: "invalid",
      raw: value,
      error: {
        code: "config.invalid",
        message: "Chat trigger payload must be a string or object",
        phase: "config",
        retryable: false,
      },
    }
  }

  if (typeof value.input !== "string" || !value.input.trim()) {
    return {
      kind: "invalid",
      raw: value,
      error: {
        code: "config.invalid",
        message: "Chat trigger payload object requires a non-empty input string",
        phase: "config",
        retryable: false,
      },
    }
  }

  if (value.metadata !== undefined && !isRecord(value.metadata)) {
    return {
      kind: "invalid",
      raw: value,
      error: {
        code: "config.invalid",
        message: "Chat trigger payload metadata must be an object when provided",
        phase: "config",
        retryable: false,
      },
    }
  }

  return {
    kind: "trigger",
    value: {
      input: value.input.trim(),
      metadata: isRecord(value.metadata) ? value.metadata : undefined,
    },
  }
}

export function parseChatTriggerEnvelope(raw: unknown): ParsedChatTrigger {
  if (typeof raw !== "string") return parseChatTriggerRecord(raw)
  if (!raw.trim()) return { kind: "skip" }

  try {
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed === "string") return parseChatTriggerRecord({ input: parsed })
    return parseChatTriggerRecord(parsed)
  } catch {
    return { kind: "trigger", value: { input: raw } }
  }
}

export async function runChatSession(options: RunChatSessionOptions) {
  let session: PersistedSession | undefined = options.options?.resumeSession
  const permissionHandler = options.options?.permissionHandler ?? createInteractivePermissionHandler(options.io)
  const notifications: string[] = []
  let turnQueue = Promise.resolve()

  const flushNotifications = () => {
    for (const message of notifications.splice(0)) options.io.write(message)
  }

  const queueNotification = (message: string) => {
    notifications.push(message)
  }

  const runSerializedTurn = async (input: {
    input: string
    metadata?: Record<string, unknown>
    source: string
    reuseSession?: boolean
    permissionHandler?: typeof permissionHandler
  }) => {
      const nextTurn = turnQueue.then(async () => {
        const turnSession = input.reuseSession === false ? undefined : session
        const turn = await runAgentTurn({
          agent: options.agent,
          input: input.input,
        workingDirectory: options.workingDirectory,
        allowedRoots: options.allowedRoots,
        session: turnSession,
        metadata: {
          ...(options.metadata ?? {}),
          ...(input.metadata ?? {}),
        },
        source: input.source,
          permissionHandler: input.permissionHandler,
          onEvent:
            input.source === "manual"
              ? async (event) => {
                  const message = formatChatEvent(event)
                  if (message) options.io.write(message)
                }
              : undefined,
          options: {
            ...options.options,
            loadWorkspaceInstructions: options.options?.loadWorkspaceInstructions ?? true,
        },
      })

      if (input.reuseSession !== false) {
        session = turn.session ?? session
      }
      return turn
    })

    turnQueue = nextTurn.then(
      () => undefined,
      () => undefined,
    )

    return await nextTurn
  }

  const triggerLoop = options.triggerSource
    ? (async () => {
        for await (const raw of options.triggerSource!.triggers) {
          const parsed = parseChatTriggerEnvelope(raw)
          if (parsed.kind === "skip") continue
          if (parsed.kind === "invalid") {
            queueNotification(`[background trigger] Ignored invalid payload: ${parsed.error.message}`)
            continue
          }

          const turn = await runSerializedTurn({
            input: parsed.value.input,
            metadata: {
              ...(parsed.value.metadata ?? {}),
              triggerSource: "background",
            },
            source: "listener",
            reuseSession: false,
          })

          if (turn.result.ok) {
            queueNotification(`[background trigger] ${turn.result.output || "Completed without output."}`)
            continue
          }

          const code = turn.result.error?.code ?? "unknown"
          const message = turn.result.error?.message ?? "Run failed"
          queueNotification(`[background trigger] Error (${code}): ${message}`)
        }
      })()
    : null

  options.io.write(`Interactive chat with ${options.agent}. Type /help for slash commands, /exit to quit.`)

  try {
    while (true) {
      flushNotifications()
      const input = await options.io.prompt("belay> ")
      flushNotifications()
      if (input == null) break
      const trimmed = input.trim()
      if (!trimmed) continue
      if (trimmed === "/exit" || trimmed === "/quit") break

      const turn = await runSerializedTurn({
        input,
        source: "manual",
        permissionHandler,
      })

      if (turn.result.ok) {
        if (turn.result.output) options.io.write(turn.result.output)
        continue
      }

      const code = turn.result.error?.code ?? "unknown"
      const message = turn.result.error?.message ?? "Run failed"
      options.io.write(`Error (${code}): ${message}`)
    }
  } finally {
    if (options.triggerSource?.close) {
      await options.triggerSource.close()
      await triggerLoop
    }
    flushNotifications()
  }

  return { session }
}
