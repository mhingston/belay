import type { LanguageModel } from "ai"
import { fail } from "../errors.js"
import type { ModelDefinition, PromptMessage } from "../types.js"
import { createVercelModelAdapter } from "./vercel.js"

export interface WorkspaceModelConfig {
  /** Friendly provider label used in telemetry (e.g. "openai", "anthropic"). */
  provider: string
  /** npm package name to dynamically import (e.g. "@ai-sdk/openai"). */
  package: string
  /** Named export from the package (defaults to "default"). */
  export?: string
  /** Model ID to pass to the provider function (e.g. "gpt-4o"). */
  modelId: string
  /** Maximum input tokens for context budget checks. */
  maxInputTokens: number
  /**
   * Token estimation: characters per token (default: 4).
   * Used to estimate prompt size without a real tokenizer.
   */
  charsPerToken?: number
  /** Whether this model supports tool calls (default: true). */
  toolCalls?: boolean
}

function tokenWeight(message: PromptMessage): string {
  return `${message.content}${message.toolCalls ? JSON.stringify(message.toolCalls) : ""}${message.toolResult ? JSON.stringify(message.toolResult) : ""}`
}

function makeCountTokens(charsPerToken: number): (messages: PromptMessage[]) => number {
  return (messages) =>
    messages.reduce((sum, message) => sum + Math.max(1, Math.ceil(tokenWeight(message).length / charsPerToken)), 0)
}

/**
 * Dynamically loads workspace-local AI provider models declared in `belay.config.json`.
 *
 * Each entry in `configs` is resolved by:
 * 1. Dynamically importing the provider `package`
 * 2. Calling the named `export` (or default export) as a function with `modelId`
 * 3. Wrapping the resulting `LanguageModel` with `createVercelModelAdapter`
 *
 * Fails with a clear `config.invalid` error if the package is not installed or
 * the export is not callable.
 */
export async function loadWorkspaceModels(
  configs: Record<string, WorkspaceModelConfig>,
): Promise<Record<string, ModelDefinition>> {
  const result: Record<string, ModelDefinition> = {}
  for (const [id, config] of Object.entries(configs)) {
    let mod: Record<string, unknown>
    try {
      mod = (await import(config.package)) as Record<string, unknown>
    } catch {
      fail(
        "config.invalid",
        `Cannot load provider package "${config.package}" for model "${id}". Install it with: npm install ${config.package}`,
        "config",
        false,
        { model: id, package: config.package },
      )
    }

    const exportName = config.export ?? "default"
    const providerFn = mod[exportName] as ((modelId: string) => LanguageModel) | undefined
    if (typeof providerFn !== "function") {
      fail(
        "config.invalid",
        `Provider package "${config.package}" does not export "${exportName}" as a callable function`,
        "config",
        false,
        { model: id, package: config.package, export: exportName },
      )
    }

    const sdkModel = providerFn(config.modelId)
    const charsPerToken = config.charsPerToken ?? 4

    result[id] = createVercelModelAdapter({
      id,
      provider: config.provider,
      sdkModel,
      maxInputTokens: config.maxInputTokens,
      countTokens: makeCountTokens(charsPerToken),
      capabilities: { toolCalls: config.toolCalls ?? true },
    })
  }
  return result
}
