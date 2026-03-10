import { execFile } from "node:child_process"
import { mkdir, mkdtemp, readFile, readdir, realpath, symlink, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it, vi } from "vitest"
import { z } from "zod"
import { runCli, usageText } from "../src/cli-app.js"
import { toRuntimeError } from "../src/errors.js"
import { parseSlashCommand } from "../src/commands/slash.js"
import {
  createGitWorktreePlugin,
  createToolSandbox,
  loadPersistedSession,
  resumeSession,
  runAgent,
  runAgentTurn,
  runChatSession,
  runWorkflow,
} from "../src/index.js"
import { withRetry } from "../src/retry.js"
import type { PersistedSession, Plugin, RunEvent, ToolSandbox } from "../src/types.js"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
const defaultAgentsDir = path.join(root, "agents")

function runGit(cwd: string, args: string[]) {
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile("git", args, { cwd }, (error, stdout, stderr) => {
      if (error) {
        reject(Object.assign(error, { stdout, stderr }))
        return
      }
      resolve({ stdout, stderr })
    })
  })
}

async function initGitRepository(workspace: string) {
  await runGit(workspace, ["init", "-b", "main"])
  await runGit(workspace, ["config", "user.email", "belay-tests@example.com"])
  await runGit(workspace, ["config", "user.name", "Belay Tests"])
}

async function waitFor<T>(read: () => T | undefined, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    const value = read()
    if (value !== undefined) return value
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  throw new Error("Timed out waiting for test condition")
}

async function collectDetailed(handle: ReturnType<typeof runAgent>) {
  const events: RunEvent[] = []
  for await (const event of handle.events) events.push(event)
  const result = await handle.result
  return { events, result }
}

describe("CLI branding", () => {
  it("uses belay as the default command name in usage output", () => {
    expect(usageText()).toContain("belay run <agent> <prompt>")
    expect(usageText()).not.toContain("ai run <agent> <prompt>")
  })

  it("always returns canonical belay usage text", () => {
    expect(usageText()).toContain("belay run <agent> <prompt>")
    expect(usageText()).toContain("belay chat [agent]")
    expect(usageText()).toContain("belay listen [agent]")
    expect(usageText()).toContain('default to agent "coding"')
    expect(usageText()).toContain("--script <file>  Load a scripted transcript from JSON")
    expect(usageText()).toContain("--no-agents      Disable workspace AGENTS.md loading")
    expect(usageText()).toContain("--trigger-port <port>  Expose a chat trigger HTTP endpoint")
    expect(usageText()).toContain("--resume <runId> Resume a persisted chat session by its session ID")
    expect(usageText()).toContain("-h, --help       Show this help text")
  })

  it("returns canonical belay usage when no arguments are provided", async () => {
    const stdout: string[] = []
    const stderr: string[] = []
    const exitCode = await runCli(["node", "/tmp/belay"], {
      stdout: (message) => stdout.push(message),
      stderr: (message) => stderr.push(message),
    })

    expect(exitCode).toBe(3)
    expect(stdout).toEqual([])
    expect(stderr).toHaveLength(1)
    expect(stderr[0]).toContain("belay workflow <name> [prompt]")
  })

  it("prints help to stdout for explicit help commands", async () => {
    const stdout: string[] = []
    const stderr: string[] = []

    await expect(
      runCli(["node", "/tmp/belay", "--help"], {
        stdout: (message) => stdout.push(message),
        stderr: (message) => stderr.push(message),
      }),
    ).resolves.toBe(0)

    expect(stderr).toEqual([])
    expect(stdout).toHaveLength(1)
    expect(stdout[0]).toContain("belay logs [dir]")
    expect(stdout[0]).toContain("belay chat [agent]")
    expect(stdout[0]).toContain("--allow-read     Auto-allow matching read requests for this invocation")
  })

  it("defaults chat mode to the coding agent when no agent is provided", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-cli-chat-default-agent-"))
    const agentsDir = path.join(workspace, "agents")
    const stdout: string[] = []
    const stderr: string[] = []
    await mkdir(agentsDir, { recursive: true })
    await writeFile(
      path.join(agentsDir, "coding.md"),
      `---
model: scripted.local
tools: []
skills: []
---

Echo the prompt.
`,
      "utf8",
    )

    await expect(
      runCli(["node", "/tmp/belay", "chat", "--cwd", workspace], {
        stdout: (message) => stdout.push(message),
        stderr: (message) => stderr.push(message),
        prompt: async () => "/exit",
      }),
    ).resolves.toBe(0)

    expect(stderr).toEqual([])
    expect(stdout).toContain("Interactive chat with coding. Type /help for slash commands, /exit to quit.")
  })

  it("supports long-running chat mode with session-scoped interactive approvals", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-cli-chat-"))
    const agentsDir = path.join(workspace, "agents")
    const scriptFile = path.join(workspace, "script.json")
    const stdout: string[] = []
    const stderr: string[] = []
    const prompts: string[] = []
    const responses = ["read note", "a", "read again", "/exit"]
    await mkdir(agentsDir, { recursive: true })
    await writeFile(path.join(workspace, "note.txt"), "hello", "utf8")
    await writeFile(
      path.join(agentsDir, "coding.md"),
      `---
model: scripted.local
tools:
  - fs.read
skills: []
---

Read the requested note.
`,
      "utf8",
    )
    await writeFile(
      scriptFile,
      JSON.stringify([
        { toolCalls: [{ name: "fs.read", args: { path: "note.txt" } }] },
        { outputText: "done" },
      ]),
      "utf8",
    )

    await expect(
      runCli(["node", "/tmp/belay", "chat", "coding", "--cwd", workspace, "--script", scriptFile], {
        stdout: (message) => stdout.push(message),
        stderr: (message) => stderr.push(message),
        prompt: async (message) => {
          prompts.push(message)
          return responses.shift() ?? null
        },
      }),
    ).resolves.toBe(0)

    expect(stderr).toEqual([])
    expect(stdout).toContain("Interactive chat with coding. Type /help for slash commands, /exit to quit.")
    expect(stdout.filter((message) => message === "done")).toHaveLength(2)
    expect(prompts.filter((message) => message.includes("Approve?"))).toHaveLength(1)
  })

  it("resumes persisted chat sessions from --resume and restores session approvals", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-cli-chat-resume-"))
    const agentsDir = path.join(workspace, "agents")
    const scriptFile = path.join(workspace, "script.json")
    const firstStdout: string[] = []
    const firstStderr: string[] = []
    const firstPrompts: string[] = []
    await mkdir(agentsDir, { recursive: true })
    await writeFile(path.join(workspace, "note.txt"), "hello", "utf8")
    await writeFile(
      path.join(agentsDir, "resume-agent.md"),
      `---
model: scripted.local
tools:
  - fs.read
skills: []
---

Read the requested note.
`,
      "utf8",
    )
    await writeFile(
      scriptFile,
      JSON.stringify([
        { toolCalls: [{ name: "fs.read", args: { path: "note.txt" } }] },
        { outputText: "done" },
      ]),
      "utf8",
    )

    await expect(
      runCli(["node", "/tmp/belay", "chat", "resume-agent", "--cwd", workspace, "--script", scriptFile], {
        stdout: (message) => firstStdout.push(message),
        stderr: (message) => firstStderr.push(message),
        prompt: async (message) => {
          firstPrompts.push(message)
          if (message === "belay> ") return firstPrompts.filter((entry) => entry === "belay> ").length === 1 ? "read note" : "/exit"
          if (message.includes("Approve?")) return "a"
          return null
        },
      }),
    ).resolves.toBe(0)

    expect(firstStderr).toEqual([])
    expect(firstStdout.filter((message) => message === "done")).toHaveLength(1)
    expect(firstPrompts.filter((message) => message.includes("Approve?"))).toHaveLength(1)

    const runsDir = path.join(workspace, ".runs")
    const [firstRunDir] = await readdir(runsDir)
    const persistedSession = JSON.parse(
      await readFile(path.join(runsDir, firstRunDir, "session.json"), "utf8"),
    ) as PersistedSession

    const resumedStdout: string[] = []
    const resumedStderr: string[] = []
    const resumedPrompts: string[] = []

    await expect(
      runCli(["node", "/tmp/belay", "chat", "--cwd", workspace, "--script", scriptFile, "--resume", persistedSession.id], {
        stdout: (message) => resumedStdout.push(message),
        stderr: (message) => resumedStderr.push(message),
        prompt: async (message) => {
          resumedPrompts.push(message)
          if (message === "belay> ") return resumedPrompts.filter((entry) => entry === "belay> ").length === 1 ? "read again" : "/exit"
          return null
        },
      }),
    ).resolves.toBe(0)

    expect(resumedStderr).toEqual([])
    expect(resumedStdout).toContain("Interactive chat with resume-agent. Type /help for slash commands, /exit to quit.")
    expect(resumedStdout.filter((message) => message === "done")).toHaveLength(1)
    expect(resumedPrompts.filter((message) => message.includes("Approve?"))).toHaveLength(0)
  })

  it("runs background HTTP triggers in isolated sessions without reusing chat approvals", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-cli-chat-trigger-http-"))
    const agentsDir = path.join(workspace, "agents")
    const scriptFile = path.join(workspace, "script.json")
    const stdout: string[] = []
    const stderr: string[] = []
    const prompts: string[] = []
    let releaseExit = () => {}
    const exitReady = new Promise<void>((resolve) => {
      releaseExit = resolve
    })

    await mkdir(agentsDir, { recursive: true })
    await writeFile(path.join(workspace, "note.txt"), "hello", "utf8")
    await writeFile(
      path.join(agentsDir, "coding.md"),
      `---
model: scripted.local
tools:
  - fs.read
skills: []
---

Read the requested note.
`,
      "utf8",
    )
    await writeFile(
      scriptFile,
      JSON.stringify([
        { toolCalls: [{ name: "fs.read", args: { path: "note.txt" } }] },
        { outputText: "done" },
      ]),
      "utf8",
    )

    const runPromise = runCli(["node", "/tmp/belay", "chat", "coding", "--cwd", workspace, "--script", scriptFile, "--trigger-port", "0"], {
      stdout: (message) => stdout.push(message),
      stderr: (message) => stderr.push(message),
      prompt: async (message) => {
        prompts.push(message)
        if (message === "belay> " && prompts.filter((entry) => entry === "belay> ").length === 1) return "read note"
        if (message.includes("Approve?")) return "a"
        if (message === "belay> ") {
          await exitReady
          return "/exit"
        }
        return null
      },
    })

    const endpointLine = await waitFor(() => stdout.find((message) => message.startsWith("Background trigger endpoint: ")))
    await waitFor(() => (stdout.includes("done") ? true : undefined))
    const endpoint = endpointLine.replace("Background trigger endpoint: ", "")
    const response = await fetch(endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ input: "read note" }),
    })

    expect(response.status).toBe(202)
    releaseExit()

    await expect(runPromise).resolves.toBe(0)

    expect(stderr).toEqual([])
    expect(stdout).toContain("Interactive chat with coding. Type /help for slash commands, /exit to quit.")
    expect(stdout).toContain("[background trigger] Error (permission.denied): No permission handler configured")
    expect(stdout.filter((message) => message === "done")).toHaveLength(1)
    expect(prompts.filter((message) => message.includes("Approve?"))).toHaveLength(1)
  })

  it("streams stdin triggers through listener mode and resumes the default session", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-cli-listen-"))
    const agentsDir = path.join(workspace, "agents")
    const stdout: string[] = []
    const stderr: string[] = []
    await mkdir(agentsDir, { recursive: true })
    await writeFile(
      path.join(agentsDir, "coding.md"),
      `---
model: scripted.local
tools: []
skills: []
---

Echo the trigger input.
`,
      "utf8",
    )

    await expect(
      runCli(["node", "/tmp/belay", "listen", "coding", "--cwd", workspace], {
        stdout: (message) => stdout.push(message),
        stderr: (message) => stderr.push(message),
        stdin: (async function* () {
          yield "first trigger"
          yield "second trigger"
        })(),
      }),
    ).resolves.toBe(0)

    expect(stderr).toEqual([])
    expect(stdout).toHaveLength(2)
    const [first, second] = stdout.map((message) => JSON.parse(message) as { type: string; sessionId: string; output: string })
    expect(first.type).toBe("trigger.completed")
    expect(first.output).toBe("Echo: first trigger")
    expect(second.type).toBe("trigger.completed")
    expect(second.output).toBe("Echo: second trigger")
    expect(second.sessionId).toBe(first.sessionId)
  })

  it("defaults listener mode to the coding agent when no agent is provided", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-cli-listen-default-agent-"))
    const agentsDir = path.join(workspace, "agents")
    const stdout: string[] = []
    const stderr: string[] = []
    await mkdir(agentsDir, { recursive: true })
    await writeFile(
      path.join(agentsDir, "coding.md"),
      `---
model: scripted.local
tools: []
skills: []
---

Echo the trigger input.
`,
      "utf8",
    )

    await expect(
      runCli(["node", "/tmp/belay", "listen", "--cwd", workspace], {
        stdout: (message) => stdout.push(message),
        stderr: (message) => stderr.push(message),
        stdin: (async function* () {
          yield "default trigger"
        })(),
      }),
    ).resolves.toBe(0)

    expect(stderr).toEqual([])
    expect(stdout).toHaveLength(1)
    expect(JSON.parse(stdout[0])).toMatchObject({
      type: "trigger.completed",
      agent: "coding",
      output: "Echo: default trigger",
    })
  })

  it("reads logs from the configured tracesDir", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-cli-logs-"))
    const customTracesDir = path.join(workspace, "custom-traces")
    const stdout: string[] = []
    const stderr: string[] = []
    await writeFile(path.join(workspace, "belay.config.json"), JSON.stringify({ tracesDir: "./custom-traces" }), "utf8")

    const handle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: "hello",
        workingDirectory: workspace,
      },
      {
        agentsDir: defaultAgentsDir,
      },
    )

    const { result } = await collectDetailed(handle)
    expect(result).toMatchObject({ ok: true, output: "Echo: hello" })

    await expect(
      runCli(["node", "/tmp/belay", "logs", workspace], {
        stdout: (message) => stdout.push(message),
        stderr: (message) => stderr.push(message),
      }),
    ).resolves.toBe(0)

    expect(stderr).toEqual([])
    expect(stdout).toHaveLength(1)
    expect(stdout[0]).toContain(path.join(customTracesDir, ".runs"))
    expect(stdout[0]).toMatch(/run\.jsonl$/)
  })

  it("treats workflow prompts as optional when flags follow the workflow name", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-cli-workflow-"))
    const agentsDir = path.join(workspace, "agents")
    const workflowsDir = path.join(workspace, "workflows")
    const stdout: string[] = []
    const stderr: string[] = []
    await mkdir(agentsDir, { recursive: true })
    await mkdir(workflowsDir, { recursive: true })
    await writeFile(
      path.join(agentsDir, "coding.md"),
      `---
model: scripted.local
tools: []
skills: []
---

Echo.
`,
      "utf8",
    )
    await writeFile(
      path.join(workflowsDir, "triage.json"),
      JSON.stringify({ steps: [{ id: "inspect", agent: "coding" }] }, null, 2),
      "utf8",
    )

    await expect(
      runCli(["node", "/tmp/belay", "workflow", "triage", "--cwd", workspace], {
        stdout: (message) => stdout.push(message),
        stderr: (message) => stderr.push(message),
      }),
    ).resolves.toBe(0)

    expect(stderr).toEqual([])
    expect(stdout).toEqual(["Echo: "])
  })

  it("reports invalid scripted transcripts as config errors instead of crashing", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-cli-script-"))
    const agentsDir = path.join(workspace, "agents")
    const badScript = path.join(workspace, "bad.json")
    const stdout: string[] = []
    const stderr: string[] = []
    await mkdir(agentsDir, { recursive: true })
    await writeFile(
      path.join(agentsDir, "coding.md"),
      `---
model: scripted.local
tools: []
skills: []
---

Echo.
`,
      "utf8",
    )
    await writeFile(badScript, "{bad json", "utf8")

    await expect(
      runCli(["node", "/tmp/belay", "run", "coding", "hello", "--cwd", workspace, "--script", badScript], {
        stdout: (message) => stdout.push(message),
        stderr: (message) => stderr.push(message),
      }),
    ).resolves.toBe(3)

    expect(stdout).toEqual([])
    expect(stderr).toHaveLength(1)
    expect(JSON.parse(stderr[0])).toMatchObject({
      code: "config.invalid",
      phase: "config",
    })
  })
})

