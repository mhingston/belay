import { runAgentTurn } from "./session.js"
import type { PersistedSession, RunOptions, RuntimeError } from "../types.js"

export interface TriggerEnvelope {
  input: string
  sessionId?: string
  agent?: string
  metadata?: Record<string, unknown>
}

export interface TriggerListenerIo {
  write(message: string): void
}

export interface RunTriggerListenerOptions {
  agent: string
  workingDirectory: string
  allowedRoots?: string[]
  metadata?: Record<string, unknown>
  triggers: AsyncIterable<string | TriggerEnvelope>
  io: TriggerListenerIo
  options?: RunOptions
}

type ParsedTrigger = { kind: "trigger"; value: TriggerEnvelope } | { kind: "skip" } | { kind: "invalid"; error: RuntimeError; raw: unknown }

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value)
}

function parseTriggerRecord(value: unknown): ParsedTrigger {
  if (!isRecord(value)) {
    return {
      kind: "invalid",
      raw: value,
      error: {
        code: "config.invalid",
        message: "Trigger payload must be a string or object",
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
        message: "Trigger payload object requires a non-empty input string",
        phase: "config",
        retryable: false,
      },
    }
  }

  if (value.sessionId !== undefined && typeof value.sessionId !== "string") {
    return {
      kind: "invalid",
      raw: value,
      error: {
        code: "config.invalid",
        message: "Trigger payload sessionId must be a string when provided",
        phase: "config",
        retryable: false,
      },
    }
  }

  if (value.agent !== undefined && typeof value.agent !== "string") {
    return {
      kind: "invalid",
      raw: value,
      error: {
        code: "config.invalid",
        message: "Trigger payload agent must be a string when provided",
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
        message: "Trigger payload metadata must be an object when provided",
        phase: "config",
        retryable: false,
      },
    }
  }

  return {
    kind: "trigger",
    value: {
      input: value.input.trim(),
      sessionId: typeof value.sessionId === "string" ? value.sessionId : undefined,
      agent: typeof value.agent === "string" ? value.agent : undefined,
      metadata: isRecord(value.metadata) ? value.metadata : undefined,
    },
  }
}

export function parseTriggerEnvelope(raw: string | TriggerEnvelope): ParsedTrigger {
  if (typeof raw !== "string") return parseTriggerRecord(raw)
  if (!raw.trim()) return { kind: "skip" }

  try {
    const parsed = JSON.parse(raw) as unknown
    if (typeof parsed === "string") return { kind: "trigger", value: { input: parsed } }
    return parseTriggerRecord(parsed)
  } catch {
    return { kind: "trigger", value: { input: raw } }
  }
}

export async function runTriggerListener(options: RunTriggerListenerOptions) {
  const sessions = new Map<string, PersistedSession>()

  for await (const raw of options.triggers) {
    const parsed = parseTriggerEnvelope(raw)
    if (parsed.kind === "skip") continue

    if (parsed.kind === "invalid") {
      options.io.write(JSON.stringify({ type: "trigger.invalid", raw: parsed.raw, error: parsed.error }))
      continue
    }

    const agent = parsed.value.agent ?? options.agent
    const requestedSessionId = parsed.value.sessionId ?? "default"
    const sessionKey = `${agent}:${requestedSessionId}`
    const session = sessions.get(sessionKey)
    const turn = await runAgentTurn({
      agent,
      input: parsed.value.input,
      workingDirectory: options.workingDirectory,
      allowedRoots: options.allowedRoots,
      session,
      metadata: {
        ...(options.metadata ?? {}),
        ...(parsed.value.metadata ?? {}),
        triggerSessionId: requestedSessionId,
      },
      source: "listener",
      options: {
        ...options.options,
        loadWorkspaceInstructions: options.options?.loadWorkspaceInstructions ?? true,
      },
    })

    if (turn.session) sessions.set(sessionKey, turn.session)

    if (turn.result.ok) {
      options.io.write(
        JSON.stringify({
          type: "trigger.completed",
          runId: turn.runId,
          sessionId: turn.session?.id ?? session?.id ?? null,
          requestedSessionId,
          agent,
          output: turn.result.output ?? "",
        }),
      )
      continue
    }

    options.io.write(
      JSON.stringify({
        type: "trigger.failed",
        runId: turn.runId,
        sessionId: turn.session?.id ?? session?.id ?? null,
        requestedSessionId,
        agent,
        error: turn.result.error,
      }),
    )
  }
}
