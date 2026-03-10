import type { EventBus } from "../events/bus.js"
import { toRuntimeError } from "../errors.js"
import { loadPlugins } from "./load.js"

export function createRuntimeEvent(type: string, data: unknown, parentId: string | null = null, ephemeral = false) {
  return {
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    parentId,
    type,
    data,
    ephemeral,
  }
}

export function attachPluginSubscribers(bus: EventBus, plugins: Awaited<ReturnType<typeof loadPlugins>>) {
  const failed = new Set<string>()
  const emitFailure = (name: string, path: string | null, error: unknown) => {
    if (failed.has(name)) return
    failed.add(name)
    bus.emit(createRuntimeEvent("plugin.failed", {
      plugin: name,
      path,
      error: toRuntimeError(error),
    }))
  }
  bus.on("*", (event) => {
    for (const loaded of plugins) {
      if (failed.has(loaded.name)) continue
      for (const subscriber of loaded.plugin.events ?? []) {
        try {
          Promise.resolve(subscriber(event)).catch((error) => emitFailure(loaded.name, loaded.path, error))
        } catch (error) {
          emitFailure(loaded.name, loaded.path, error)
        }
      }
    }
  })
}

export async function invokePluginHook<TResult>(input: {
  plugins: Awaited<ReturnType<typeof loadPlugins>>
  bus: EventBus
  name: "onSessionStart" | "onUserPromptSubmitted" | "onPreToolUse" | "onPostToolUse" | "onSessionEnd" | "onErrorOccurred"
  payload: unknown
  invocation: { sessionId: string }
}) {
  const results: TResult[] = []
  for (const loaded of input.plugins) {
    const hook = loaded.plugin.hooks?.[input.name]
    if (!hook) continue
    try {
      const result = await hook(input.payload as never, input.invocation)
      if (result) results.push(result as TResult)
    } catch (error) {
      input.bus.emit(createRuntimeEvent("plugin.failed", {
        plugin: loaded.name,
        path: loaded.path,
        hook: input.name,
        error: toRuntimeError(error),
      }))
    }
  }
  return results
}