describe("Skills loading", () => {
  it("loads markdown skills in declared order and reports them in prompt diagnostics", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-"))
    const customAgents = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-agents-"))
    const skillsDir = path.join(workspace, "skills")

    await writeFile(
      path.join(customAgents, "skilled.md"),
      `---
model: scripted.local
tools:
  - fs.read
skills:
  - first-skill
  - second-skill
---

You are a skilled agent.
`,
      "utf8",
    )
    await mkdir(path.join(skillsDir, "first-skill"), { recursive: true })
    await writeFile(
      path.join(skillsDir, "first-skill", "SKILL.md"),
      `---
name: first-skill
description: First skill
---

Use the first skill.
`,
      "utf8",
    )
    await mkdir(path.join(skillsDir, "second-skill"), { recursive: true })
    await writeFile(
      path.join(skillsDir, "second-skill", "SKILL.md"),
      `---
name: second-skill
description: Second skill
---

Use the second skill.
`,
      "utf8",
    )

    const handle = runAgent(
      {
        source: "manual",
        agent: "skilled",
        input: "hello",
        workingDirectory: workspace,
      },
      {
        agentsDir: customAgents,
      },
    )

    const { events, result } = await collectDetailed(handle)
    expect(result.ok).toBe(true)
    const prompt = events.find((event) => event.type === "prompt.built")
    expect(prompt?.data).toMatchObject({
      order: [
        "core runtime system instructions",
        "workspace AGENTS.md",
        "agent prompt",
        "agent skills",
        "invocation metadata",
        "user input",
      ],
      skillInstructions: [
        { name: "first-skill", description: "First skill" },
        { name: "second-skill", description: "Second skill" },
      ],
    })
  })

  it("fails fast when a declared skill is missing", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-"))
    const customAgents = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-agents-"))

    await writeFile(
      path.join(customAgents, "skilled.md"),
      `---
model: scripted.local
tools:
  - fs.read
skills:
  - missing-skill
---

You are a skilled agent.
`,
      "utf8",
    )

    const handle = runAgent(
      {
        source: "manual",
        agent: "skilled",
        input: "hello",
        workingDirectory: workspace,
      },
      {
        agentsDir: customAgents,
      },
    )

    const { result } = await collectDetailed(handle)
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("config.invalid")
  })
})

