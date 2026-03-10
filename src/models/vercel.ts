import { generateText, stepCountIs, tool } from "ai"
import type { FlexibleSchema, JSONValue, ModelMessage, ToolSet } from "ai"
import type { ModelDefinition, ModelRequest, ModelResponse, PromptMessage } from "../types.js"

function toJsonValue(value: unknown): JSONValue {
  return JSON.parse(JSON.stringify(value ?? null)) as JSONValue
}

function toToolResultOutput(value: unknown) {
  const normalized = toJsonValue(value)
  return typeof normalized === "string"
    ? ({ type: "text", value: normalized } as const)
    : ({ type: "json", value: normalized } as const)
}

function toModelMessages(messages: PromptMessage[]): ModelMessage[] {
  return messages.map<ModelMessage>((message) => {
    if (message.role === "system") return { role: "system", content: message.content }
    if (message.role === "user") return { role: "user", content: message.content }
    if (message.role === "assistant") {
      const content = [
        ...(message.content ? [{ type: "text" as const, text: message.content }] : []),
        ...(message.toolCalls?.map((call) => ({
          type: "tool-call" as const,
          toolCallId: call.id,
          toolName: call.name,
          input: call.args,
        })) ?? []),
      ]
      return content.length === 1 && content[0].type === "text"
        ? { role: "assistant", content: content[0].text }
        : { role: "assistant", content }
    }

    return {
      role: "tool",
      content: [
        {
          type: "tool-result" as const,
          toolCallId: message.toolCallId ?? "tool_call_missing_id",
          toolName: message.toolName ?? "unknown",
          output: toToolResultOutput(message.toolResult ?? message.content),
        },
      ],
    }
  })
}

function toToolSet(request: ModelRequest): ToolSet {
  return Object.fromEntries(
    request.tools.map((entry) => [
      entry.name,
      tool({
        description: entry.description,
        inputSchema: entry.inputSchema as FlexibleSchema<unknown>,
      }),
    ]),
  )
}

function toTelemetry(result: Awaited<ReturnType<typeof generateText>>, model: ModelDefinition) {
  const input = result.totalUsage.inputTokens
  const output = result.totalUsage.outputTokens
  if (input == null && output == null) return undefined
  return {
    model: model.id,
    provider: model.provider,
    tokenUsage: {
      input: input ?? 0,
      output: output ?? 0,
    },
  }
}

export async function completeWithVercelModel(
  model: ModelDefinition,
  request: ModelRequest,
): Promise<ModelResponse> {
  const result = await generateText({
    model: model.sdkModel,
    messages: toModelMessages(request.messages),
    tools: toToolSet(request),
    stopWhen: stepCountIs(1),
    maxRetries: 0,
    abortSignal: request.abortSignal,
    providerOptions:
      model.provider === "belay"
        ? {
            belay: {
              runId: request.runId,
              script: toJsonValue(request.metadata?.script),
            },
          }
        : undefined,
  })

  return {
    outputText: result.text || undefined,
    toolCalls: result.toolCalls.map((call) => ({
      id: call.toolCallId,
      name: call.toolName,
      args: call.input,
    })),
    telemetry: toTelemetry(result, model),
  }
}

export function createVercelModelAdapter(input: {
  id: string
  provider: string
  sdkModel: ModelDefinition["sdkModel"]
  maxInputTokens?: number
  countTokens?: ModelDefinition["countTokens"]
  capabilities?: ModelDefinition["capabilities"]
}): ModelDefinition {
  return {
    id: input.id,
    provider: input.provider,
    sdkModel: input.sdkModel,
    maxInputTokens: input.maxInputTokens,
    countTokens: input.countTokens,
    capabilities: input.capabilities ?? { toolCalls: true },
  }
}
