import type { PermissionCache, PermissionDecision, PermissionRequest } from "../types.js"

function normalizeValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map((item) => normalizeValue(item))
  if (!value || typeof value !== "object") return value

  return Object.keys(value)
    .sort()
    .reduce<Record<string, unknown>>((normalized, key) => {
      normalized[key] = normalizeValue((value as Record<string, unknown>)[key])
      return normalized
    }, {})
}

export function createPermissionCacheKey(request: PermissionRequest) {
  return JSON.stringify({
    sessionId: request.sessionId,
    kind: request.kind,
    tool: request.tool,
    pattern: request.pattern ?? null,
    args: normalizeValue(request.args),
  })
}

export class SessionPermissionCache implements PermissionCache {
  readonly #entries = new Map<string, PermissionDecision>()

  get(request: PermissionRequest) {
    return this.#entries.get(createPermissionCacheKey(request))
  }

  set(request: PermissionRequest, decision: PermissionDecision) {
    this.#entries.set(createPermissionCacheKey(request), decision)
  }

  snapshot() {
    return [...this.#entries.entries()].map(([key, decision]) => ({ key, decision }))
  }

  restore(entries: Array<{ key: string; decision: PermissionDecision }>) {
    this.#entries.clear()
    for (const entry of entries) this.#entries.set(entry.key, entry.decision)
  }

  static fromSnapshot(entries: Array<{ key: string; decision: PermissionDecision }>) {
    const cache = new SessionPermissionCache()
    cache.restore(entries)
    return cache
  }
}