describe("Plugin host", () => {
  it("loads injected plugin tools when plugin hosting is enabled", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-plugin-plugin-"))
    const agentsDir = await mkdtemp(path.join(os.tmpdir(), "belay-plugin-plugin-agents-"))
    const plugin: Plugin = {
      name: "echo-plugin",
      tools: [
        {
          name: "plugin.echo",
          description: "Echo input",
          parameters: z.object({ text: z.string() }),
          idempotent: true,
          toPermissionRequest: async (args, ctx) => ({
            kind: "custom-tool",
            tool: "plugin.echo",
            args,
            sessionId: ctx.runId,
            pattern: "plugin.echo",
          }),
          execute: async (args) => ({ echoed: z.object({ text: z.string() }).parse(args).text }),
        },
      ],
    }
    await writeFile(
      path.join(agentsDir, "plugin-agent.md"),
      `---
model: scripted.local
tools:
  - plugin.echo
skills: []
---

You use a plugin tool.
`,
      "utf8",
    )

    const handle = runAgent(
      {
        source: "manual",
        agent: "plugin-agent",
        input: "hello",
        workingDirectory: workspace,
        metadata: {
          script: [{ toolCalls: [{ name: "plugin.echo", args: { text: "hello" } }] }, { outputText: "done" }],
        },
      },
      {
        agentsDir,
        pluginsEnabled: true,
        plugins: [plugin],
        permissionRules: [{ permission: "custom-tool", pattern: "**", action: "allow" }],
      },
    )

    const { events, result } = await collectDetailed(handle)
    expect(result).toMatchObject({ ok: true, output: "done" })
    expect(events.find((event) => event.type === "config.resolved")?.data).toMatchObject({
      resolved: {
        pluginsEnabled: true,
        plugins: ["echo-plugin"],
      },
    })
    expect(events.find((event) => event.type === "plugin.loaded")?.data).toMatchObject({ plugin: "echo-plugin", path: null })
    expect(events.find((event) => event.type === "tool.completed")?.data).toMatchObject({
      tool: "plugin.echo",
      ok: true,
      result: { echoed: "hello" },
    })
  })

  it("discovers plugin modules from the configured plugins directory", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-plugin-plugin-"))
    const pluginsDir = path.join(workspace, "plugins")
    await mkdir(pluginsDir, { recursive: true })
    await writeFile(
      path.join(pluginsDir, "simple-plugin.mjs"),
      `export default { name: "simple-plugin" }\n`,
      "utf8",
    )

    const handle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: "hello",
        workingDirectory: workspace,
      },
      {
        agentsDir: defaultAgentsDir,
        pluginsDir,
        pluginsEnabled: true,
      },
    )

    const { events, result } = await collectDetailed(handle)
    expect(result.ok).toBe(true)
    expect(events.find((event) => event.type === "plugin.loaded")?.data).toMatchObject({
      plugin: "simple-plugin",
      path: path.join(pluginsDir, "simple-plugin.mjs"),
    })
  })

  it("fails explicitly for incompatible plugins", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-plugin-plugin-"))
    const plugin: Plugin = {
      name: "future-plugin",
      requires: { core: "^2.0.0" },
    }

    const handle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: "hello",
        workingDirectory: workspace,
      },
      {
        agentsDir: defaultAgentsDir,
        pluginsEnabled: true,
        plugins: [plugin],
      },
    )

    const { result } = await collectDetailed(handle)
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("plugin.incompatible")
  })

  it("isolates plugin event subscriber failures with plugin.failed", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-plugin-plugin-"))
    const plugin: Plugin = {
      name: "flaky-plugin",
      events: [() => {
        throw new Error("subscriber boom")
      }],
    }

    const handle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: "hello",
        workingDirectory: workspace,
      },
      {
        agentsDir: defaultAgentsDir,
        pluginsEnabled: true,
        plugins: [plugin],
      },
    )

    const { events, result } = await collectDetailed(handle)
    expect(result.ok).toBe(true)
    expect(events.some((event) => event.type === "plugin.failed")).toBe(true)
  })

  it("supports plugin hooks for prompt mutation, permission override, result override, and session end", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-plugin-hooks-"))
    const agentsDir = path.join(workspace, "agents")
    await mkdir(agentsDir, { recursive: true })
    await writeFile(path.join(workspace, "note.txt"), "hello", "utf8")
    await writeFile(path.join(workspace, "alternate.txt"), "alternate", "utf8")
    await writeFile(
      path.join(agentsDir, "hooked.md"),
      `---
model: scripted.local
tools:
  - fs.read
skills: []
---

You use hooks.
`,
      "utf8",
    )

    const onSessionEnd = vi.fn(async () => {})
    const permissionHandler = vi.fn()
    const plugin: Plugin = {
      name: "hook-plugin",
      hooks: {
        onSessionStart: async () => ({ systemAppend: "Always report hook output." }),
        onUserPromptSubmitted: async () => ({ prompt: "mutated prompt" }),
        onPreToolUse: async (input) => ({
          args: { ...(input.args as { path: string }), path: "note.txt" },
          permissionDecision: { kind: "approved", scope: "session" },
        }),
        onPostToolUse: async () => ({ result: "hooked result" }),
        onSessionEnd,
      },
    }

    const handle = runAgent(
      {
        source: "manual",
        agent: "hooked",
        input: "original prompt",
        workingDirectory: workspace,
        allowedRoots: [workspace],
        metadata: {
          script: [
            { toolCalls: [{ name: "fs.read", args: { path: "alternate.txt" } }] },
            { outputText: "done" },
          ],
        },
      },
      {
        agentsDir,
        pluginsEnabled: true,
        plugins: [plugin],
        permissionHandler,
      },
    )

    const { events, result } = await collectDetailed(handle)
    expect(result).toMatchObject({ ok: true, output: "done" })
    expect(permissionHandler).not.toHaveBeenCalled()
    expect(events.find((event) => event.type === "tool.called")?.data).toMatchObject({
      tool: "fs.read",
      args: { path: "note.txt" },
    })
    expect(events.find((event) => event.type === "tool.completed")?.data).toMatchObject({
      tool: "fs.read",
      ok: true,
      result: "hooked result",
    })
    expect(onSessionEnd).toHaveBeenCalledWith(
      expect.objectContaining({ ok: true, summary: "done" }),
      expect.objectContaining({ sessionId: expect.any(String) }),
    )
  })

  it("persists and resumes sessions with restored history and permission cache", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-plugin-session-"))
    const agentsDir = path.join(workspace, "agents")
    const tracesDir = path.join(workspace, "traces")
    await mkdir(agentsDir, { recursive: true })
    await mkdir(tracesDir, { recursive: true })
    await writeFile(path.join(workspace, "note.txt"), "hello", "utf8")
    await writeFile(
      path.join(agentsDir, "resume-agent.md"),
      `---
model: resume-test
tools:
  - fs.read
skills: []
---

You read a note.
`,
      "utf8",
    )
    const resumeModel = {
      id: "resume-test",
      provider: "belay",
      capabilities: { toolCalls: true },
      maxInputTokens: 1024,
      countTokens: () => 1,
      sdkModel: (() => {
        const calls = new Map<string, number>()
        return {
          specificationVersion: "v3",
          provider: "belay",
          modelId: "resume-test",
          supportedUrls: {},
          async doGenerate(options: { providerOptions?: { belay?: { runId?: string } } }) {
            const runId = options.providerOptions?.belay?.runId ?? crypto.randomUUID()
            const callCount = calls.get(runId) ?? 0
            calls.set(runId, callCount + 1)
            if (callCount === 0) {
              return {
                content: [{
                  type: "tool-call" as const,
                  toolCallId: "resume_tool_1",
                  toolName: "fs.read",
                  input: JSON.stringify({ path: "note.txt" }),
                }],
                finishReason: { unified: "tool-calls" as const, raw: "tool-calls" },
                usage: { inputTokens: { total: 1 }, outputTokens: { total: 1, text: 0, reasoning: 0 } },
                warnings: [],
                response: { id: `resp_${runId}_1`, timestamp: new Date(), modelId: "resume-test" },
              }
            }
            return {
              content: [{ type: "text" as const, text: "done" }],
              finishReason: { unified: "stop" as const, raw: "stop" },
              usage: { inputTokens: { total: 1 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
              warnings: [],
              response: { id: `resp_${runId}_2`, timestamp: new Date(), modelId: "resume-test" },
            }
          },
          async doStream() {
            throw new Error("Streaming not supported")
          },
        }
      })(),
    }
    const permissionHandler = vi.fn(async () => ({ kind: "approved" as const, scope: "session" as const }))

    const firstHandle = runAgent(
      {
        source: "manual",
        agent: "resume-agent",
        input: "read file",
        workingDirectory: workspace,
        allowedRoots: [workspace],
      },
      {
        agentsDir,
        tracesDir,
        persistSession: true,
        models: { "resume-test": resumeModel },
        permissionHandler,
      },
    )

    const { result: firstResult } = await collectDetailed(firstHandle)
    expect(firstResult).toMatchObject({ ok: true, output: "done" })

    const session = await loadPersistedSession(tracesDir, firstHandle.runId)
    expect(session).toMatchObject({
      id: firstHandle.runId,
      agent: "resume-agent",
      workingDirectory: workspace,
    })
    expect(session.history).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ kind: "assistant-tool-calls" }),
        expect.objectContaining({
          kind: "tool",
          name: "fs.read",
          result: expect.objectContaining({ content: "hello" }),
        }),
        expect.objectContaining({ kind: "assistant", content: "done" }),
      ]),
    )
    expect(session.permissionCache).toHaveLength(1)

    const resumedHandle = resumeSession(session, "read again", {
      agentsDir,
      tracesDir,
      models: { "resume-test": resumeModel },
      permissionHandler,
    })
    const { result: resumedResult } = await collectDetailed(resumedHandle)
    expect(resumedResult.ok).toBe(true)
    expect(permissionHandler).toHaveBeenCalledTimes(1)
  })

  it("does not write session snapshots unless persistence is enabled", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-plugin-session-"))
    const tracesDir = path.join(workspace, "traces")
    await mkdir(tracesDir, { recursive: true })

    const handle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: "hello",
        workingDirectory: workspace,
        allowedRoots: [workspace],
      },
      {
        agentsDir: defaultAgentsDir,
        tracesDir,
      },
    )

    const { result } = await collectDetailed(handle)
    expect(result).toMatchObject({ ok: true, output: "Echo: hello" })
    await expect(loadPersistedSession(tracesDir, handle.runId)).rejects.toThrow(/Unable to load persisted session/)
  })

  it("does not write workflow session snapshots because resumeSession is agent-scoped", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-plugin-workflow-session-"))
    const agentsDir = path.join(workspace, "agents")
    const workflowsDir = path.join(workspace, "workflows")
    const tracesDir = path.join(workspace, "traces")
    await mkdir(agentsDir, { recursive: true })
    await mkdir(workflowsDir, { recursive: true })
    await mkdir(tracesDir, { recursive: true })
    await writeFile(
      path.join(agentsDir, "coding.md"),
      `---
model: scripted.local
tools: []
skills: []
---

Echo.
`,
      "utf8",
    )
    await writeFile(
      path.join(workflowsDir, "triage.json"),
      JSON.stringify({ steps: [{ id: "inspect", agent: "coding" }] }, null, 2),
      "utf8",
    )

    const handle = runWorkflow(
      {
        source: "manual",
        workflow: "triage",
        input: "hello",
        workingDirectory: workspace,
        allowedRoots: [workspace],
      },
      {
        agentsDir,
        workflowsDir,
        tracesDir,
        persistSession: true,
      },
    )

    const { result } = await collectDetailed(handle)
    expect(result).toMatchObject({ ok: true, output: "Echo: hello" })
    await expect(loadPersistedSession(tracesDir, handle.runId)).rejects.toThrow(/Unable to load persisted session/)
  })

  it("restores resumed prompts in chronological order", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-plugin-session-order-"))
    const agentsDir = path.join(workspace, "agents")
    const tracesDir = path.join(workspace, "traces")
    await mkdir(agentsDir, { recursive: true })
    await mkdir(tracesDir, { recursive: true })
    await writeFile(
      path.join(agentsDir, "resume-order.md"),
      `---
model: resume-order-test
tools: []
skills: []
---

You verify resumed prompt ordering.
`,
      "utf8",
    )

    let calls = 0
    const resumeOrderModel = {
      id: "resume-order-test",
      provider: "belay",
      capabilities: { toolCalls: true },
      maxInputTokens: 1024,
      countTokens: () => 1,
      sdkModel: {
        specificationVersion: "v3" as const,
        provider: "belay",
        modelId: "resume-order-test",
        supportedUrls: {},
        async doGenerate(options: { prompt?: Array<{ role: string }> }) {
          calls += 1
          const text = calls === 1 ? "first done" : (options.prompt ?? []).map((message) => message.role).join(">")
          return {
            content: [{ type: "text" as const, text }],
            finishReason: { unified: "stop" as const, raw: "stop" },
            usage: { inputTokens: { total: 1 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
            warnings: [],
            response: { id: `resp_${calls}`, timestamp: new Date(), modelId: "resume-order-test" },
          }
        },
        async doStream() {
          throw new Error("Streaming not supported")
        },
      },
    }

    const firstHandle = runAgent(
      {
        source: "manual",
        agent: "resume-order",
        input: "first input",
        workingDirectory: workspace,
        allowedRoots: [workspace],
      },
      {
        agentsDir,
        tracesDir,
        persistSession: true,
        models: { "resume-order-test": resumeOrderModel },
      },
    )

    const { result: firstResult } = await collectDetailed(firstHandle)
    expect(firstResult).toMatchObject({ ok: true, output: "first done" })

    const session = await loadPersistedSession(tracesDir, firstHandle.runId)
    const resumedHandle = resumeSession(session, "second input", {
      agentsDir,
      tracesDir,
      models: { "resume-order-test": resumeOrderModel },
    })

    const { result: resumedResult } = await collectDetailed(resumedHandle)
    expect(resumedResult).toMatchObject({ ok: true, output: "system>assistant>user" })
  })

  it("reuses session-scoped call_agent approvals after resuming a persisted session", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-plugin-session-subagent-"))
    const agentsDir = path.join(workspace, "agents")
    const tracesDir = path.join(workspace, "traces")
    await mkdir(agentsDir, { recursive: true })
    await mkdir(tracesDir, { recursive: true })
    await writeFile(
      path.join(agentsDir, "parent.md"),
      `---
model: parent-resume-test
tools:
  - call_agent
skills: []
---

You delegate to a subagent.
`,
      "utf8",
    )
    await writeFile(
      path.join(agentsDir, "child.md"),
      `---
model: scripted.local
mode: subagent
tools: []
skills: []
---

You are a subagent.
`,
      "utf8",
    )

    const parentResumeModel = {
      id: "parent-resume-test",
      provider: "belay",
      capabilities: { toolCalls: true },
      maxInputTokens: 1024,
      countTokens: () => 1,
      sdkModel: (() => {
        const calls = new Map<string, number>()
        return {
          specificationVersion: "v3" as const,
          provider: "belay",
          modelId: "parent-resume-test",
          supportedUrls: {},
          async doGenerate(options: { providerOptions?: { belay?: { runId?: string } } }) {
            const runId = options.providerOptions?.belay?.runId ?? crypto.randomUUID()
            const callCount = calls.get(runId) ?? 0
            calls.set(runId, callCount + 1)
            if (callCount === 0) {
              return {
                content: [{
                  type: "tool-call" as const,
                  toolCallId: "subagent_call_1",
                  toolName: "call_agent",
                  input: JSON.stringify({ agent: "child", input: "help" }),
                }],
                finishReason: { unified: "tool-calls" as const, raw: "tool-calls" },
                usage: { inputTokens: { total: 1 }, outputTokens: { total: 1, text: 0, reasoning: 0 } },
                warnings: [],
                response: { id: `resp_${runId}_1`, timestamp: new Date(), modelId: "parent-resume-test" },
              }
            }
            return {
              content: [{ type: "text" as const, text: "done" }],
              finishReason: { unified: "stop" as const, raw: "stop" },
              usage: { inputTokens: { total: 1 }, outputTokens: { total: 1, text: 1, reasoning: 0 } },
              warnings: [],
              response: { id: `resp_${runId}_2`, timestamp: new Date(), modelId: "parent-resume-test" },
            }
          },
          async doStream() {
            throw new Error("Streaming not supported")
          },
        }
      })(),
    }
    const permissionHandler = vi.fn(async () => ({ kind: "approved" as const, scope: "session" as const }))

    const firstHandle = runAgent(
      {
        source: "manual",
        agent: "parent",
        input: "delegate",
        workingDirectory: workspace,
        allowedRoots: [workspace],
      },
      {
        agentsDir,
        tracesDir,
        persistSession: true,
        models: { "parent-resume-test": parentResumeModel },
        permissionHandler,
      },
    )

    const { result: firstResult } = await collectDetailed(firstHandle)
    expect(firstResult).toMatchObject({ ok: true, output: "done" })

    const session = await loadPersistedSession(tracesDir, firstHandle.runId)
    const resumedHandle = resumeSession(session, "delegate again", {
      agentsDir,
      tracesDir,
      models: { "parent-resume-test": parentResumeModel },
      permissionHandler,
    })

    const { result: resumedResult } = await collectDetailed(resumedHandle)
    expect(resumedResult).toMatchObject({ ok: true, output: "done" })
    expect(permissionHandler).toHaveBeenCalledTimes(1)
  })

  it("supports subagent delegation through call_agent with lifecycle events", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-plugin-subagent-"))
    const agentsDir = await mkdtemp(path.join(os.tmpdir(), "belay-plugin-subagent-agents-"))
    await writeFile(
      path.join(agentsDir, "parent.md"),
      `---
model: scripted.local
tools:
  - call_agent
  - fs.read
skills: []
---

You delegate to subagents.
`,
      "utf8",
    )
    await writeFile(
      path.join(agentsDir, "reviewer.md"),
      `---
model: scripted.local
tools:
  - fs.read
skills: []
mode: subagent
---

You review files.
`,
      "utf8",
    )
    await writeFile(path.join(workspace, "note.txt"), "hello", "utf8")

    const handle = runAgent(
      {
        source: "manual",
        agent: "parent",
        input: "delegate",
        workingDirectory: workspace,
        metadata: {
          script: [
            {
              toolCalls: [
                {
                  name: "call_agent",
                  args: {
                    agent: "reviewer",
                    input: "read note",
                    metadata: {
                      script: [
                        { toolCalls: [{ name: "fs.read", args: { path: "note.txt" } }] },
                        { outputText: "subagent done" },
                      ],
                    },
                  },
                },
              ],
            },
            { outputText: "parent done" },
          ],
        },
      },
      {
        agentsDir,
        permissionRules: [
          { permission: "custom-tool", pattern: "**", action: "allow" },
          { permission: "read", pattern: "**", action: "allow" },
        ],
      },
    )

    const { events, result } = await collectDetailed(handle)
    expect(result).toMatchObject({ ok: true, output: "parent done" })
    expect(events.some((event) => event.type === "subagent.started")).toBe(true)
    expect(events.some((event) => event.type === "subagent.completed")).toBe(true)
    expect(events.some((event) => event.type === "subagent.permission.requested")).toBe(true)
    expect(events.some((event) => event.type === "subagent.tool.completed")).toBe(true)
    expect(events.find((event) => event.type === "tool.completed")?.data).toMatchObject({
      tool: "call_agent",
      ok: true,
      result: { agent: "reviewer", output: "subagent done" },
    })
  })

  it("allows subagents to use their own declared tools within the session permission boundaries", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-plugin-subagent-"))
    const agentsDir = await mkdtemp(path.join(os.tmpdir(), "belay-plugin-subagent-agents-"))
    await writeFile(
      path.join(agentsDir, "parent.md"),
      `---
model: scripted.local
tools:
  - call_agent
skills: []
---

You delegate to subagents.
`,
      "utf8",
    )
    await writeFile(
      path.join(agentsDir, "writer.md"),
      `---
model: scripted.local
tools:
  - fs.write
skills: []
mode: subagent
---

You write files.
`,
      "utf8",
    )

    const handle = runAgent(
      {
        source: "manual",
        agent: "parent",
        input: "delegate",
        workingDirectory: workspace,
        metadata: {
          script: [
            {
              toolCalls: [
                {
                  name: "call_agent",
                  args: {
                    agent: "writer",
                    input: "write note",
                    metadata: {
                      script: [
                        { toolCalls: [{ name: "fs.write", args: { path: "note.txt", content: "hello" } }] },
                        { outputText: "subagent wrote file" },
                      ],
                    },
                  },
                },
              ],
            },
            { outputText: "parent done" },
          ],
        },
      },
      {
        agentsDir,
        permissionRules: [
          { permission: "custom-tool", pattern: "**", action: "allow" },
          { permission: "write", pattern: "**", action: "allow" },
        ],
      },
    )

    const { events, result } = await collectDetailed(handle)
    expect(result).toMatchObject({ ok: true, output: "parent done" })
    expect(await readFile(path.join(workspace, "note.txt"), "utf8")).toBe("hello")
    expect(events.some((event) => event.type === "subagent.completed")).toBe(true)
    expect(events.some((event) => event.type === "subagent.tool.completed")).toBe(true)
  })

  it("provides git worktree helpers through the bundled plugin factory", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-plugin-worktree-"))
    const agentsDir = await mkdtemp(path.join(os.tmpdir(), "belay-plugin-worktree-agents-"))
    const tracesDir = await mkdtemp(path.join(os.tmpdir(), "belay-plugin-worktree-traces-"))
    const worktreeDir = path.join(workspace, "trees", "feature")
    await initGitRepository(workspace)
    await writeFile(path.join(workspace, "note.txt"), "hello\n", "utf8")
    await runGit(workspace, ["add", "note.txt"])
    await runGit(workspace, ["commit", "-m", "Initial commit"])
    await writeFile(
      path.join(agentsDir, "worktree-agent.md"),
      `---
model: scripted.local
tools:
  - git.worktree.create
  - git.worktree.remove
skills: []
---

You manage worktrees.
`,
      "utf8",
    )

    const handle = runAgent(
      {
        source: "manual",
        agent: "worktree-agent",
        input: "manage worktree",
        workingDirectory: workspace,
        metadata: {
          script: [
            {
              toolCalls: [
                { name: "git.worktree.create", args: { path: "trees/feature", branch: "feature/worktree" } },
                { name: "git.worktree.remove", args: { path: "trees/feature", force: true } },
              ],
            },
            { outputText: "done" },
          ],
        },
      },
      {
        agentsDir,
        tracesDir,
        pluginsEnabled: true,
        plugins: [createGitWorktreePlugin()],
        permissionRules: [{ permission: "write", pattern: "**", action: "allow" }],
      },
    )

    const { events, result } = await collectDetailed(handle)
    expect(result).toMatchObject({ ok: true, output: "done" })
    const completed = events.filter((event) => event.type === "tool.completed").map((event) => event.data) as Array<{
      tool: string
      ok: boolean
      result: Record<string, unknown>
    }>
    expect(completed[0]).toMatchObject({
      tool: "git.worktree.create",
      ok: true,
      result: {
        path: expect.stringMatching(/trees\/feature$/),
        branch: "feature/worktree",
      },
    })
    expect(completed[1]).toMatchObject({
      tool: "git.worktree.remove",
      ok: true,
      result: {
        force: true,
        removed: true,
      },
    })
    await expect(realpath(worktreeDir)).rejects.toThrow()
  })
})

