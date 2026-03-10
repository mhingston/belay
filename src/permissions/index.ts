import { minimatch } from "minimatch"
import type { EventBus } from "../events/bus.js"
import { fail } from "../errors.js"
import type {
  Agent,
  PermissionCache,
  PermissionAction,
  PermissionDecision,
  PermissionHandler,
  PermissionRequest,
  PermissionRuleset,
} from "../types.js"

function lastMatch(request: PermissionRequest, rules: PermissionRuleset): PermissionAction | undefined {
  let action: PermissionAction | undefined
  const patterns = Array.isArray(request.pattern) ? request.pattern : [request.pattern ?? ""]
  for (const rule of rules) {
    if (rule.permission !== request.kind) continue
    if (patterns.some((item) => minimatch(item, rule.pattern, { dot: true }))) action = rule.action
  }
  return action
}

async function withTimeout<T>(promise: Promise<T>, ms: number) {
  return await Promise.race<T>([
    promise,
    new Promise<T>((_, reject) => setTimeout(() => reject(new Error("permission-timeout")), ms)),
  ])
}

export async function resolvePermission(input: {
  bus: EventBus
  request: PermissionRequest
  handler?: PermissionHandler
  cache?: PermissionCache
  rules?: PermissionRuleset
  agent?: Agent
  timeoutMs: number
}) {
  const rules = [...(input.rules ?? []), ...(input.agent?.permission ?? [])]
  input.bus.emit({
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    parentId: null,
    type: "permission.requested",
    data: { request: input.request },
  })

  const action = lastMatch(input.request, rules) ?? "ask"
  let decision: PermissionDecision
  let timedOut = false
  let cached = false
  const cachedDecision = input.cache?.get(input.request)

  if (action === "allow") {
    decision = { kind: "approved", scope: "once" }
  } else if (action === "deny") {
    decision = { kind: "denied-no-approval-rule", reason: "Denied by ruleset" }
  } else if (cachedDecision) {
    decision = cachedDecision
    cached = true
  } else if (!input.handler) {
    decision = { kind: "denied-no-approval-rule", reason: "No permission handler configured" }
  } else {
    try {
      decision = await withTimeout(
        input.handler(input.request, { sessionId: input.request.sessionId, agent: input.agent?.name }),
        input.timeoutMs,
      )
    } catch {
      decision = { kind: "denied-no-approval-rule", reason: "Permission handler timed out" }
      timedOut = true
    }
    if (decision.kind === "approved" && decision.scope === "session") input.cache?.set(input.request, decision)
  }

  input.bus.emit({
    id: crypto.randomUUID(),
    timestamp: new Date().toISOString(),
    parentId: null,
    type: "permission.resolved",
    data: { request: input.request, action, decision, cached },
  })

  if (decision.kind === "approved") return decision
  if (timedOut) {
    fail("permission.timeout", decision.reason ?? "Permission timed out", "permission", false, { request: input.request })
  }
  fail("permission.denied", decision.reason ?? "Permission denied", "permission", false, { request: input.request })
}
