import type { LanguageModel } from "ai"
import type { ModelDefinition, PromptMessage } from "../types.js"
import { createVercelModelAdapter } from "./vercel.js"

interface Step {
  outputText?: string
  toolCalls?: Array<{ id?: string; name: string; args?: unknown }>
  delayMs?: number
  error?: {
    message: string
    status?: number
    code?: string
    retryAfterMs?: number
    headers?: Record<string, string>
  }
}

function sleep(ms: number, signal: AbortSignal) {
  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new DOMException("Aborted", "AbortError"))
    }
    signal.addEventListener("abort", onAbort, { once: true })
  })
}

function tokenWeight(message: PromptMessage) {
  return `${message.content}${message.toolCalls ? JSON.stringify(message.toolCalls) : ""}${message.toolResult ? JSON.stringify(message.toolResult) : ""}`
}

function countTokens(messages: PromptMessage[]) {
  return messages.reduce((sum, message) => sum + Math.max(1, Math.ceil(tokenWeight(message).length / 4)), 0)
}

function readScript(metadata: unknown): Step[] {
  if (!metadata || typeof metadata !== "object") return []
  const belay = (metadata as { belay?: { script?: unknown } }).belay
  return Array.isArray(belay?.script) ? (belay.script as Step[]) : []
}

function latestUserMessage(prompt: unknown) {
  if (!Array.isArray(prompt)) return ""
  const lastUser = [...prompt].reverse().find((message) => message && typeof message === "object" && (message as { role?: string }).role === "user")
  const content = lastUser && typeof lastUser === "object" && "content" in lastUser ? (lastUser as { content?: unknown }).content : undefined
  if (!Array.isArray(content)) return ""
  return content
    .filter((part: unknown): part is { type: "text"; text: string } =>
      Boolean(part && typeof part === "object" && "type" in part && (part as { type?: string }).type === "text" && "text" in part),
    )
    .map((part) => part.text)
    .join("\n")
}

export function createScriptedLanguageModel(id = "scripted.local"): LanguageModel {
  const cursors = new Map<string, number>()

  return {
    specificationVersion: "v3",
    provider: "belay",
    modelId: id,
    supportedUrls: {},
    async doGenerate(options) {
      const script = readScript(options.providerOptions)
      const belayOptions =
        options.providerOptions && typeof options.providerOptions === "object" && "belay" in options.providerOptions
          ? (options.providerOptions.belay as { runId?: string } | undefined)
          : undefined
      const runId = belayOptions?.runId ?? crypto.randomUUID()
      const index = cursors.get(runId) ?? 0
      const step = script[index]
      cursors.set(runId, index + 1)
      if (step?.delayMs) await sleep(step.delayMs, options.abortSignal ?? new AbortController().signal)
      if (step?.error) {
        const error = Object.assign(new Error(step.error.message), {
          status: step.error.status,
          code: step.error.code,
          retryAfterMs: step.error.retryAfterMs,
          headers: step.error.headers,
        })
        throw error
      }
      if (step) {
        const content = [
          ...(step.outputText ? [{ type: "text" as const, text: step.outputText }] : []),
          ...(step.toolCalls?.map((call, callIndex) => ({
            type: "tool-call" as const,
            toolCallId: call.id ?? `tool_${index}_${callIndex}`,
            toolName: call.name,
            input: JSON.stringify(call.args ?? {}),
          })) ?? []),
        ]
        return {
          content,
          finishReason: {
            unified: step.toolCalls?.length ? "tool-calls" : "stop",
            raw: step.toolCalls?.length ? "tool-calls" : "stop",
          },
          usage: {
            inputTokens: { total: countTokens([{ role: "user", content: latestUserMessage(options.prompt) }]), noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
            outputTokens: {
              total: Math.max(1, Math.ceil((step.outputText ?? "").length / 4)) + (step.toolCalls?.length ?? 0),
              text: Math.max(1, Math.ceil((step.outputText ?? "").length / 4)),
              reasoning: 0,
            },
          },
          warnings: [],
          response: {
            id: `resp_${crypto.randomUUID()}`,
            timestamp: new Date(),
            modelId: id,
          },
        }
      }
      const user = latestUserMessage(options.prompt)
      return {
        content: [{ type: "text", text: `Echo: ${user}` }],
        finishReason: { unified: "stop", raw: "stop" },
        usage: {
          inputTokens: { total: Math.max(1, Math.ceil(user.length / 4)), noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
          outputTokens: { total: Math.max(1, Math.ceil(user.length / 4)), text: Math.max(1, Math.ceil(user.length / 4)), reasoning: 0 },
        },
        warnings: [],
        response: {
          id: `resp_${crypto.randomUUID()}`,
          timestamp: new Date(),
          modelId: id,
        },
      }
    },
    async doStream() {
      throw new Error("Streaming not supported by scripted.local")
    },
  } as LanguageModel
}

export function createScriptedModel(id = "scripted.local"): ModelDefinition {
  return createVercelModelAdapter({
    id,
    provider: "belay",
    sdkModel: createScriptedLanguageModel(id),
    capabilities: { toolCalls: true },
    maxInputTokens: 1024,
    countTokens,
  })
}