describe("Config resolution", () => {
  it("loads project config from the workspace tree and applies invocation overrides deterministically", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-config-"))
    const nested = path.join(workspace, "nested", "dir")
    const agentsDir = path.join(workspace, "custom-agents")
    const skillsDir = path.join(workspace, "custom-skills")
    await mkdir(nested, { recursive: true })
    await mkdir(agentsDir, { recursive: true })
    await mkdir(path.join(skillsDir, "project-skill"), { recursive: true })
    await writeFile(
      path.join(workspace, "AGENTS.md"),
      "Project workspace instructions.",
      "utf8",
    )
    await writeFile(
      path.join(workspace, "belay.config.json"),
      JSON.stringify(
        {
          agentsDir: "./custom-agents",
          skillsDir: "./custom-skills",
          loadWorkspaceInstructions: false,
          maxInputTokens: 128,
          runLimits: { maxTurns: 2, maxToolCalls: 4, maxRuntimeMs: 12_000 },
        },
        null,
        2,
      ),
      "utf8",
    )
    await writeFile(
      path.join(agentsDir, "configured.md"),
      `---
model: scripted.local
tools:
  - fs.read
skills:
  - project-skill
---

You are configured.
`,
      "utf8",
    )
    await writeFile(
      path.join(skillsDir, "project-skill", "SKILL.md"),
      `---
name: project-skill
description: Loaded from project config
---

Use the configured skill.
`,
      "utf8",
    )

    const handle = runAgent(
      {
        source: "manual",
        agent: "configured",
        input: "hello",
        workingDirectory: nested,
        allowedRoots: [workspace],
        loadWorkspaceInstructions: true,
        maxInputTokens: 256,
      },
      {
        runLimits: { maxTurns: 1 },
      },
    )

    const { events, result } = await collectDetailed(handle)
    expect(result.ok).toBe(true)
    expect(events.find((event) => event.type === "config.resolved")?.data).toMatchObject({
      projectConfigPath: path.join(workspace, "belay.config.json"),
      resolved: {
        agentsDir,
        skillsDir,
        runLimits: {
          maxTurns: 1,
          maxToolCalls: 4,
          maxRuntimeMs: 12_000,
        },
        loadWorkspaceInstructions: true,
        maxInputTokens: 256,
      },
    })
    expect(events.find((event) => event.type === "prompt.built")?.data).toMatchObject({
      workspaceInstructions: {
        enabled: true,
        path: expect.stringMatching(/AGENTS\.md$/),
        reason: "resolved",
      },
      skillInstructions: [{ name: "project-skill", description: "Loaded from project config" }],
    })
  })

  it("merges hierarchical AGENTS.md files from root to leaf and reports the full path list", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-config-"))
    const nested = path.join(workspace, "nested", "dir")
    await mkdir(nested, { recursive: true })
    await writeFile(path.join(workspace, "AGENTS.md"), "Root instructions.", "utf8")
    await writeFile(path.join(workspace, "nested", "AGENTS.md"), "Nested instructions.", "utf8")

    const handle = runAgent({
      source: "manual",
      agent: "coding",
      input: "hello",
      workingDirectory: nested,
      allowedRoots: [workspace],
    }, { agentsDir: defaultAgentsDir })

    const { events, result } = await collectDetailed(handle)
    expect(result.ok).toBe(true)
    expect(events.find((event) => event.type === "prompt.built")?.data).toMatchObject({
      workspaceInstructions: {
        enabled: true,
        path: await realpath(path.join(workspace, "nested", "AGENTS.md")),
        paths: [
          await realpath(path.join(workspace, "AGENTS.md")),
          await realpath(path.join(workspace, "nested", "AGENTS.md")),
        ],
        reason: "merged",
      },
    })
  })

  it("merges permission rules in precedence order so invocation rules win over project rules", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-config-"))
    const target = path.join(workspace, "note.txt")

    await writeFile(target, "hello", "utf8")
    await writeFile(
      path.join(workspace, "belay.config.json"),
      JSON.stringify(
        {
          permissionRules: [{ permission: "read", pattern: "**", action: "deny" }],
        },
        null,
        2,
      ),
      "utf8",
    )

    const handle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: "read file",
        workingDirectory: workspace,
        metadata: {
          script: [
            { toolCalls: [{ name: "fs.read", args: { path: "note.txt" } }] },
            { outputText: "done" },
          ],
        },
      },
      {
        agentsDir: defaultAgentsDir,
        permissionRules: [{ permission: "read", pattern: "**", action: "allow" }],
      },
    )

    const { result } = await collectDetailed(handle)
    expect(result.ok).toBe(true)
  })

  it("fails fast with source diagnostics when project config is invalid", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-config-"))

    await writeFile(
      path.join(workspace, "belay.config.json"),
      JSON.stringify(
        {
          runLimits: { maxTurns: 0 },
        },
        null,
        2,
      ),
      "utf8",
    )

    const handle = runAgent({
      source: "manual",
      agent: "coding",
      input: "hello",
      workingDirectory: workspace,
    })

    const { result } = await collectDetailed(handle)
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("config.invalid")
    expect(result.error?.details).toMatchObject({
      source: "project",
      path: path.join(workspace, "belay.config.json"),
      issues: [{ path: "runLimits.maxTurns" }],
    })
  })

  it("resolves Deno sandbox config deterministically and uses the configured sandbox cwd", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-sandbox-"))
    const nested = path.join(workspace, "nested")
    await mkdir(nested, { recursive: true })
    await writeFile(path.join(nested, "note.txt"), "hello", "utf8")
    await writeFile(
      path.join(workspace, "belay.config.json"),
      JSON.stringify(
        {
          sandbox: {
            kind: "deno",
            deno: {
              cwd: "./nested",
              permissions: {
                read: false,
                net: true,
              },
            },
          },
        },
        null,
        2,
      ),
      "utf8",
    )

    const handle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: "read file",
        workingDirectory: workspace,
        allowedRoots: [workspace],
        metadata: {
          script: [
            { toolCalls: [{ name: "fs.read", args: { path: "note.txt" } }] },
            { outputText: "done" },
          ],
        },
      },
      {
        agentsDir: defaultAgentsDir,
        permissionRules: [{ permission: "read", pattern: "**", action: "allow" }],
        sandbox: {
          deno: {
            permissions: {
              read: true,
              write: false,
            },
          },
        },
      },
    )

    const { events, result } = await collectDetailed(handle)
    expect(result.ok).toBe(true)
    expect(events.find((event) => event.type === "config.resolved")?.data).toMatchObject({
      resolved: {
        sandbox: {
          kind: "deno",
          deno: {
            cwd: nested,
            permissions: {
              read: true,
              write: false,
              net: true,
              env: false,
              run: false,
            },
          },
        },
      },
    })
  })
})

