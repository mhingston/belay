import path from "node:path"
import { loadProjectConfig, resolveConfig } from "../config/load.js"
import { EventBus } from "../events/bus.js"
import { createTraceWriter } from "../events/trace.js"
import { fail, isAbortError, toRuntimeError } from "../errors.js"
import { runAgent } from "../gateway/run.js"
import { SessionPermissionCache } from "../permissions/cache.js"
import { loadPlugins } from "../plugins/load.js"
import { attachPluginSubscribers, createRuntimeEvent, invokePluginHook } from "../plugins/runtime.js"
import { createToolSandbox } from "../sandbox/index.js"
import type { RunEvent, RunHandle, RunOptions, RunResult, WorkflowInvocation, WorkflowStep } from "../types.js"
import { canonicalRoots } from "../utils/path.js"
import { loadWorkflow } from "./load.js"

function createEvent(type: string, data: unknown, parentId: string | null = null, ephemeral = false): RunEvent {
  return createRuntimeEvent(type, data, parentId, ephemeral)
}

function createForwardedEvent(input: {
  event: RunEvent
  step: WorkflowStep
  stepIndex: number
  workflow: string
  parentId: string | null
}): RunEvent {
  return {
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    parentId: input.parentId,
    type: `workflow.step.${input.event.type}`,
    data: {
      workflow: input.workflow,
      stepId: input.step.id,
      stepIndex: input.stepIndex,
      agent: input.step.agent,
      runId: input.event.data && typeof input.event.data === "object" && "runId" in input.event.data ? input.event.data.runId : null,
      payload: input.event.data,
    },
    ephemeral: input.event.ephemeral,
    telemetry: input.event.telemetry,
  }
}

function mergeMetadata(
  invocationMetadata: Record<string, unknown> | undefined,
  stepMetadata: Record<string, unknown> | undefined,
  workflow: string,
  step: WorkflowStep,
  stepIndex: number,
) {
  return {
    ...(invocationMetadata ?? {}),
    ...(stepMetadata ?? {}),
    workflow: {
      name: workflow,
      stepId: step.id,
      stepIndex,
    },
  }
}

