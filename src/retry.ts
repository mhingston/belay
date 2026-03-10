import { BelayRuntimeError, isAbortError, isRecoverableRuntimeError } from "./errors.js"
import type { RetryPolicy, RuntimeError } from "./types.js"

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

export function resolveRetryDelayMs(policy: RetryPolicy, runtime: RuntimeError, attempt: number) {
  const retryAfterMs = runtime.details?.retryAfterMs
  if (typeof retryAfterMs === "number" && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    return { delayMs: retryAfterMs, strategy: "provider" as const }
  }

  const exponent = Math.max(0, attempt - 1)
  const computed = policy.initialDelayMs * policy.backoffFactor ** exponent
  return {
    delayMs: Math.min(policy.maxDelayMs, Math.round(computed)),
    strategy: "backoff" as const,
  }
}

export async function withRetry<T>(input: {
  signal: AbortSignal
  policy: RetryPolicy
  classify: (error: unknown) => RuntimeError
  execute: (attempt: number) => Promise<T>
  onRetry?: (event: {
    attempt: number
    nextAttempt: number
    delayMs: number
    strategy: "provider" | "backoff"
    error: RuntimeError
  }) => void
  onRecovered?: (event: { attempts: number }) => void
}): Promise<T> {
  let attempts = 0

  while (true) {
    if (input.signal.aborted) throw new DOMException("Aborted", "AbortError")
    attempts += 1

    try {
      const value = await input.execute(attempts)
      if (attempts > 1) input.onRecovered?.({ attempts })
      return value
    } catch (error) {
      if (isAbortError(error)) throw error
      const runtime = input.classify(error)
      const canRetry =
        input.policy.enabled &&
        attempts < input.policy.maxAttempts &&
        isRecoverableRuntimeError(runtime)

      if (!canRetry) throw new BelayRuntimeError(runtime)

      const { delayMs, strategy } = resolveRetryDelayMs(input.policy, runtime, attempts)
      input.onRetry?.({
        attempt: attempts,
        nextAttempt: attempts + 1,
        delayMs,
        strategy,
        error: runtime,
      })
      await sleep(delayMs, input.signal)
    }
  }
}