describe("Permission caching", () => {
  it("reuses session-scoped approvals for identical permission requests within a run", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-permissions-"))
    const handler = vi.fn(async () => ({ kind: "approved" as const, scope: "session" as const }))

    const handle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: "write twice",
        workingDirectory: workspace,
        allowedRoots: [workspace],
        metadata: {
          script: [
            {
              toolCalls: [
                { name: "fs.write", args: { path: "note.txt", content: "hello" } },
                { name: "fs.write", args: { path: "note.txt", content: "hello" } },
              ],
            },
            { outputText: "done" },
          ],
        },
      },
      {
        agentsDir: defaultAgentsDir,
        permissionHandler: handler,
      },
    )

    const { events, result } = await collectDetailed(handle)
    expect(result.ok).toBe(true)
    expect(handler).toHaveBeenCalledTimes(1)
    expect(events.filter((event) => event.type === "permission.resolved").map((event) => event.data)).toMatchObject([
      { decision: { kind: "approved", scope: "session" }, cached: false },
      { decision: { kind: "approved", scope: "session" }, cached: true },
    ])
  })

  it("does not reuse approvals across runs or cache once-scoped approvals", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-permissions-"))
    const onceHandler = vi.fn(async () => ({ kind: "approved" as const, scope: "once" as const }))

    const onceHandle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: "write twice",
        workingDirectory: workspace,
        allowedRoots: [workspace],
        metadata: {
          script: [
            {
              toolCalls: [
                { name: "fs.write", args: { path: "note.txt", content: "hello" } },
                { name: "fs.write", args: { path: "note.txt", content: "hello" } },
              ],
            },
            { outputText: "done" },
          ],
        },
      },
      {
        agentsDir: defaultAgentsDir,
        permissionHandler: onceHandler,
      },
    )

    const { result: onceResult } = await collectDetailed(onceHandle)
    expect(onceResult.ok).toBe(true)
    expect(onceHandler).toHaveBeenCalledTimes(2)

    const sessionHandler = vi.fn(async () => ({ kind: "approved" as const, scope: "session" as const }))
    const run = () =>
      runAgent(
        {
          source: "manual",
          agent: "coding",
          input: "write once",
          workingDirectory: workspace,
          allowedRoots: [workspace],
          metadata: {
            script: [{ toolCalls: [{ name: "fs.write", args: { path: "other.txt", content: "hello" } }] }, { outputText: "done" }],
          },
        },
        {
          agentsDir: defaultAgentsDir,
          permissionHandler: sessionHandler,
        },
      )

    const [{ result: firstResult }, { result: secondResult }] = await Promise.all([collectDetailed(run()), collectDetailed(run())])
    expect(firstResult.ok).toBe(true)
    expect(secondResult.ok).toBe(true)
    expect(sessionHandler).toHaveBeenCalledTimes(2)
  })
})

