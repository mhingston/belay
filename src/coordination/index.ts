/**
 * Multi-agent coordination layer.
 *
 * Provides an explicit, deterministic way to sequence multiple agent runs
 * into a linear pipeline or a custom DAG.  Each step receives the outputs
 * from prior steps through a plain `CoordinatorContext` object, computes its
 * own input string, and writes its result back.  The coordinator does NOT
 * modify the core `runAgent` loop — it calls it from the outside.
 *
 * Design constraints:
 *   - Entirely separate from the gateway run loop (no shared state).
 *   - Serial-only execution by default (preserves determinism).
 *   - Fully opt-in: nothing in core imports this module.
 *   - No dynamic agent discovery.
 *
 * @example
 * ```ts
 * import { runCoordinator } from "./src/coordination/index.js"
 *
 * const result = await runCoordinator(
 *   {
 *     steps: [
 *       {
 *         id: "analyze",
 *         agent: "coding",
 *         mapInput: (ctx) => `Analyze: ${ctx.initialInput}`,
 *       },
 *       {
 *         id: "summarize",
 *         agent: "coding",
 *         mapInput: (ctx) => `Summarize this analysis:\n${ctx.stepOutputs.analyze}`,
 *       },
 *     ],
 *   },
 *   "investigate the codebase",
 *   {
 *     workingDirectory: "./workspace",
 *     agentsDir: "./agents",
 *   },
 * )
 * ```
 */

import { runAgent } from "../gateway/run.js"
import type { GatewayInvocation, RunOptions, RunResult } from "../types.js"

// ---------------------------------------------------------------------------
// Public types
// ---------------------------------------------------------------------------

/**
 * Accumulated state available to each step's `mapInput` function and returned
 * to the caller on completion.
 */
export interface CoordinatorContext {
  /** The initial user input provided to `runCoordinator`. */
  initialInput: string
  /**
   * Map of step ID → run output text for every step that has completed so far.
   * Only populated for successful steps; failed steps are absent.
   */
  stepOutputs: Record<string, string>
  /** The full `RunResult` for every step that has completed, including failures. */
  stepResults: Record<string, RunResult>
}

/**
 * Definition of one step in a coordinator plan.
 */
export interface CoordinatorStepDef {
  /**
   * Unique identifier used to reference this step's output in subsequent steps.
   */
  id: string
  /**
   * Name of the agent to invoke.  Must be discoverable in `agentsDir`.
   */
  agent: string
  /**
   * Derive the input prompt for this step from the coordinator context.
   * Defaults to the initial input when omitted.
   */
  mapInput?: (ctx: CoordinatorContext) => string
  /**
   * Per-step `RunOptions` overrides merged with the base options.
   * Useful for agent-specific permission rules, run limits, etc.
   */
  options?: Partial<RunOptions>
  /**
   * Per-step `GatewayInvocation` overrides (e.g. metadata, runLimits).
   * Merged with the base invocation fields after `mapInput` is resolved.
   */
  invocationOverrides?: Partial<Omit<GatewayInvocation, "source" | "agent" | "input">>
  /**
   * When `true` a failed step does not abort the remaining steps; the step's
   * result is recorded and the coordinator continues.  Defaults to `false`.
   */
  continueOnError?: boolean
}

/**
 * Plan passed to `runCoordinator` describing the ordered sequence of agents.
 */
export interface CoordinatorPlan {
  steps: CoordinatorStepDef[]
}

/**
 * Result returned by `runCoordinator`.
 */
export interface CoordinatorResult {
  /** `true` when all non-`continueOnError` steps finished successfully. */
  ok: boolean
  /** Final coordinator context including all step outputs and results. */
  context: CoordinatorContext
  /** The first fatal error if any step failed and `continueOnError` was not set. */
  error?: RunResult["error"]
}

// ---------------------------------------------------------------------------
// Implementation
// ---------------------------------------------------------------------------

/**
 * Runs a multi-step coordinator plan sequentially and returns the aggregated
 * result.  Steps are executed in declaration order; each step can read the
 * outputs of prior steps via `ctx.stepOutputs`.
 *
 * @param plan       Ordered list of steps.
 * @param input      Initial user input forwarded to the first step (and to
 *                   subsequent steps unless `mapInput` overrides it).
 * @param baseOptions `RunOptions` applied to every step unless overridden.
 * @param invocationBase  Base `GatewayInvocation` fields (workingDirectory,
 *                   allowedRoots, etc.) shared by all steps.
 */
export async function runCoordinator(
  plan: CoordinatorPlan,
  input: string,
  baseOptions: RunOptions = {},
  invocationBase: Omit<GatewayInvocation, "source" | "input" | "agent"> = {},
): Promise<CoordinatorResult> {
  const ctx: CoordinatorContext = {
    initialInput: input,
    stepOutputs: {},
    stepResults: {},
  }

  for (const step of plan.steps) {
    const stepInput = step.mapInput ? step.mapInput(ctx) : input
    const stepOptions: RunOptions = { ...baseOptions, ...(step.options ?? {}) }
    const invocation: GatewayInvocation = {
      ...invocationBase,
      ...(step.invocationOverrides ?? {}),
      source: "coordinator",
      agent: step.agent,
      input: stepInput,
    }

    const handle = runAgent(invocation, stepOptions)
    // Drain events so the run progresses (callers may subscribe via the handle
    // if they need per-step telemetry — here we just let them complete).
    for await (const _event of handle.events) {
      // no-op: events are available but we don't process them here
    }
    const result = await handle.result
    ctx.stepResults[step.id] = result

    if (result.ok) {
      ctx.stepOutputs[step.id] = result.output ?? ""
    } else if (!step.continueOnError) {
      return { ok: false, context: ctx, error: result.error }
    }
  }

  return { ok: true, context: ctx }
}
