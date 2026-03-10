import { mkdtemp, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { runAgent } from "../src/index.js"
import { applyRedaction, createRedactor } from "../src/secrets/redact.js"
import { branchSession, compactSession } from "../src/session/store.js"
import { runCoordinator } from "../src/coordination/index.js"
import type { PersistedSession } from "../src/types.js"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const agentsDir = path.join(root, "agents")

async function collect(handle: ReturnType<typeof runAgent>) {
  const events: string[] = []
  for await (const event of handle.events) events.push(event.type)
  const result = await handle.result
  return { events, result }
}

// ---------------------------------------------------------------------------
// Secret redaction unit tests
// ---------------------------------------------------------------------------

describe("applyRedaction", () => {
  it("redacts literal strings from nested values", () => {
    const result = applyRedaction(
      { token: "ghp_secret123", nested: { value: "prefix_ghp_secret123_suffix" } },
      [{ kind: "literal", value: "ghp_secret123" }],
    )
    expect(result).toEqual({
      token: "[REDACTED]",
      nested: { value: "prefix_[REDACTED]_suffix" },
    })
  })

  it("redacts via regex pattern", () => {
    const result = applyRedaction("my token is Bearer abc123xyz", [
      { kind: "regex", pattern: "Bearer \\S+", flags: "g", replacement: "Bearer [REDACTED]" },
    ])
    expect(result).toBe("my token is Bearer [REDACTED]")
  })

  it("redacts strings inside arrays", () => {
    const result = applyRedaction(["clean", "has secret_value here", "also clean"], [
      { kind: "literal", value: "secret_value" },
    ])
    expect(result).toEqual(["clean", "has [REDACTED] here", "also clean"])
  })

  it("returns non-string primitives unchanged", () => {
    expect(applyRedaction(42, [{ kind: "literal", value: "42" }])).toBe(42)
    expect(applyRedaction(true, [{ kind: "literal", value: "true" }])).toBe(true)
    expect(applyRedaction(null, [{ kind: "literal", value: "null" }])).toBeNull()
  })

  it("returns value unchanged when patterns array is empty", () => {
    const value = { token: "secret" }
    expect(applyRedaction(value, [])).toBe(value)
  })

  it("createRedactor returns identity when patterns is empty", () => {
    const redact = createRedactor([])
    const value = { x: "secret" }
    expect(redact(value)).toBe(value)
  })
})

describe("Secret redaction in gateway", () => {
  it("redacts configured literal secrets from tool output before history", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "belay-redact-"))
    await writeFile(path.join(dir, "secret.txt"), "token=MYSECRETTOKEN", "utf8")

    const events: Array<{ type: string; data: unknown }> = []
    const handle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: "read secret file",
        workingDirectory: dir,
        allowedRoots: [dir],
        metadata: {
          script: [
            { toolCalls: [{ name: "fs.read", args: { path: "secret.txt" } }] },
            { outputText: "done" },
          ],
        },
      },
      {
        agentsDir,
        permissionRules: [{ permission: "read", pattern: "**", action: "allow" }],
        secretPatterns: [{ kind: "literal", value: "MYSECRETTOKEN" }],
      },
    )

    for await (const event of handle.events) events.push({ type: event.type, data: event.data })
    const result = await handle.result
    expect(result.ok).toBe(true)

    const toolCompleted = events.find((e) => e.type === "tool.completed")
    const toolData = toolCompleted?.data as { result?: unknown }
    const resultStr = JSON.stringify(toolData?.result)
    expect(resultStr).not.toContain("MYSECRETTOKEN")
    expect(resultStr).toContain("[REDACTED]")
  })
})

// ---------------------------------------------------------------------------
// Session branching and compaction
// ---------------------------------------------------------------------------

const baseSession: PersistedSession = {
  id: "run_test",
  createdAt: "2024-01-01T00:00:00.000Z",
  updatedAt: "2024-01-01T00:00:00.000Z",
  kind: "agent",
  agent: "coding",
  model: "scripted.local",
  workingDirectory: "/tmp/test",
  allowedRoots: ["/tmp/test"],
  history: [
    { kind: "assistant-tool-calls", calls: [{ id: "c1", name: "fs.read", args: { path: "a.txt" } }] },
    { kind: "tool", callId: "c1", name: "fs.read", result: "content of a" },
    { kind: "assistant", content: "I read a.txt" },
  ],
  messages: [],
}