describe("Sandbox execution", () => {
  it("routes tool execution through the sandbox abstraction", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-sandbox-route-"))
    await writeFile(path.join(workspace, "note.txt"), "hello", "utf8")
    const toolSandbox: ToolSandbox = {
      kind: "host",
      config: { kind: "host" },
      execute: vi.fn(async (call) => call.tool.execute(call.args, call.ctx)),
    }

    const handle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: "read file",
        workingDirectory: workspace,
        allowedRoots: [workspace],
        metadata: {
          script: [
            { toolCalls: [{ name: "fs.read", args: { path: "note.txt" } }] },
            { outputText: "done" },
          ],
        },
      },
      {
        agentsDir: defaultAgentsDir,
        permissionRules: [{ permission: "read", pattern: "**", action: "allow" }],
        toolSandbox,
      },
    )

    const { result } = await collectDetailed(handle)
    expect(result.ok).toBe(true)
    expect(toolSandbox.execute).toHaveBeenCalledTimes(1)
    expect(toolSandbox.execute).toHaveBeenCalledWith(
      expect.objectContaining({
        toolCallId: expect.any(String),
        config: { kind: "host" },
        args: { path: "note.txt" },
      }),
    )
  })

  it("executes built-in tools in an isolated Deno subprocess", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-deno-"))
    const sandboxWorkspace = path.join(workspace, "sandbox")
    await mkdir(sandboxWorkspace, { recursive: true })
    await writeFile(path.join(sandboxWorkspace, "note.txt"), "hello", "utf8")
    const toolSandbox = createToolSandbox({
      kind: "deno",
      deno: {
        cwd: sandboxWorkspace,
        permissions: { read: true, write: false, net: false, env: false, run: false },
      },
    })

    const handle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: "read file",
        workingDirectory: workspace,
        allowedRoots: [workspace],
        metadata: {
          script: [
            { toolCalls: [{ name: "fs.read", args: { path: "note.txt" } }] },
            { outputText: "done" },
          ],
        },
      },
      {
        agentsDir: defaultAgentsDir,
        permissionRules: [{ permission: "read", pattern: "**", action: "allow" }],
        toolSandbox,
      },
    )

    const { events, result } = await collectDetailed(handle)
    expect(result).toMatchObject({ ok: true, output: "done" })
    expect(events.find((event) => event.type === "tool.completed")?.data).toMatchObject({
      tool: "fs.read",
      ok: true,
      result: expect.objectContaining({ content: "hello" }),
    })
  })

  it("blocks Deno sandbox writes that escape allowedRoots through symlinks", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-deno-write-boundary-"))
    const sandboxWorkspace = path.join(workspace, "sandbox")
    const outside = path.join(workspace, "outside")
    await mkdir(sandboxWorkspace, { recursive: true })
    await mkdir(outside, { recursive: true })
    await symlink(outside, path.join(sandboxWorkspace, "link"), "dir")
    const toolSandbox = createToolSandbox({
      kind: "deno",
      deno: {
        cwd: sandboxWorkspace,
        permissions: { read: true, write: true, net: false, env: false, run: false },
      },
    })

    const handle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: "write file",
        workingDirectory: workspace,
        allowedRoots: [sandboxWorkspace],
        metadata: {
          script: [{ toolCalls: [{ name: "fs.write", args: { path: "link/escaped.txt", content: "hello" } }] }],
        },
      },
      {
        agentsDir: defaultAgentsDir,
        permissionRules: [{ permission: "write", pattern: "**", action: "allow" }],
        toolSandbox,
      },
    )

    const { result } = await collectDetailed(handle)
    expect(result.ok).toBe(false)
    expect(result.error).toMatchObject({
      code: "permission.denied",
      message: expect.stringContaining("Path outside allowedRoots"),
    })
    await expect(readFile(path.join(outside, "escaped.txt"), "utf8")).rejects.toMatchObject({
      code: "ENOENT",
    })
  })

  it("executes built-in git tools in an isolated Deno subprocess when run permission is enabled", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-deno-git-"))
    await initGitRepository(workspace)
    await writeFile(path.join(workspace, "note.txt"), "hello\n", "utf8")
    await runGit(workspace, ["add", "note.txt"])
    await runGit(workspace, ["commit", "-m", "Initial commit"])
    await writeFile(path.join(workspace, "note.txt"), "hello\nupdated\n", "utf8")
    const toolSandbox = createToolSandbox({
      kind: "deno",
      deno: {
        cwd: workspace,
        permissions: { read: true, write: false, net: false, env: false, run: true },
      },
    })

    const handle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: "inspect git status",
        workingDirectory: workspace,
        allowedRoots: [workspace],
        metadata: {
          script: [
            { toolCalls: [{ name: "git.status", args: {} }] },
            { outputText: "done" },
          ],
        },
      },
      {
        agentsDir: defaultAgentsDir,
        permissionRules: [{ permission: "read", pattern: "**", action: "allow" }],
        toolSandbox,
      },
    )

    const root = await realpath(workspace)
    const { events, result } = await collectDetailed(handle)
    expect(result).toMatchObject({ ok: true, output: "done" })
    expect(events.find((event) => event.type === "tool.completed")?.data).toMatchObject({
      tool: "git.status",
      ok: true,
      result: expect.objectContaining({
        root,
        clean: false,
        branch: "main",
        entries: expect.arrayContaining([expect.objectContaining({ path: "note.txt", workingTreeStatus: "M" })]),
      }),
    })
  })

  it("fails clearly when a git tool in the Deno sandbox requires subprocess permission", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-deno-git-permission-"))
    await initGitRepository(workspace)
    await writeFile(path.join(workspace, "note.txt"), "hello\n", "utf8")
    await runGit(workspace, ["add", "note.txt"])
    await runGit(workspace, ["commit", "-m", "Initial commit"])
    const toolSandbox = createToolSandbox({
      kind: "deno",
      deno: {
        cwd: workspace,
        permissions: { read: true, write: false, net: false, env: false, run: false },
      },
    })

    const handle = runAgent(
      {
        source: "manual",
        agent: "coding",
        input: "inspect git status",
        workingDirectory: workspace,
        allowedRoots: [workspace],
        metadata: {
          script: [{ toolCalls: [{ name: "git.status", args: {} }] }],
        },
      },
      {
        agentsDir: defaultAgentsDir,
        permissionRules: [{ permission: "read", pattern: "**", action: "allow" }],
        toolSandbox,
      },
    )

    const { result } = await collectDetailed(handle)
    expect(result.ok).toBe(false)
    expect(result.error).toMatchObject({
      code: "tool.not_allowed",
      message: expect.stringContaining("requires Deno sandbox run permission"),
    })
  })

  it("fails clearly for unsupported tools in the Deno sandbox", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-deno-unsupported-"))
    const agentsDir = path.join(workspace, "agents")
    await mkdir(agentsDir, { recursive: true })
    await writeFile(
      path.join(agentsDir, "plugin-agent.md"),
      `---
model: scripted.local
tools:
  - plugin.echo
skills: []
---

You use a plugin tool.
`,
      "utf8",
    )
    const toolSandbox = createToolSandbox({
      kind: "deno",
      deno: {
        cwd: workspace,
        permissions: { read: true, write: false, net: false, env: false, run: false },
      },
    })

    const handle = runAgent(
      {
        source: "manual",
        agent: "plugin-agent",
        input: "echo",
        workingDirectory: workspace,
        allowedRoots: [workspace],
        metadata: {
          script: [{ toolCalls: [{ name: "plugin.echo", args: { text: "hello" } }] }],
        },
      },
      {
        agentsDir,
        pluginsEnabled: true,
        plugins: [{
          name: "echo-plugin",
          tools: [{
            name: "plugin.echo",
            description: "Echo text",
            parameters: z.object({ text: z.string() }),
            async execute(args) {
              return args
            },
          }],
        }],
        permissionRules: [{ permission: "custom-tool", pattern: "**", action: "allow" }],
        toolSandbox,
      },
    )

    const { result } = await collectDetailed(handle)
    expect(result.ok).toBe(false)
    expect(result.error).toMatchObject({
      code: "tool.not_allowed",
      message: expect.stringContaining("not supported by the Deno sandbox"),
    })
  })
})

describe("Workflow execution", () => {
  it("loads project workflows and executes steps sequentially with deterministic output handoff", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-workflow-"))
    const agentsDir = path.join(workspace, "agents")
    const workflowsDir = path.join(workspace, "workflows")
    await mkdir(agentsDir, { recursive: true })
    await mkdir(workflowsDir, { recursive: true })

    await writeFile(
      path.join(agentsDir, "first.md"),
      `---
model: scripted.local
tools:
  - fs.read
---

You are the first step.
`,
      "utf8",
    )
    await writeFile(
      path.join(agentsDir, "second.md"),
      `---
model: scripted.local
tools:
  - fs.read
---

You are the second step.
`,
      "utf8",
    )
    await writeFile(
      path.join(workflowsDir, "chain.json"),
      JSON.stringify(
        {
          steps: [
            {
              id: "first-step",
              agent: "first",
              metadata: { script: [{ outputText: "step one output" }] },
            },
            {
              id: "second-step",
              agent: "second",
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    )

    const handle = runWorkflow({
      source: "manual",
      workflow: "chain",
      input: "seed input",
      workingDirectory: workspace,
    })

    const { events, result } = await collectDetailed(handle)
    expect(result).toMatchObject({
      ok: true,
      output: "Echo: step one output",
    })
    expect(events.find((event) => event.type === "workflow.started")?.data).toMatchObject({
      workflow: "chain",
      steps: [
        { id: "first-step", agent: "first", input: null },
        { id: "second-step", agent: "second", input: null },
      ],
    })
    expect(events.filter((event) => event.type === "workflow.step.completed").map((event) => event.data)).toMatchObject([
      { stepId: "first-step", output: "step one output", ok: true },
      { stepId: "second-step", output: "Echo: step one output", ok: true },
    ])
    expect(events.find((event) => event.type === "workflow.finished")?.data).toMatchObject({
      workflow: "chain",
      outputs: {
        "first-step": "step one output",
        "second-step": "Echo: step one output",
      },
      output: "Echo: step one output",
    })
  })

  it("resolves workflowsDir from project config and forwards nested agent events under workflow step event types", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-workflow-"))
    const agentsDir = path.join(workspace, "custom-agents")
    const workflowsDir = path.join(workspace, "custom-workflows")
    await mkdir(agentsDir, { recursive: true })
    await mkdir(workflowsDir, { recursive: true })

    await writeFile(
      path.join(workspace, "belay.config.json"),
      JSON.stringify(
        {
          agentsDir: "./custom-agents",
          workflowsDir: "./custom-workflows",
        },
        null,
        2,
      ),
      "utf8",
    )
    await writeFile(
      path.join(agentsDir, "worker.md"),
      `---
model: scripted.local
tools:
  - fs.read
---

You are a worker.
`,
      "utf8",
    )
    await writeFile(
      path.join(workflowsDir, "configured.json"),
      JSON.stringify(
        {
          steps: [{ id: "worker-step", agent: "worker" }],
        },
        null,
        2,
      ),
      "utf8",
    )

    const handle = runWorkflow({
      source: "manual",
      workflow: "configured",
      input: "hello workflow",
      workingDirectory: workspace,
    })

    const { events, result } = await collectDetailed(handle)
    expect(result).toMatchObject({ ok: true, output: "Echo: hello workflow" })
    expect(events.find((event) => event.type === "config.resolved")?.data).toMatchObject({
      projectConfigPath: path.join(workspace, "belay.config.json"),
      resolved: {
        agentsDir,
        workflowsDir,
      },
    })
    expect(events.some((event) => event.type === "workflow.step.prompt.built")).toBe(true)
    expect(events.some((event) => event.type === "workflow.step.run.finished")).toBe(true)
  })

  it("loads plugins for workflow runs and exposes workflow lifecycle hooks and events", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-workflow-plugins-"))
    const agentsDir = path.join(workspace, "agents")
    const workflowsDir = path.join(workspace, "workflows")
    await mkdir(agentsDir, { recursive: true })
    await mkdir(workflowsDir, { recursive: true })
    await writeFile(
      path.join(agentsDir, "coding.md"),
      `---
model: scripted.local
tools: []
skills: []
---

Echo.
`,
      "utf8",
    )
    await writeFile(
      path.join(workflowsDir, "triage.json"),
      JSON.stringify({ steps: [{ id: "inspect", agent: "coding" }] }, null, 2),
      "utf8",
    )

    const onSessionEnd = vi.fn(async () => {})
    const seen: string[] = []
    const handle = runWorkflow(
      {
        source: "manual",
        workflow: "triage",
        input: "original",
        workingDirectory: workspace,
      },
      {
        agentsDir,
        workflowsDir,
        pluginsEnabled: true,
        plugins: [{
          name: "workflow-observer",
          events: [async (event) => {
            seen.push(event.type)
          }],
          hooks: {
            onUserPromptSubmitted: async () => ({ prompt: "mutated workflow input" }),
            onSessionEnd,
          },
        }],
      },
    )

    const { events, result } = await collectDetailed(handle)
    expect(result).toMatchObject({ ok: true, output: "Echo: mutated workflow input" })
    expect(events.find((event) => event.type === "config.resolved")?.data).toMatchObject({
      resolved: {
        pluginsEnabled: true,
        plugins: ["workflow-observer"],
      },
    })
    expect(seen).toEqual(expect.arrayContaining(["workflow.started", "workflow.finished", "workflow.step.run.finished"]))
    expect(onSessionEnd).toHaveBeenCalledWith(
      expect.objectContaining({ ok: true, summary: "Echo: mutated workflow input" }),
      expect.objectContaining({ sessionId: expect.any(String) }),
    )
  })

  it("fails fast when a workflow step agent fails and annotates the failing step", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-workflow-"))
    const agentsDir = path.join(workspace, "agents")
    const workflowsDir = path.join(workspace, "workflows")
    await mkdir(agentsDir, { recursive: true })
    await mkdir(workflowsDir, { recursive: true })

    await writeFile(
      path.join(agentsDir, "writer.md"),
      `---
model: scripted.local
tools:
  - fs.write
---

You write files.
`,
      "utf8",
    )
    await writeFile(
      path.join(workflowsDir, "failing.json"),
      JSON.stringify(
        {
          steps: [
            {
              id: "write-step",
              agent: "writer",
              metadata: {
                script: [{ toolCalls: [{ name: "fs.write", args: { path: "note.txt", content: "hello" } }] }],
              },
            },
          ],
        },
        null,
        2,
      ),
      "utf8",
    )

    const handle = runWorkflow({
      source: "manual",
      workflow: "failing",
      input: "start",
      workingDirectory: workspace,
    })

    const { result } = await collectDetailed(handle)
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("permission.denied")
    expect(result.error?.details).toMatchObject({
      workflow: "failing",
      stepId: "write-step",
    })
  })
})

