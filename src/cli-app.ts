import { readFile, readdir } from "node:fs/promises"
import path from "node:path"
import process from "node:process"
import { createInterface as createPromptInterface } from "node:readline/promises"
import { createInterface as createLineInterface } from "node:readline"
import { fail, toRuntimeError } from "./errors.js"
import { loadProjectConfig } from "./config/load.js"
import { exitCodeFor } from "./errors.js"
import { runAgent } from "./gateway/run.js"
import { runChatSession } from "./live/chat.js"
import { createHttpChatTriggerServer } from "./live/http-trigger.js"
import { runTriggerListener } from "./live/listen.js"
import { loadPersistedSession } from "./session/store.js"
import type { RunResult, PermissionRule } from "./types.js"
import { runWorkflow } from "./workflows/run.js"

export interface CliIo {
  stdout(message: string): void
  stderr(message: string): void
  prompt?(message: string): Promise<string | null>
  stdin?: AsyncIterable<string>
}

const DEFAULT_AGENT = "coding"

interface ParsedCliArguments {
  cwd?: string
  script?: string
  allowRead: boolean
  allowWrite: boolean
  noAgents: boolean
  help: boolean
  target?: string
  prompt?: string
  triggerPort?: string
  triggerHost?: string
  resume?: string
}

const CLI_FLAGS = ["--cwd", "--script", "--allow-read", "--allow-write", "--no-agents", "--trigger-port", "--trigger-host", "--resume", "-h", "--help"] as const

export function usageText() {
  return (
    `Usage:\n` +
    `  belay run <agent> <prompt> [--cwd <dir>] [--script <file>] [--allow-read] [--allow-write] [--no-agents]\n` +
    `  belay chat [agent] [--cwd <dir>] [--script <file>] [--allow-read] [--allow-write] [--no-agents] [--trigger-port <port>] [--trigger-host <host>] [--resume <runId>]\n` +
    `  belay listen [agent] [--cwd <dir>] [--script <file>] [--allow-read] [--allow-write] [--no-agents]\n` +
    `  belay workflow <name> [prompt] [--cwd <dir>] [--script <file>] [--allow-read] [--allow-write] [--no-agents]\n` +
    `  belay logs [dir]\n\n` +
    `Options:\n` +
    `  --cwd <dir>      Run from a specific workspace directory\n` +
    `  --script <file>  Load a scripted transcript from JSON\n` +
    `  --allow-read     Auto-allow matching read requests for this invocation\n` +
    `  --allow-write    Auto-allow matching write requests for this invocation\n` +
    `  --no-agents      Disable workspace AGENTS.md loading\n` +
    `  --trigger-port <port>  Expose a chat trigger HTTP endpoint (chat only; use 0 for a random port)\n` +
    `  --trigger-host <host>  Bind the chat trigger HTTP endpoint host (chat only; default 127.0.0.1)\n` +
    `  --resume <runId> Resume a persisted chat session by its session ID (chat only)\n` +
    `  -h, --help       Show this help text\n\n` +
    `Notes:\n` +
    `  Use -- before a workflow prompt that begins with - (for example: belay workflow triage -- --help)\n` +
    `  chat/listen default to agent "${DEFAULT_AGENT}" when omitted\n` +
    `  belay listen reads newline-delimited plain text or JSON trigger payloads from stdin\n` +
    `  belay chat can expose POST http://127.0.0.1:<port>/trigger for background triggers`
  )
}

function readFlag(argv: string[], name: string) {
  const index = argv.indexOf(name)
  if (index === -1) return undefined
  return argv[index + 1]
}

function hasFlag(argv: string[], name: string) {
  return argv.includes(name)
}

async function loadChatResumeSession(workingDirectory: string, runId: string) {
  const project = await loadProjectConfig(workingDirectory)
  const tracesDir = project.config.tracesDir ?? workingDirectory
  return await loadPersistedSession(tracesDir, runId)
}

