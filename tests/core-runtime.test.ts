import { mkdtemp, readFile, readdir, realpath, stat, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { runAgent } from "../src/index.js"
import type { RunEvent } from "../src/types.js"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const agentsDir = path.join(root, "agents")

async function collect(handle: ReturnType<typeof runAgent>) {
  const events: string[] = []
  for await (const event of handle.events) events.push(event.type)
  const result = await handle.result
  return { events, result }
}

async function collectDetailed(handle: ReturnType<typeof runAgent>) {
  const events: RunEvent[] = []
  for await (const event of handle.events) events.push(event)
  const result = await handle.result
  return { events, result }
}

describe("Core runtime", () => {
  it("runs prompt -> tool -> finish in deterministic order", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "belay-"))
    await writeFile(path.join(dir, "note.txt"), "hello", "utf8")
    const handle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: "read note",
        workingDirectory: dir,
        allowedRoots: [dir],
        metadata: {
          script: [
            { toolCalls: [{ name: "fs.read", args: { path: "note.txt" } }] },
            { outputText: "done" },
          ],
        },
      },
      {
        agentsDir,
        permissionRules: [{ permission: "read", pattern: "**", action: "allow" }],
      },
    )
    const { events, result } = await collect(handle)
    expect(result.ok).toBe(true)
    expect(events).toContain("prompt.built")
    expect(events.indexOf("prompt.built")).toBeLessThan(events.indexOf("tool.called"))
    expect(events.indexOf("tool.called")).toBeLessThan(events.indexOf("tool.completed"))
    expect(events.indexOf("tool.completed")).toBeLessThan(events.indexOf("run.finished"))
  })

  it("denies writes without approval and leaves filesystem unchanged", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "belay-"))
    const target = path.join(dir, "out.txt")
    const handle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: "write file",
        workingDirectory: dir,
        allowedRoots: [dir],
        metadata: {
          script: [
            { toolCalls: [{ name: "fs.write", args: { path: "out.txt", content: "blocked" } }] },
          ],
        },
      },
      { agentsDir, permissionTimeoutMs: 5 },
    )
    const { result } = await collect(handle)
    await expect(stat(target)).rejects.toThrow()
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("permission.denied")
  })

  it("reports permission handler timeouts distinctly from denials", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "belay-"))
    const target = path.join(dir, "out.txt")
    const handle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: "write file",
        workingDirectory: dir,
        allowedRoots: [dir],
        metadata: {
          script: [{ toolCalls: [{ name: "fs.write", args: { path: "out.txt", content: "blocked" } }] }],
        },
      },
      {
        agentsDir,
        permissionTimeoutMs: 5,
        permissionHandler: async () => {
          await new Promise((resolve) => setTimeout(resolve, 20))
          return { kind: "approved", scope: "once" as const }
        },
      },
    )
    const { events, result } = await collectDetailed(handle)
    const resolved = events.find((event) => event.type === "permission.resolved")
    await expect(stat(target)).rejects.toThrow()
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("permission.timeout")
    expect(result.error?.phase).toBe("permission")
    expect(resolved?.data).toMatchObject({
      action: "ask",
      decision: { kind: "denied-no-approval-rule", reason: "Permission handler timed out" },
    })
  })

  it("loads per-agent permission rules and lets them override global rules", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "belay-"))
    const agents = await mkdtemp(path.join(os.tmpdir(), "belay-agents-"))
    const target = path.join(dir, "out.txt")
    await writeFile(
      path.join(agents, "sensitive.md"),
      `---
model: scripted.local
tools:
  - fs.write
skills: []
permission:
  - permission: write
    pattern: "**"
    action: deny
---

You are a sensitive agent.
`,
      "utf8",
    )
    const handle = runAgent(
      {
        source: "manual",
        agent: "sensitive",
        input: "write file",
        workingDirectory: dir,
        allowedRoots: [dir],
        metadata: {
          script: [{ toolCalls: [{ name: "fs.write", args: { path: "out.txt", content: "blocked" } }] }],
        },
      },
      {
        agentsDir: agents,
        permissionRules: [{ permission: "write", pattern: "**", action: "allow" }],
      },
    )
    const { result } = await collect(handle)
    await expect(stat(target)).rejects.toThrow()
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("permission.denied")
  })

  it("fails with context.overflow when the compacted prompt still exceeds the budget", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "belay-"))
    const long = "x".repeat(5000)
    const handle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: long,
        workingDirectory: dir,
        allowedRoots: [dir],
        maxInputTokens: 32,
      },
      { agentsDir },
    )
    const { result } = await collect(handle)
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("context.overflow")
  })

  it("fails fast when agent permission frontmatter is invalid", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "belay-"))
    const agents = await mkdtemp(path.join(os.tmpdir(), "belay-agents-"))
    await writeFile(
      path.join(agents, "broken.md"),
      `---
model: scripted.local
tools:
  - fs.read
skills: []
permission:
  - permission: 123
    pattern: "**"
    action: allow
---

You are a broken agent.
`,
      "utf8",
    )
    const handle = runAgent(
      {
        source: "manual",
        agent: "broken",
        input: "hello",
        workingDirectory: dir,
        allowedRoots: [dir],
      },
      { agentsDir: agents },
    )
    const { result } = await collect(handle)
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("config.invalid")
  })

  it("fails with tool.not_allowed before execution when the model requests an undeclared tool", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "belay-"))
    const handle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: "use blocked tool",
        workingDirectory: dir,
        allowedRoots: [dir],
        metadata: {
          script: [{ toolCalls: [{ name: "fs.delete", args: { path: "note.txt" } }] }],
        },
      },
      { agentsDir },
    )
    const { events, result } = await collect(handle)
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("tool.not_allowed")
    expect(events).not.toContain("tool.called")
    expect(events).toContain("run.failed")
  })

  it("fails with tool.validation_failed for invalid tool arguments", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "belay-"))
    const handle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: "read invalid path",
        workingDirectory: dir,
        allowedRoots: [dir],
        metadata: {
          script: [{ toolCalls: [{ name: "fs.read", args: { path: "" } }] }],
        },
      },
      { agentsDir },
    )
    const { events, result } = await collect(handle)
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("tool.validation_failed")
    expect(result.error?.phase).toBe("tool")
    expect(events).not.toContain("permission.requested")
    expect(events).not.toContain("tool.called")
  })

  it("emits tool execution failures with tool phase diagnostics", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "belay-"))
    const target = path.join(dir, "blocked")
    await writeFile(target, "", "utf8")
    const handle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: "write into a file path that will fail",
        workingDirectory: dir,
        allowedRoots: [dir],
        metadata: {
          script: [{ toolCalls: [{ name: "fs.write", args: { path: "blocked/child.txt", content: "hello" } }] }],
        },
      },
      {
        agentsDir,
        permissionRules: [{ permission: "write", pattern: "**", action: "allow" }],
      },
    )
    const { events, result } = await collectDetailed(handle)
    const completed = events.find((event) => event.type === "tool.completed")
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("tool.execution_failed")
    expect(result.error?.phase).toBe("tool")
    expect(completed?.data).toMatchObject({
      tool: "fs.write",
      ok: false,
      error: { code: "tool.execution_failed", phase: "tool" },
    })
  })

  it("supports cancellation through the shared RunHandle contract", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "belay-"))
    const handle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: "wait",
        workingDirectory: dir,
        allowedRoots: [dir],
        metadata: {
          script: [{ outputText: "late", delayMs: 200 }],
        },
      },
      { agentsDir },
    )
    setTimeout(() => void handle.cancel(), 20)
    const { events, result } = await collect(handle)
    expect(events).toContain("run.cancel.requested")
    expect(events).toContain("run.cancelled")
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("run.cancelled")
  })

  it("fails with run.limit_exceeded when maxTurns is exhausted", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "belay-"))
    await writeFile(path.join(dir, "note.txt"), "hello", "utf8")
    const handle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: "read note and continue",
        workingDirectory: dir,
        allowedRoots: [dir],
        runLimits: { maxTurns: 1 },
        metadata: {
          script: [
            { toolCalls: [{ name: "fs.read", args: { path: "note.txt" } }] },
            { outputText: "done" },
          ],
        },
      },
      {
        agentsDir,
        permissionRules: [{ permission: "read", pattern: "**", action: "allow" }],
      },
    )
    const { events, result } = await collectDetailed(handle)
    const limit = events.find((event) => event.type === "run.limit_exceeded")
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("run.limit_exceeded")
    expect(result.error?.details?.reason).toBe("maxTurns")
    expect(limit?.data).toMatchObject({ reason: "maxTurns" })
  })

  it("fails with run.limit_exceeded when maxToolCalls is exhausted", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "belay-"))
    await writeFile(path.join(dir, "a.txt"), "a", "utf8")
    await writeFile(path.join(dir, "b.txt"), "b", "utf8")
    const handle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: "read two files",
        workingDirectory: dir,
        allowedRoots: [dir],
        runLimits: { maxToolCalls: 1 },
        metadata: {
          script: [
            {
              toolCalls: [
                { name: "fs.read", args: { path: "a.txt" } },
                { name: "fs.read", args: { path: "b.txt" } },
              ],
            },
          ],
        },
      },
      {
        agentsDir,
        permissionRules: [{ permission: "read", pattern: "**", action: "allow" }],
      },
    )
    const { events, result } = await collectDetailed(handle)
    const limit = events.find((event) => event.type === "run.limit_exceeded")
    const completed = events.filter((event) => event.type === "tool.completed")
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("run.limit_exceeded")
    expect(result.error?.details?.reason).toBe("maxToolCalls")
    expect(limit?.data).toMatchObject({ reason: "maxToolCalls" })
    expect(completed).toHaveLength(1)
  })

  it("fails with run.limit_exceeded when maxRuntimeMs is exhausted", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "belay-"))
    await writeFile(path.join(dir, "note.txt"), "hello", "utf8")
    const handle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: "run too long",
        workingDirectory: dir,
        allowedRoots: [dir],
        runLimits: { maxRuntimeMs: 5 },
        metadata: {
          script: [
            { delayMs: 20, toolCalls: [{ name: "fs.read", args: { path: "note.txt" } }] },
            { outputText: "done" },
          ],
        },
      },
      {
        agentsDir,
        permissionRules: [{ permission: "read", pattern: "**", action: "allow" }],
      },
    )
    const { events, result } = await collectDetailed(handle)
    const limit = events.find((event) => event.type === "run.limit_exceeded")
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("run.limit_exceeded")
    expect(result.error?.details?.reason).toBe("maxRuntimeMs")
    expect(limit?.data).toMatchObject({ reason: "maxRuntimeMs" })
  })

  it("writes persisted JSONL traces and reports AGENTS resolution diagnostics", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-workspace-"))
    await writeFile(path.join(workspace, "AGENTS.md"), "workspace instructions", "utf8")
    const traces = await mkdtemp(path.join(os.tmpdir(), "belay-traces-"))
    const handle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: "hello",
        workingDirectory: workspace,
      },
      {
        agentsDir,
        tracesDir: traces,
      },
    )
    const events: Array<{ type: string; data: { workspaceInstructions?: { path: string | null } } }> = []
    for await (const event of handle.events) events.push({ type: event.type, data: event.data })
    const result = await handle.result
    expect(result.ok).toBe(true)
    const prompt = events.find((event) => event.type === "prompt.built")
    expect(prompt?.data.workspaceInstructions.path).toBe(await realpath(path.join(workspace, "AGENTS.md")))
    const [runDir] = await readdir(path.join(traces, ".runs"))
    const trace = await readFile(path.join(traces, ".runs", runDir, "run.jsonl"), "utf8")
    expect(trace).toContain("\"run.started\"")
    expect(trace).not.toContain("\"llm.called\"")
  })
})
