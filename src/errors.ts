import type { RuntimeError, RuntimeErrorCode } from "./types.js"

export class BelayRuntimeError extends Error {
  runtime: RuntimeError

  constructor(runtime: RuntimeError) {
    super(runtime.message)
    this.name = "BelayRuntimeError"
    this.runtime = runtime
  }
}

export function fail(
  code: RuntimeErrorCode,
  message: string,
  phase: RuntimeError["phase"],
  retryable = false,
  details?: Record<string, unknown>,
): never {
  throw new BelayRuntimeError({ code, message, phase, retryable, details })
}

function readNumber(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined
}

function readString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined
}

function extractHeaders(value: unknown): Record<string, string> {
  if (!value || typeof value !== "object") return {}
  return Object.fromEntries(
    Object.entries(value as Record<string, unknown>)
      .map(([key, entry]) => [key.toLowerCase(), readString(entry)])
      .filter((entry): entry is [string, string] => Boolean(entry[1])),
  )
}

function extractErrorMetadata(error: unknown) {
  if (!error || typeof error !== "object") {
    return { status: undefined, code: undefined, headers: {} as Record<string, string>, retryAfterMs: undefined }
  }

  const record = error as Record<string, unknown>
  const headers = extractHeaders(record.headers)
  const retryAfterMs =
    readNumber(record.retryAfterMs) ??
    readNumber(record["retry-after-ms"]) ??
    readNumber(record.retry_after_ms) ??
    readNumber(record.response && typeof record.response === "object" ? (record.response as Record<string, unknown>).retryAfterMs : undefined)
  const status =
    readNumber(record.status) ??
    readNumber(record.statusCode) ??
    readNumber(record.response && typeof record.response === "object" ? (record.response as Record<string, unknown>).status : undefined)
  const code = readString(record.code)

  return { status, code, headers, retryAfterMs }
}

function includesOneOf(message: string, parts: string[]) {
  const normalized = message.toLowerCase()
  return parts.some((part) => normalized.includes(part))
}

const NETWORK_ERROR_CODES = new Set([
  "ECONNABORTED",
  "ECONNRESET",
  "ECONNREFUSED",
  "EHOSTUNREACH",
  "ENETDOWN",
  "ENETRESET",
  "ENETUNREACH",
  "EPIPE",
  "ETIMEDOUT",
  "EAI_AGAIN",
])

const NON_RECOVERABLE_CODES = new Set<RuntimeErrorCode>([
  "context.overflow",
  "command.failed",
  "permission.denied",
  "permission.timeout",
  "tool.not_allowed",
  "tool.validation_failed",
  "run.limit_exceeded",
  "run.cancelled",
  "config.invalid",
  "plugin.incompatible",
])

function parseRetryAfterMs(headers: Record<string, string>, explicit?: number) {
  if (explicit && explicit > 0) return explicit

  const retryAfterMs = headers["retry-after-ms"]
  if (retryAfterMs) {
    const parsed = Number(retryAfterMs)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }

  const retryAfter = headers["retry-after"]
  if (!retryAfter) return undefined

  const seconds = Number(retryAfter)
  if (Number.isFinite(seconds) && seconds > 0) return seconds * 1_000

  const timestamp = Date.parse(retryAfter)
  if (Number.isFinite(timestamp)) {
    const delay = timestamp - Date.now()
    if (delay > 0) return delay
  }

  return undefined
}

function isRecoverableProviderFailure(error: unknown, message: string) {
  const { status, code, headers, retryAfterMs } = extractErrorMetadata(error)
  if (retryAfterMs || headers["retry-after-ms"] || headers["retry-after"]) return true
  if (status != null && [400, 401, 403, 404, 413, 422].includes(status)) return false
  if (status != null && [408, 409, 425, 429, 500, 502, 503, 504].includes(status)) return true
  if (code && NETWORK_ERROR_CODES.has(code.toUpperCase())) return true
  if (
    includesOneOf(message, [
      "auth",
      "unauthorized",
      "forbidden",
      "api key",
      "invalid credentials",
      "invalid request",
      "bad request",
      "context overflow",
      "context length",
      "context window",
      "token limit",
    ])
  ) {
    return false
  }
  return true
}

function isRecoverableToolFailure(error: unknown, message: string) {
  const { code } = extractErrorMetadata(error)
  if (code && NETWORK_ERROR_CODES.has(code.toUpperCase())) return true
  if (includesOneOf(message, ["timeout", "temporar", "temporarily", "connection reset", "socket hang up", "network", "rate limit", "service unavailable"])) {
    return true
  }
  return false
}

function attachRetryDetails(runtime: RuntimeError, error: unknown): RuntimeError {
  const { status, code, headers, retryAfterMs } = extractErrorMetadata(error)
  const resolvedRetryAfterMs = parseRetryAfterMs(headers, retryAfterMs)
  const details = {
    ...(runtime.details ?? {}),
    ...(status != null ? { status } : {}),
    ...(code ? { providerCode: code } : {}),
    ...(Object.keys(headers).length ? { headers } : {}),
    ...(resolvedRetryAfterMs != null ? { retryAfterMs: resolvedRetryAfterMs } : {}),
  }
  return Object.keys(details).length ? { ...runtime, details } : runtime
}

export function isRecoverableRuntimeError(runtime: RuntimeError): boolean {
  if (NON_RECOVERABLE_CODES.has(runtime.code)) return false
  return runtime.retryable
}

export function toProviderRuntimeError(error: unknown): RuntimeError {
  if (error instanceof BelayRuntimeError) return error.runtime
  if (isAbortError(error)) {
    return {
      code: "run.cancelled",
      message: "Run cancelled",
      phase: "system",
      retryable: false,
    }
  }

  const message = error instanceof Error ? error.message : String(error)
  return attachRetryDetails(
    {
      code: "llm.provider_error",
      message,
      phase: "llm",
      retryable: isRecoverableProviderFailure(error, message),
    },
    error,
  )
}

export function toRuntimeError(error: unknown): RuntimeError {
  if (error instanceof BelayRuntimeError) return error.runtime
  if (isAbortError(error)) {
    return {
      code: "run.cancelled",
      message: "Run cancelled",
      phase: "system",
      retryable: false,
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  return attachRetryDetails(
    {
      code: "tool.execution_failed",
      message,
      phase: "tool",
      retryable: isRecoverableToolFailure(error, message),
    },
    error,
  )
}

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException
    ? error.name === "AbortError"
    : error instanceof Error && error.name === "AbortError"
}

export function exitCodeFor(result: { ok: boolean; error?: RuntimeError }): number {
  if (result.ok) return 0
  if (!result.error) return 4
  if (["permission.denied", "permission.timeout", "run.cancelled"].includes(result.error.code)) return 2
  if (["config.invalid"].includes(result.error.code)) return 3
  return 4
}