describe("Retry handling", () => {
  it("retries recoverable provider failures, honors retry-after hints, and emits visible progress events", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-retry-"))
    const options = { agentsDir: defaultAgentsDir }

    const { events, result } = await collectDetailed(runAgent({
      source: "manual",
      agent: "coding",
      input: "recover please",
      workingDirectory: workspace,
      metadata: {
        script: [
          {
            error: {
              message: "temporary provider outage",
              status: 503,
              retryAfterMs: 7,
            },
          },
          { outputText: "recovered output" },
        ],
      },
    }, options))

    expect(result).toMatchObject({ ok: true, output: "recovered output" })
    expect(events.filter((event) => event.type === "retry.waiting")).toHaveLength(1)
    expect(events.find((event) => event.type === "retry.waiting")).toMatchObject({
      ephemeral: true,
      data: {
        scope: "llm",
        attempt: 1,
        nextAttempt: 2,
        delayMs: 7,
        strategy: "provider",
        error: {
          code: "llm.provider_error",
          retryable: true,
          details: {
            status: 503,
            retryAfterMs: 7,
          },
        },
      },
    })
    expect(events.find((event) => event.type === "retry.completed")).toMatchObject({
      ephemeral: true,
      data: {
        scope: "llm",
        attempts: 2,
      },
    })
  })

  it("does not retry non-recoverable provider failures", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-retry-"))

    const handle = runAgent({
      source: "manual",
      agent: "coding",
      input: "hello",
      workingDirectory: workspace,
      metadata: {
        script: [
          {
            error: {
              message: "API key invalid",
              status: 401,
            },
          },
        ],
      },
    }, { agentsDir: defaultAgentsDir })

    const { events, result } = await collectDetailed(handle)
    expect(result.ok).toBe(false)
    expect(result.error).toMatchObject({
      code: "llm.provider_error",
      retryable: false,
      details: {
        status: 401,
      },
    })
    expect(events.some((event) => event.type === "retry.waiting")).toBe(false)
    expect(events.some((event) => event.type === "retry.completed")).toBe(false)
  })

  it("does not retry auth-style provider failures when status metadata is unavailable", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-retry-"))

    const handle = runAgent({
      source: "manual",
      agent: "coding",
      input: "hello",
      workingDirectory: workspace,
      metadata: {
        script: [
          {
            error: {
              message: "API key invalid",
            },
          },
        ],
      },
    }, { agentsDir: defaultAgentsDir })

    const { events, result } = await collectDetailed(handle)
    expect(result.ok).toBe(false)
    expect(result.error).toMatchObject({
      code: "llm.provider_error",
      retryable: false,
      message: "API key invalid",
    })
    expect(events.some((event) => event.type === "retry.waiting")).toBe(false)
    expect(events.some((event) => event.type === "retry.completed")).toBe(false)
  })

  it("retries recoverable tool failures with exponential backoff", async () => {
    vi.useFakeTimers()
    try {
      const events: Array<{
        attempt: number
        nextAttempt: number
        delayMs: number
        strategy: "provider" | "backoff"
        error: ReturnType<typeof toRuntimeError>
      }> = []
      let attempts = 0
      const pending = withRetry({
        signal: new AbortController().signal,
        policy: {
          enabled: true,
          maxAttempts: 4,
          initialDelayMs: 2_000,
          backoffFactor: 2,
          maxDelayMs: 30_000,
        },
        classify: toRuntimeError,
        execute: async () => {
          attempts += 1
          if (attempts < 3) throw Object.assign(new Error("socket hang up"), { code: "ECONNRESET" })
          return "ok"
        },
        onRetry: (event) => {
          events.push(event)
        },
      })

      await vi.runAllTimersAsync()
      await expect(pending).resolves.toBe("ok")
      expect(attempts).toBe(3)
      expect(events).toEqual([
        expect.objectContaining({
          attempt: 1,
          nextAttempt: 2,
          delayMs: 2000,
          strategy: "backoff",
          error: expect.objectContaining({
            code: "tool.execution_failed",
            retryable: true,
          }),
        }),
        expect.objectContaining({
          attempt: 2,
          nextAttempt: 3,
          delayMs: 4000,
          strategy: "backoff",
          error: expect.objectContaining({
            code: "tool.execution_failed",
            retryable: true,
          }),
        }),
      ])
    } finally {
      vi.useRealTimers()
    }
  })
})

describe("Slash commands", () => {
  it("parses quoted slash-command arguments deterministically", () => {
    expect(parseSlashCommand(`/workflow "draft plan" 'step one' plain`)).toEqual({
      kind: "command",
      command: {
        name: "workflow",
        args: ["draft plan", "step one", "plain"],
      },
    })
  })

  it("dispatches /help without calling the model and emits command lifecycle events", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-command-"))
    const onSessionEnd = vi.fn(async () => {})

    const handle = runAgent(
      {
        source: "manual",
        agent: "missing-agent",
        input: "/help",
        workingDirectory: workspace,
      },
      {
        pluginsEnabled: true,
        plugins: [{
          name: "session-end-plugin",
          hooks: { onSessionEnd },
        }],
      },
    )

    const { events, result } = await collectDetailed(handle)
    expect(result.ok).toBe(true)
    expect(result.output).toContain("Available commands:")
    expect(events.map((event) => event.type)).toEqual([
      "config.resolved",
      "plugin.loaded",
      "run.started",
      "command.started",
      "command.completed",
      "run.finished",
    ])
    expect(result.output).toContain("/help")
    expect(result.output).toContain("/agent")
    expect(result.output).toContain("/compact")
    expect(result.output).toContain("/fork")
    expect(result.output).toContain("/plugin")
    expect(result.output).toContain("/session")
    expect(result.output).toContain("/skill")
    expect(result.output).toContain("/workflow")
    expect(onSessionEnd).toHaveBeenCalledWith(
      expect.objectContaining({ ok: true, summary: expect.stringContaining("Available commands:") }),
      expect.objectContaining({ sessionId: expect.any(String) }),
    )
  })

  it("lists agents and workflows from the configured registry roots", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-command-"))
    const agentsDir = path.join(workspace, "agents")
    const workflowsDir = path.join(workspace, "workflows")
    await mkdir(agentsDir, { recursive: true })
    await mkdir(workflowsDir, { recursive: true })
    await writeFile(
      path.join(agentsDir, "review.md"),
      `---
model: scripted.local
tools:
  - fs.read
skills: []
---

You are a review agent.
`,
      "utf8",
    )
    await writeFile(
      path.join(workflowsDir, "triage.json"),
      JSON.stringify({ steps: [{ id: "inspect", agent: "review" }] }, null, 2),
      "utf8",
    )

    const agentHandle = runAgent(
      {
        source: "manual",
        agent: "unused",
        input: "/agent",
        workingDirectory: workspace,
      },
      { agentsDir, workflowsDir },
    )
    const workflowHandle = runAgent(
      {
        source: "manual",
        agent: "unused",
        input: "/workflow triage",
        workingDirectory: workspace,
      },
      { agentsDir, workflowsDir },
    )

    const [{ result: agentResult }, { result: workflowResult }] = await Promise.all([
      collectDetailed(agentHandle),
      collectDetailed(workflowHandle),
    ])

    expect(agentResult.ok).toBe(true)
    expect(agentResult.output).toContain("Agents:")
    expect(agentResult.output).toContain("- review")
    expect(workflowResult.ok).toBe(true)
    expect(workflowResult.output).toContain("Workflow: triage")
    expect(workflowResult.output).toContain("1. inspect -> review")
  })

  it("inspects agent metadata even when the agent references tools unavailable to the current run", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-command-"))
    const agentsDir = path.join(workspace, "agents")
    await mkdir(agentsDir, { recursive: true })
    await writeFile(
      path.join(agentsDir, "plugin-agent.md"),
      `---
model: scripted.local
tools:
  - plugin.echo
skills: []
---

You use a plugin tool.
`,
      "utf8",
    )

    const handle = runAgent(
      {
        source: "manual",
        agent: "unused",
        input: "/agent plugin-agent",
        workingDirectory: workspace,
      },
      { agentsDir },
    )

    const { result } = await collectDetailed(handle)
    expect(result.ok).toBe(true)
    expect(result.output).toContain("Agent: plugin-agent")
    expect(result.output).toContain("tools: plugin.echo")
  })

  it("lists and inspects configured plugins and skills", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-command-ext-"))
    const pluginsDir = path.join(workspace, "plugins")
    const skillsDir = path.join(workspace, "skills")
    await mkdir(pluginsDir, { recursive: true })
    await mkdir(path.join(skillsDir, "triage"), { recursive: true })
    await writeFile(
      path.join(pluginsDir, "audit.mjs"),
      `export default {
        name: "audit",
        tools: [{ name: "audit.echo", description: "echo", parameters: { _def: {} }, execute: async () => "ok" }],
        hooks: { onSessionStart: async () => null, onSessionEnd: async () => {} },
        events: [() => {}]
      }\n`,
      "utf8",
    )
    await writeFile(
      path.join(skillsDir, "triage", "SKILL.md"),
      `---
name: triage
description: Investigate the current issue.
---

Use a deterministic checklist.
`,
      "utf8",
    )

    const [pluginsList, pluginInspect, skillsList, skillInspect] = await Promise.all([
      collectDetailed(runAgent({
        source: "manual",
        agent: "unused",
        input: "/plugin",
        workingDirectory: workspace,
      }, { pluginsDir, skillsDir })),
      collectDetailed(runAgent({
        source: "manual",
        agent: "unused",
        input: "/plugin audit",
        workingDirectory: workspace,
      }, { pluginsDir, skillsDir })),
      collectDetailed(runAgent({
        source: "manual",
        agent: "unused",
        input: "/skill",
        workingDirectory: workspace,
      }, { pluginsDir, skillsDir })),
      collectDetailed(runAgent({
        source: "manual",
        agent: "unused",
        input: "/skill triage",
        workingDirectory: workspace,
      }, { pluginsDir, skillsDir })),
    ])

    expect(pluginsList.result).toMatchObject({ ok: true })
    expect(pluginsList.result.output).toContain("Plugins:")
    expect(pluginsList.result.output).toContain("- audit")
    expect(pluginInspect.result).toMatchObject({ ok: true })
    expect(pluginInspect.result.output).toContain("Plugin: audit")
    expect(pluginInspect.result.output).toContain("tools: audit.echo")
    expect(pluginInspect.result.output).toContain("hooks: onSessionEnd, onSessionStart")
    expect(pluginInspect.result.output).toContain("events: 1")
    expect(skillsList.result).toMatchObject({ ok: true })
    expect(skillsList.result.output).toContain("Skills:")
    expect(skillsList.result.output).toContain("- triage")
    expect(skillInspect.result).toMatchObject({ ok: true })
    expect(skillInspect.result.output).toContain("Skill: triage")
    expect(skillInspect.result.output).toContain("description: Investigate the current issue.")
  })

  it("updates the active session when /fork and /compact run through chat turns", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-command-session-"))
    const session: PersistedSession = {
      id: "run_session_seed",
      createdAt: "2024-01-01T00:00:00.000Z",
      updatedAt: "2024-01-01T00:00:00.000Z",
      kind: "agent",
      agent: "coding",
      model: "scripted.local",
      workingDirectory: workspace,
      allowedRoots: [workspace],
      history: [
        { kind: "assistant", content: "start" },
        { kind: "assistant", content: "middle" },
        { kind: "assistant", content: "end" },
      ],
      messages: [{ role: "system", content: "cached system prompt" }],
      permissionCache: [{ key: "k1", decision: { kind: "approved", scope: "session" } }],
    }

    const described = await runAgentTurn({
      agent: "coding",
      input: "/session",
      workingDirectory: workspace,
      session,
      options: { tracesDir: workspace },
    })
    expect(described.result).toMatchObject({ ok: true })
    expect(described.result.output).toContain("Session: run_session_seed")
    expect(described.result.output).toContain("history entries: 3")
    expect(described.result.output).toContain("permission cache: 1 entries (approved: 1, denied: 0)")

    const forked = await runAgentTurn({
      agent: "coding",
      input: "/fork 1",
      workingDirectory: workspace,
      session,
      options: { tracesDir: workspace },
    })

    expect(forked.result).toMatchObject({ ok: true })
    expect(forked.session?.id).not.toBe(session.id)
    expect(forked.session?.history).toHaveLength(2)
    expect(forked.result.output).toContain(`Forked session: ${session.id} -> ${forked.session?.id}`)

    const compacted = await runAgentTurn({
      agent: "coding",
      input: "/compact focused recap",
      workingDirectory: workspace,
      session: forked.session,
      options: { tracesDir: workspace },
    })

    expect(compacted.result).toMatchObject({ ok: true })
    expect(compacted.session?.id).toBe(forked.session?.id)
    expect(compacted.session?.history).toHaveLength(1)
    expect(compacted.result.output).toContain(`Compacted session: ${forked.session?.id}`)
    expect((compacted.session?.history[0] as { content?: string })?.content).toContain("focused recap")
  })

  it("streams concise runtime events during interactive chat turns", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-command-chat-"))
    const agentsDir = path.join(workspace, "agents")
    await mkdir(agentsDir, { recursive: true })
    await writeFile(path.join(workspace, "note.txt"), "hello", "utf8")
    await writeFile(
      path.join(agentsDir, "coding.md"),
      `---
model: scripted.local
tools:
  - fs.read
skills: []
---

Read note.txt.
`,
      "utf8",
    )

    const writes: string[] = []
    const prompts = ["read note", "a", "/exit"]
    await runChatSession({
      agent: "coding",
      workingDirectory: workspace,
      allowedRoots: [workspace],
      metadata: {
        script: [
          { toolCalls: [{ name: "fs.read", args: { path: "note.txt" } }] },
          { outputText: "done" },
        ],
      },
      io: {
        write(message) {
          writes.push(message)
        },
        async prompt(message) {
          writes.push(`prompt:${message}`)
          return prompts.shift() ?? null
        },
      },
      options: { agentsDir },
    })

    expect(writes.some((message) => message.startsWith("[permission] requested read via fs.read -> ") && message.endsWith("/note.txt"))).toBe(true)
    expect(writes).toContain("[permission] approved read via fs.read (session)")
    expect(writes).toContain("[tool] fs.read started")
    expect(writes).toContain("[tool] fs.read completed")
    expect(writes).toContain("[run] finished")
    expect(writes).toContain("done")
  })

  it("treats unknown leading-slash input as a normal prompt", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-command-"))

    const handle = runAgent({
      source: "manual",
      agent: "coding",
      input: "/unknown",
      workingDirectory: workspace,
    }, { agentsDir: defaultAgentsDir })

    const { events, result } = await collectDetailed(handle)
    expect(result).toMatchObject({ ok: true, output: "Echo: /unknown" })
    expect(events.map((event) => event.type)).toEqual([
      "config.resolved",
      "run.started",
      "prompt.built",
      "llm.called",
      "llm.response",
      "run.finished",
    ])
  })

  it("treats absolute filesystem paths as normal prompts instead of slash commands", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-command-"))

    const handle = runAgent({
      source: "manual",
      agent: "coding",
      input: "/tmp/example.txt",
      workingDirectory: workspace,
    }, { agentsDir: defaultAgentsDir })

    const { result } = await collectDetailed(handle)
    expect(result).toMatchObject({ ok: true, output: "Echo: /tmp/example.txt" })
  })
})