function parseInvocationArgs(command: "run" | "workflow" | "chat" | "listen", argv: string[]): ParsedCliArguments {
  const parsed: ParsedCliArguments = {
    allowRead: false,
    allowWrite: false,
    noAgents: false,
    help: false,
  }

  const promptTokens: string[] = []
  let state: "before-target" | "after-target" | "after-prompt" = "before-target"
  let rawPrompt = false

  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index]

    if (rawPrompt) {
      promptTokens.push(value)
      parsed.prompt = promptTokens.join(" ")
      state = "after-prompt"
      continue
    }

    if (state === "before-target") {
      if (value === "--cwd" || value === "--script" || value === "--trigger-port" || value === "--trigger-host" || value === "--resume") {
        const next = argv[index + 1]
        if (value === "--cwd") parsed.cwd = next
        if (value === "--script") parsed.script = next
        if (value === "--trigger-port") parsed.triggerPort = next
        if (value === "--trigger-host") parsed.triggerHost = next
        if (value === "--resume") parsed.resume = next
        index += 1
        continue
      }
      if (value === "--allow-read") {
        parsed.allowRead = true
        continue
      }
      if (value === "--allow-write") {
        parsed.allowWrite = true
        continue
      }
      if (value === "--no-agents") {
        parsed.noAgents = true
        continue
      }
      if (value === "-h" || value === "--help") {
        parsed.help = true
        continue
      }
      parsed.target = value
      state = "after-target"
      continue
    }

    if (state === "after-target") {
      if (value === "--") {
        rawPrompt = true
        state = "after-prompt"
        continue
      }
      if (command !== "run" && CLI_FLAGS.includes(value as (typeof CLI_FLAGS)[number])) {
        state = "after-prompt"
        index -= 1
        continue
      }
      promptTokens.push(value)
      parsed.prompt = promptTokens.join(" ")
      state = "after-prompt"
      continue
    }

    if (value === "--") {
      rawPrompt = true
      continue
    }
    if (value === "--cwd" || value === "--script" || value === "--trigger-port" || value === "--trigger-host" || value === "--resume") {
      const next = argv[index + 1]
      if (value === "--cwd") parsed.cwd = next
      if (value === "--script") parsed.script = next
      if (value === "--trigger-port") parsed.triggerPort = next
      if (value === "--trigger-host") parsed.triggerHost = next
      if (value === "--resume") parsed.resume = next
      index += 1
      continue
    }
    if (value === "--allow-read") {
      parsed.allowRead = true
      continue
    }
    if (value === "--allow-write") {
      parsed.allowWrite = true
      continue
    }
    if (value === "--no-agents") {
      parsed.noAgents = true
      continue
    }
    if (value === "-h" || value === "--help") {
      parsed.help = true
      continue
    }
    promptTokens.push(value)
    parsed.prompt = promptTokens.join(" ")
  }

  return parsed
}

function rules(argv: string[]): PermissionRule[] {
  const out: PermissionRule[] = []
  if (hasFlag(argv, "--allow-read")) out.push({ permission: "read", pattern: "**", action: "allow" })
  if (hasFlag(argv, "--allow-write")) out.push({ permission: "write", pattern: "**", action: "allow" })
  return out
}

function parseTriggerPort(value: string | undefined) {
  if (value === undefined) return undefined
  if (!/^\d+$/.test(value)) fail("config.invalid", `Invalid --trigger-port value: ${value}`, "config", false)
  const port = Number(value)
  if (!Number.isInteger(port) || port < 0 || port > 65535) {
    fail("config.invalid", `Invalid --trigger-port value: ${value}`, "config", false)
  }
  return port
}