describe("branchSession", () => {
  it("creates a new session with a fresh ID", () => {
    const branched = branchSession(baseSession, 1)
    expect(branched.id).not.toBe(baseSession.id)
    expect(branched.id).toMatch(/^run_/)
  })

  it("retains history up to afterHistoryIndex inclusive", () => {
    const branched = branchSession(baseSession, 1)
    expect(branched.history).toHaveLength(2)
    expect(branched.history[0]).toEqual(baseSession.history[0])
    expect(branched.history[1]).toEqual(baseSession.history[1])
  })

  it("produces empty history when afterHistoryIndex is -1", () => {
    const branched = branchSession(baseSession, -1)
    expect(branched.history).toHaveLength(0)
  })

  it("clears messages so they are rebuilt on next run", () => {
    const branched = branchSession(baseSession, 2)
    expect(branched.messages).toHaveLength(0)
  })

  it("preserves agent, model, and workingDirectory from source", () => {
    const branched = branchSession(baseSession, 0)
    expect(branched.agent).toBe(baseSession.agent)
    expect(branched.model).toBe(baseSession.model)
    expect(branched.workingDirectory).toBe(baseSession.workingDirectory)
  })

  it("does not mutate the original session", () => {
    const originalLength = baseSession.history.length
    branchSession(baseSession, 1)
    expect(baseSession.history).toHaveLength(originalLength)
  })
})

describe("compactSession", () => {
  it("replaces history with a single compacted assistant entry", () => {
    const compacted = compactSession(baseSession, "previously read a.txt and got its content")
    expect(compacted.history).toHaveLength(1)
    expect(compacted.history[0].kind).toBe("assistant")
  })

  it("includes the summary text in the compacted entry", () => {
    const summary = "previously read a.txt and got its content"
    const compacted = compactSession(baseSession, summary)
    const entry = compacted.history[0] as { kind: "assistant"; content: string }
    expect(entry.content).toContain(summary)
  })

  it("clears messages so they are rebuilt on next run", () => {
    const compacted = compactSession(baseSession, "summary")
    expect(compacted.messages).toHaveLength(0)
  })

  it("preserves the session ID", () => {
    const compacted = compactSession(baseSession, "summary")
    expect(compacted.id).toBe(baseSession.id)
  })

  it("does not mutate the original session history", () => {
    const originalLength = baseSession.history.length
    compactSession(baseSession, "summary")
    expect(baseSession.history).toHaveLength(originalLength)
  })
})

// ---------------------------------------------------------------------------
// Coordinator
// ---------------------------------------------------------------------------

describe("runCoordinator", () => {
  it("runs steps in order and collects outputs", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "belay-coord-"))

    const result = await runCoordinator(
      {
        steps: [
          {
            id: "step1",
            agent: "coding",
            mapInput: () => "first step",
            options: { agentsDir },
            invocationOverrides: { metadata: { script: [{ outputText: "step1-output" }] } },
          },
          {
            id: "step2",
            agent: "coding",
            mapInput: (ctx) => `second step after: ${ctx.stepOutputs.step1}`,
            options: { agentsDir },
            invocationOverrides: { metadata: { script: [{ outputText: "step2-output" }] } },
          },
        ],
      },
      "initial-input",
      {},
      { workingDirectory: dir, allowedRoots: [dir] },
    )

    expect(result.ok).toBe(true)
    expect(result.context.stepOutputs.step1).toBe("step1-output")
    expect(result.context.stepOutputs.step2).toBe("step2-output")
    expect(result.context.initialInput).toBe("initial-input")
  })

  it("aborts on first step failure when continueOnError is false", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "belay-coord-fail-"))

    const result = await runCoordinator(
      {
        steps: [
          {
            id: "failing",
            agent: "coding",
            options: { agentsDir },
            invocationOverrides: { runLimits: { maxTurns: 0 }, metadata: { script: [{ outputText: "unreachable" }] } },
          },
          {
            id: "should-not-run",
            agent: "coding",
            options: { agentsDir },
            invocationOverrides: { metadata: { script: [{ outputText: "step2" }] } },
          },
        ],
      },
      "test",
      {},
      { workingDirectory: dir, allowedRoots: [dir] },
    )

    expect(result.ok).toBe(false)
    expect(result.context.stepResults.failing).toBeDefined()
    expect(result.context.stepResults["should-not-run"]).toBeUndefined()
  })

  it("continues after failure when continueOnError is true", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "belay-coord-continue-"))

    const result = await runCoordinator(
      {
        steps: [
          {
            id: "failing",
            agent: "coding",
            continueOnError: true,
            options: { agentsDir },
            invocationOverrides: { runLimits: { maxTurns: 0 }, metadata: { script: [{ outputText: "unreachable" }] } },
          },
          {
            id: "second",
            agent: "coding",
            options: { agentsDir },
            invocationOverrides: { metadata: { script: [{ outputText: "second-output" }] } },
          },
        ],
      },
      "test",
      {},
      { workingDirectory: dir, allowedRoots: [dir] },
    )

    expect(result.ok).toBe(true)
    expect(result.context.stepOutputs.second).toBe("second-output")
    expect(result.context.stepOutputs.failing).toBeUndefined()
  })
})