describe("Git tools", () => {
  it("runs git.status and git.diff against the workspace repository", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-git-"))
    const agentsDir = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-git-agents-"))
    const tracesDir = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-git-traces-"))
    const repoRoot = await realpath(workspace)
    await initGitRepository(workspace)
    await writeFile(
      path.join(agentsDir, "git-review.md"),
      `---
model: scripted.local
tools:
  - git.status
  - git.diff
skills: []
---

You review git state.
`,
      "utf8",
    )
    await writeFile(path.join(workspace, "note.txt"), "hello\n", "utf8")
    await runGit(workspace, ["add", "note.txt"])
    await runGit(workspace, ["commit", "-m", "Initial commit"])
    await writeFile(path.join(workspace, "note.txt"), "hello\nupdated\n", "utf8")

    const handle = runAgent(
      {
        source: "manual",
        agent: "git-review",
        input: "inspect repo",
        workingDirectory: workspace,
        metadata: {
          script: [
            {
              toolCalls: [
                { name: "git.status", args: {} },
                { name: "git.diff", args: {} },
              ],
            },
            { outputText: "done" },
          ],
        },
      },
      {
        agentsDir,
        tracesDir,
        permissionRules: [{ permission: "read", pattern: "**", action: "allow" }],
      },
    )

    const { events, result } = await collectDetailed(handle)
    expect(result).toMatchObject({ ok: true, output: "done" })

    const completed = events.filter((event) => event.type === "tool.completed").map((event) => event.data) as Array<{
      tool: string
      ok: boolean
      result: Record<string, unknown>
    }>
    expect(completed).toHaveLength(2)
    expect(completed[0]).toMatchObject({
      tool: "git.status",
      ok: true,
      result: {
        root: repoRoot,
        clean: false,
        entries: [
          expect.objectContaining({
            path: "note.txt",
            workingTreeStatus: "M",
          }),
        ],
      },
    })
    expect(completed[1]).toMatchObject({
      tool: "git.diff",
      ok: true,
      result: {
        root: repoRoot,
        cached: false,
        empty: false,
      },
    })
    expect(String(completed[1].result.diff)).toContain("+updated")
  })

  it("uses read permissions for git inspection tools", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-git-"))
    const agentsDir = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-git-agents-"))
    await initGitRepository(workspace)
    await writeFile(
      path.join(agentsDir, "git-review.md"),
      `---
model: scripted.local
tools:
  - git.status
skills: []
---

You review git state.
`,
      "utf8",
    )

    const handle = runAgent(
      {
        source: "manual",
        agent: "git-review",
        input: "inspect repo",
        workingDirectory: workspace,
        metadata: {
          script: [{ toolCalls: [{ name: "git.status", args: {} }] }],
        },
      },
      {
        agentsDir,
        permissionRules: [{ permission: "read", pattern: "**", action: "deny" }],
      },
    )

    const { result } = await collectDetailed(handle)
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("permission.denied")
  })

  it("creates a branch and a commit through write-gated git tools", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-git-"))
    const agentsDir = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-git-agents-"))
    const tracesDir = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-git-traces-"))
    const repoRoot = await realpath(workspace)
    await initGitRepository(workspace)
    await writeFile(
      path.join(agentsDir, "git-write.md"),
      `---
model: scripted.local
tools:
  - git.branch
  - git.commit
skills: []
---

You mutate git state.
`,
      "utf8",
    )
    await writeFile(path.join(workspace, "note.txt"), "hello\n", "utf8")
    await runGit(workspace, ["add", "note.txt"])
    await runGit(workspace, ["commit", "-m", "Initial commit"])
    await writeFile(path.join(workspace, "note.txt"), "hello\nupdated\n", "utf8")

    const handle = runAgent(
      {
        source: "manual",
        agent: "git-write",
        input: "mutate repo",
        workingDirectory: workspace,
        metadata: {
          script: [
            {
              toolCalls: [
                { name: "git.branch", args: { name: "feature/test-branch" } },
                { name: "git.commit", args: { message: "Record update", all: true } },
              ],
            },
            { outputText: "done" },
          ],
        },
      },
      {
        agentsDir,
        tracesDir,
        permissionRules: [{ permission: "write", pattern: "**", action: "allow" }],
      },
    )

    const { events, result } = await collectDetailed(handle)
    expect(result).toMatchObject({ ok: true, output: "done" })
    const completed = events.filter((event) => event.type === "tool.completed").map((event) => event.data) as Array<{
      tool: string
      ok: boolean
      result: Record<string, unknown>
    }>
    expect(completed).toHaveLength(2)
    expect(completed[0]).toMatchObject({
      tool: "git.branch",
      ok: true,
      result: {
        root: repoRoot,
        name: "feature/test-branch",
        checkedOut: true,
        currentBranch: "feature/test-branch",
      },
    })
    expect(completed[1]).toMatchObject({
      tool: "git.commit",
      ok: true,
      result: {
        root: repoRoot,
        message: "Record update",
        all: true,
        branch: "feature/test-branch",
      },
    })
    const { stdout: branch } = await runGit(workspace, ["rev-parse", "--abbrev-ref", "HEAD"])
    const { stdout: message } = await runGit(workspace, ["log", "-1", "--pretty=%s"])
    expect(branch.trim()).toBe("feature/test-branch")
    expect(message.trim()).toBe("Record update")
  })

  it("uses write permissions for git mutation tools", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-git-"))
    const agentsDir = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-git-agents-"))
    await initGitRepository(workspace)
    await writeFile(
      path.join(agentsDir, "git-write.md"),
      `---
model: scripted.local
tools:
  - git.branch
skills: []
---

You mutate git state.
`,
      "utf8",
    )

    const handle = runAgent(
      {
        source: "manual",
        agent: "git-write",
        input: "mutate repo",
        workingDirectory: workspace,
        metadata: {
          script: [{ toolCalls: [{ name: "git.branch", args: { name: "feature/blocked" } }] }],
        },
      },
      {
        agentsDir,
        permissionRules: [{ permission: "write", pattern: "**", action: "deny" }],
      },
    )

    const { result } = await collectDetailed(handle)
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("permission.denied")
  })

  it("fails explicitly when git tools run outside a repository", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-git-"))
    const agentsDir = await mkdtemp(path.join(os.tmpdir(), "belay-runtime-git-agents-"))
    await writeFile(
      path.join(agentsDir, "git-review.md"),
      `---
model: scripted.local
tools:
  - git.status
skills: []
---

You review git state.
`,
      "utf8",
    )

    const handle = runAgent(
      {
        source: "manual",
        agent: "git-review",
        input: "inspect repo",
        workingDirectory: workspace,
        metadata: {
          script: [{ toolCalls: [{ name: "git.status", args: {} }] }],
        },
      },
      {
        agentsDir,
        permissionRules: [{ permission: "read", pattern: "**", action: "allow" }],
      },
    )

    const { result } = await collectDetailed(handle)
    expect(result.ok).toBe(false)
    expect(result.error?.code).toBe("tool.execution_failed")
    expect(result.error?.message).toContain("not inside a git repository")
  })
})