async function loadScript(scriptFile: string) {
  const file = path.resolve(scriptFile)
  let raw = ""
  try {
    raw = await readFile(file, "utf8")
  } catch (error) {
    fail("config.invalid", `Unable to read script file ${file}`, "config", false, {
      file,
      error: error instanceof Error ? error.message : String(error),
    })
  }

  try {
    return JSON.parse(raw)
  } catch (error) {
    fail("config.invalid", `Invalid JSON in script file ${file}`, "config", false, {
      file,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

async function createPromptAdapter(io: CliIo) {
  if (io.prompt) return { prompt: io.prompt, close: async () => {} }
  const prompt = createPromptInterface({ input: process.stdin, output: process.stdout })
  return {
    prompt: async (message: string) => {
      try {
        return await prompt.question(message)
      } catch {
        return null
      }
    },
    close: async () => prompt.close(),
  }
}

function createStdinAdapter(io: CliIo) {
  if (io.stdin) return { stdin: io.stdin, close: async () => {} }
  const lines = createLineInterface({ input: process.stdin, crlfDelay: Infinity })
  return {
    stdin: lines as AsyncIterable<string>,
    close: async () => lines.close(),
  }
}

export async function runCli(
  argv: string[],
  io: CliIo = {
    stdout: (message) => console.log(message),
    stderr: (message) => console.error(message),
  },
) {
  try {
    const command = argv[2]
    if (!command) {
      io.stderr(usageText())
      return 3
    }

    if (["help", "-h", "--help"].includes(command)) {
      io.stdout(usageText())
      return 0
    }

    if (command === "logs") {
      const dir = path.resolve(readFlag(argv, "--cwd") ?? argv[3] ?? process.cwd())
      const projectConfig = await loadProjectConfig(dir)
      const runs = path.join(projectConfig.config.tracesDir ?? dir, ".runs")
      try {
        const entries = (await readdir(runs)).sort()
        for (const entry of entries) io.stdout(path.join(runs, entry, "run.jsonl"))
        return 0
      } catch {
        io.stderr(`No traces found in ${runs}`)
        return 4
      }
    }

    if (!["run", "workflow"].includes(command)) {
      if (!["chat", "listen"].includes(command)) {
        io.stderr(usageText())
        return 3
      }
    }

    if (command === "chat" || command === "listen") {
      const parsedArgs = parseInvocationArgs(command, argv.slice(3))
      if (parsedArgs.prompt) {
        io.stderr(usageText())
        return 3
      }
      const cwd = path.resolve(parsedArgs.cwd ?? process.cwd())
      if (command !== "chat" && parsedArgs.resume) {
        fail("config.invalid", "--resume is only supported for belay chat", "config", false, { command })
      }
      const resumedSession = parsedArgs.resume ? await loadChatResumeSession(cwd, parsedArgs.resume) : undefined
      if (parsedArgs.target && resumedSession && parsedArgs.target !== resumedSession.agent) {
        fail(
          "config.invalid",
          `Cannot resume session ${parsedArgs.resume} with agent ${parsedArgs.target}; session uses agent ${resumedSession.agent}`,
          "config",
          false,
          {
            runId: parsedArgs.resume,
            requestedAgent: parsedArgs.target,
            sessionAgent: resumedSession.agent,
          },
        )
      }
      const target = resumedSession?.agent ?? parsedArgs.target ?? DEFAULT_AGENT
      const scriptFile = parsedArgs.script
      const script = scriptFile ? await loadScript(scriptFile) : undefined
      const permissionRules = rules([
        ...(parsedArgs.allowRead ? ["--allow-read"] : []),
        ...(parsedArgs.allowWrite ? ["--allow-write"] : []),
      ])
      if (command === "chat") {
        const triggerServer =
          parsedArgs.triggerPort !== undefined || parsedArgs.triggerHost
            ? await createHttpChatTriggerServer({
                host: parsedArgs.triggerHost,
                port: parseTriggerPort(parsedArgs.triggerPort),
              })
            : undefined
        const prompt = await createPromptAdapter(io)
        try {
          if (triggerServer) io.stdout(`Background trigger endpoint: ${triggerServer.url}`)
          await runChatSession({
            agent: target,
            workingDirectory: cwd,
            metadata: script ? { script } : undefined,
            io: {
              write: (message) => io.stdout(message),
              prompt: prompt.prompt,
            },
            options: {
              permissionRules,
              loadWorkspaceInstructions: !parsedArgs.noAgents,
              resumeSession: resumedSession,
            },
            triggerSource: triggerServer,
          })
          return 0
        } finally {
          await prompt.close()
        }
      }

      const stdin = createStdinAdapter(io)
      try {
        await runTriggerListener({
          agent: target,
          workingDirectory: cwd,
          metadata: script ? { script } : undefined,
          triggers: stdin.stdin,
          io: {
            write: (message) => io.stdout(message),
          },
          options: {
            permissionRules,
            loadWorkspaceInstructions: !parsedArgs.noAgents,
          },
        })
        return 0
      } finally {
        await stdin.close()
      }
    }

    if (!["run", "workflow"].includes(command)) {
      io.stderr(usageText())
      return 3
    }

    const parsedCommand = command as "run" | "workflow"
    const parsedArgs = parseInvocationArgs(parsedCommand, argv.slice(3))
    const target = parsedArgs.target
    if (!target || (parsedCommand === "run" && !parsedArgs.prompt)) {
      io.stderr(usageText())
      return 3
    }

    const cwd = path.resolve(parsedArgs.cwd ?? process.cwd())
    const scriptFile = parsedArgs.script
    const script = scriptFile ? await loadScript(scriptFile) : undefined
    const invocationBase = {
      source: "manual" as const,
      workingDirectory: cwd,
      metadata: script ? { script } : undefined,
      loadWorkspaceInstructions: !parsedArgs.noAgents,
    }
    const permissionRules = rules([
      ...(parsedArgs.allowRead ? ["--allow-read"] : []),
      ...(parsedArgs.allowWrite ? ["--allow-write"] : []),
    ])
    const handle = (() => {
      if (parsedCommand === "run") {
        const prompt = parsedArgs.prompt
        if (!prompt) {
          io.stderr(usageText())
          return null
        }
        return runAgent(
          {
            ...invocationBase,
            agent: target,
            input: prompt,
          },
          { permissionRules },
        )
      }
      return runWorkflow(
        {
          ...invocationBase,
          workflow: target,
          input: parsedArgs.prompt ?? "",
        },
        { permissionRules },
      )
    })()
    if (!handle) return 3

    for await (const event of handle.events) {
      if (event.type === "run.finished") io.stdout((event.data as { output?: string }).output ?? "")
      if (event.type === "run.failed") io.stderr(JSON.stringify((event.data as { error?: unknown }).error))
    }

    const result = await handle.result
    return exitCodeFor(result as RunResult)
  } catch (error) {
    const runtime = toRuntimeError(error)
    io.stderr(JSON.stringify(runtime))
    return exitCodeFor({ ok: false, error: runtime })
  }
}