export function runWorkflow(invocation: WorkflowInvocation, options: RunOptions = {}): RunHandle {
  const runId = `run_${crypto.randomUUID()}`
  const bus = new EventBus()
  const permissionCache = options.permissionCache ?? new SessionPermissionCache()
  const rootsPromise = (async () => {
    if (!invocation.workingDirectory && !invocation.allowedRoots?.length) {
      fail("config.invalid", "workingDirectory or allowedRoots is required", "config")
    }
    const cwd = path.resolve(invocation.workingDirectory ?? invocation.allowedRoots?.[0]!)
    const roots = invocation.allowedRoots?.length ? invocation.allowedRoots : [cwd]
    return { cwd, roots: await canonicalRoots(roots) }
  })()
  const controller = new AbortController()
  let cancelRequested = false
  let trace: Awaited<ReturnType<typeof createTraceWriter>> | undefined
  let loadedPlugins: Awaited<ReturnType<typeof loadPlugins>> = []
  let finalOutcome: { ok: boolean; summary?: string } | undefined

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
      trace = await createTraceWriter(config.tracesDir, runId)
      bus.on("*", (event) => trace?.write(event))
      const plugins = await loadPlugins({
        enabled: config.pluginsEnabled,
        pluginsDir: config.pluginsDir,
        injected: options.plugins,
      })
      loadedPlugins = plugins
      attachPluginSubscribers(bus, plugins)
      const sessionInvocation = { sessionId: runId }
      await invokePluginHook({
        plugins,
        bus,
        name: "onSessionStart",
        payload: {
          source: invocation.source,
          metadata: {
            ...(invocation.metadata ?? {}),
            workflow: invocation.workflow,
          },
        },
        invocation: sessionInvocation,
      })
      const userPromptHooks = await invokePluginHook<{ prompt?: string }>({
        plugins,
        bus,
        name: "onUserPromptSubmitted",
        payload: { prompt: invocation.input },
        invocation: sessionInvocation,
      })

      bus.emit(
        createEvent("config.resolved", {
          projectConfigPath: config.projectConfigPath,
          resolved: {
            agentsDir: config.agentsDir,
            skillsDir: config.skillsDir,
            workflowsDir: config.workflowsDir,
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
      for (const plugin of plugins) {
        bus.emit(createEvent("plugin.loaded", { plugin: plugin.name, path: plugin.path }))
      }

      const workflow = await loadWorkflow(config.workflowsDir, invocation.workflow)
      const runStarted = createEvent("run.started", {
        runId,
        source: invocation.source,
        workflow: workflow.name,
        allowedRoots: roots,
        steps: workflow.steps.length,
      })
      bus.emit(runStarted)

      const workflowStarted = createEvent(
        "workflow.started",
        {
          runId,
          workflow: workflow.name,
          path: workflow.path,
          description: workflow.description ?? null,
          steps: workflow.steps.map((step) => ({ id: step.id, agent: step.agent, input: step.input ?? null })),
        },
        runStarted.id,
      )
      bus.emit(workflowStarted)

      const outputs: Record<string, string> = {}
      let currentInput = userPromptHooks.reduce((current, entry) => entry.prompt ?? current, invocation.input)
      const startedAt = Date.now()

      for (const [stepIndex, step] of workflow.steps.entries()) {
        if (controller.signal.aborted) throw new DOMException("Aborted", "AbortError")
        if (Date.now() - startedAt > config.runLimits.maxRuntimeMs) {
          const error = {
            code: "run.limit_exceeded" as const,
            message: "Run exceeded maxRuntimeMs",
            phase: "system" as const,
            retryable: false,
            details: { limits: config.runLimits, reason: "maxRuntimeMs", workflow: workflow.name },
          }
          bus.emit(createEvent("run.limit_exceeded", { runId, reason: "maxRuntimeMs", limits: config.runLimits }, workflowStarted.id))
          finalOutcome = { ok: false, summary: error.message }
          return { runId, ok: false, error }
        }

        const stepInput = step.input ?? currentInput
        const stepStarted = createEvent(
          "workflow.step.started",
          {
            workflow: workflow.name,
            stepId: step.id,
            stepIndex,
            agent: step.agent,
            input: stepInput,
          },
          workflowStarted.id,
        )
        bus.emit(stepStarted)

        const child = runAgent(
          {
            source: invocation.source,
            agent: step.agent,
            input: stepInput,
            workingDirectory: cwd,
            allowedRoots: roots,
            runLimits: invocation.runLimits,
            metadata: mergeMetadata(invocation.metadata, step.metadata, workflow.name, step, stepIndex),
            abortSignal: controller.signal,
            maxInputTokens: invocation.maxInputTokens,
            loadWorkspaceInstructions: invocation.loadWorkspaceInstructions,
          },
          {
            agentsDir: config.agentsDir,
            skillsDir: config.skillsDir,
            pluginsDir: config.pluginsDir,
            tracesDir: config.tracesDir,
            permissionRules: config.permissionRules,
            permissionHandler: options.permissionHandler,
            permissionCache,
            permissionTimeoutMs: config.permissionTimeoutMs,
            runLimits: config.runLimits,
            loadWorkspaceInstructions: config.loadWorkspaceInstructions,
            maxInputTokens: config.maxInputTokens,
            persistSession: config.persistSession,
            models: options.models,
            sandbox: config.sandbox,
            toolSandbox,
            pluginsEnabled: config.pluginsEnabled,
            plugins: options.plugins,
          },
        )

        for await (const event of child.events) {
          bus.emit(
            createForwardedEvent({
              event,
              workflow: workflow.name,
              step,
              stepIndex,
              parentId: stepStarted.id,
            }),
          )
        }

        const childResult = await child.result
        if (!childResult.ok) {
          const error = childResult.error
            ? {
                ...childResult.error,
                details: {
                  ...(childResult.error.details ?? {}),
                  workflow: workflow.name,
                  stepId: step.id,
                  stepIndex,
                  childRunId: childResult.runId,
                },
              }
            : undefined
          bus.emit(
            createEvent(
              "workflow.step.completed",
              {
                workflow: workflow.name,
                stepId: step.id,
                stepIndex,
                agent: step.agent,
                ok: false,
                runId: childResult.runId,
                error,
              },
              stepStarted.id,
            ),
          )
          if (!error) fail("run.cancelled", "Workflow step failed without an error payload", "system")
          await invokePluginHook({
            plugins,
            bus,
            name: "onErrorOccurred",
            payload: { error, phase: error.phase === "tool" ? "tool" : error.phase === "llm" ? "llm" : "system", recoverable: error.retryable },
            invocation: sessionInvocation,
          })
          finalOutcome = { ok: false, summary: error.message }
          bus.emit(createEvent("run.failed", { runId, error }, runStarted.id))
          return { runId, ok: false, error }
        }

        currentInput = childResult.output ?? ""
        outputs[step.id] = currentInput
        bus.emit(
          createEvent(
            "workflow.step.completed",
            {
              workflow: workflow.name,
              stepId: step.id,
              stepIndex,
              agent: step.agent,
              ok: true,
              runId: childResult.runId,
              output: currentInput,
            },
            stepStarted.id,
          ),
        )
      }

      finalOutcome = { ok: true, summary: currentInput }
      bus.emit(
        createEvent(
          "workflow.finished",
          {
            runId,
            workflow: workflow.name,
            outputs,
            output: currentInput,
          },
          workflowStarted.id,
        ),
      )
      bus.emit(createEvent("run.finished", { runId, ok: true, output: currentInput }, runStarted.id))
      return { runId, ok: true, output: currentInput }
    } catch (error) {
      const runtime = toRuntimeError(error)
      await invokePluginHook({
        plugins: loadedPlugins,
        bus,
        name: "onErrorOccurred",
        payload: { error: runtime, phase: runtime.phase === "tool" ? "tool" : runtime.phase === "llm" ? "llm" : "system", recoverable: runtime.retryable },
        invocation: { sessionId: runId },
      })
      finalOutcome = { ok: false, summary: runtime.message }
      if (isAbortError(error) || runtime.code === "run.cancelled") bus.emit(createEvent("run.cancelled", { runId }))
      else if (runtime.code !== "run.limit_exceeded") bus.emit(createEvent("run.failed", { runId, error: runtime }))
      return { runId, ok: false, error: runtime }
    } finally {
      if (finalOutcome) {
        await invokePluginHook<void>({
          plugins: loadedPlugins,
          bus,
          name: "onSessionEnd",
          payload: finalOutcome,
          invocation: { sessionId: runId },
        })
      }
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
