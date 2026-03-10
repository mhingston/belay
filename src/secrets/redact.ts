/**
 * Secret redaction: scrubs configured patterns from tool output before it is
 * added to session history and forwarded to the model.  All patterns are
 * evaluated at apply-time so the function is pure and deterministic.
 */

export interface LiteralRedactPattern {
  kind: "literal"
  value: string
  replacement?: string
}

export interface RegexRedactPattern {
  kind: "regex"
  pattern: string
  flags?: string
  replacement?: string
}

export type RedactPattern = LiteralRedactPattern | RegexRedactPattern

const DEFAULT_REPLACEMENT = "[REDACTED]"

interface CompiledPattern {
  regex: RegExp
  replacement: string
}

function compile(pattern: RedactPattern): CompiledPattern {
  if (pattern.kind === "literal") {
    return {
      regex: new RegExp(pattern.value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "g"),
      replacement: pattern.replacement ?? DEFAULT_REPLACEMENT,
    }
  }
  return {
    regex: new RegExp(pattern.pattern, pattern.flags ?? "g"),
    replacement: pattern.replacement ?? DEFAULT_REPLACEMENT,
  }
}

function redactString(value: string, compiled: CompiledPattern[]): string {
  let result = value
  for (const p of compiled) {
    result = result.replace(p.regex, p.replacement)
  }
  return result
}

function redactDeep(value: unknown, compiled: CompiledPattern[]): unknown {
  if (typeof value === "string") return redactString(value, compiled)
  if (Array.isArray(value)) return value.map((item) => redactDeep(item, compiled))
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, redactDeep(v, compiled)]),
    )
  }
  return value
}

/**
 * Applies all configured redaction patterns to `value` and returns the
 * scrubbed copy.  The original value is never mutated.  Returns `value`
 * unchanged when `patterns` is empty.
 */
export function applyRedaction(value: unknown, patterns: RedactPattern[]): unknown {
  if (!patterns.length) return value
  const compiled = patterns.map(compile)
  return redactDeep(value, compiled)
}

/**
 * Compiles a set of patterns once and returns a bound redact function.
 * Useful when the same pattern set is applied repeatedly (e.g. per run).
 */
export function createRedactor(patterns: RedactPattern[]): (value: unknown) => unknown {
  if (!patterns.length) return (v) => v
  const compiled = patterns.map(compile)
  return (value: unknown) => redactDeep(value, compiled)
}
