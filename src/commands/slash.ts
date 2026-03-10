import { readdir } from "node:fs/promises"
import path from "node:path"
import { loadAgent } from "../agents/load.js"
import { fail } from "../errors.js"
import { loadPlugins } from "../plugins/load.js"
import { loadSkills } from "../skills/load.js"
import { loadWorkflow } from "../workflows/load.js"

export interface SlashCommand {
  name: string
  args: string[]
}

export type SlashCommandParseResult =
  | { kind: "none" }
  | { kind: "command"; command: SlashCommand }
  | { kind: "error"; name: string | null; message: string }

const KNOWN_SLASH_COMMANDS = ["agent", "compact", "fork", "help", "model", "plugin", "session", "skill", "workflow"] as const

interface SlashCommandContext {
  agentsDir: string
  pluginsDir: string
  skillsDir: string
  workflowsDir: string
  allowedTools?: string[]
  describeSession?(): Promise<string> | string
  forkSession?(afterHistoryIndex?: number): Promise<SlashCommandExecutionResult>
  compactSession?(summary: string): Promise<SlashCommandExecutionResult>
  listModels?(): string[]
  getActiveModel?(): string
  switchModel?(modelId: string): Promise<SlashCommandExecutionResult>
}

export interface SlashCommandExecutionResult {
  output: string
  sessionId?: string
}

interface SlashCommandDefinition {
  description: string
  usage: string
  execute(args: string[], ctx: SlashCommandContext): Promise<string | SlashCommandExecutionResult>
}

function tokenize(input: string) {
  const tokens: string[] = []
  let current = ""
  let quote: "'" | '"' | null = null

  for (let index = 0; index < input.length; index += 1) {
    const character = input[index]
    if (character === "\\") {
      index += 1
      if (index >= input.length) {
        current += "\\"
        break
      }
      current += input[index]
      continue
    }

    if (quote) {
      if (character === quote) {
        quote = null
      } else {
        current += character
      }
      continue
    }

    if (character === '"' || character === "'") {
      quote = character
      continue
    }

    if (/\s/.test(character)) {
      if (current) {
        tokens.push(current)
        current = ""
      }
      continue
    }

    current += character
  }

  if (quote) {
    return { ok: false as const, message: `Unterminated ${quote} quote in slash command input` }
  }

  if (current) tokens.push(current)
  return { ok: true as const, tokens }
}

export function parseSlashCommand(input: string): SlashCommandParseResult {
  if (!input.startsWith("/")) return { kind: "none" }

  const tokenized = tokenize(input.slice(1))
  if (!tokenized.ok) return { kind: "error", name: null, message: tokenized.message }
  if (!tokenized.tokens.length) return { kind: "error", name: null, message: "Missing slash command name" }

  const [name, ...args] = tokenized.tokens
  const normalizedName = name.toLowerCase()
  if (!KNOWN_SLASH_COMMANDS.includes(normalizedName as (typeof KNOWN_SLASH_COMMANDS)[number])) {
    return { kind: "none" }
  }

  return {
    kind: "command",
    command: {
      name: normalizedName,
      args,
    },
  }
}

async function listByExtension(root: string, extension: string) {
  try {
    const entries = await readdir(root, { withFileTypes: true })
    return entries
      .filter((entry) => entry.isFile() && entry.name.endsWith(extension))
      .map((entry) => path.basename(entry.name, extension))
      .sort((left, right) => left.localeCompare(right))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
}

async function listSkillNames(root: string) {
  try {
    const entries = await readdir(root, { withFileTypes: true })
    const discovered = await Promise.all(
      entries
        .filter((entry) => entry.isDirectory())
        .map(async (entry) => {
          try {
            const children = await readdir(path.join(root, entry.name))
            return children.includes("SKILL.md") ? entry.name : null
          } catch {
            return null
          }
        }),
    )
    return discovered.filter((entry): entry is string => Boolean(entry)).sort((left, right) => left.localeCompare(right))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
}

function formatList(title: string, items: string[], empty: string) {
  if (!items.length) return empty
  return `${title}:\n${items.map((item) => `- ${item}`).join("\n")}`
}

function parseOptionalHistoryIndex(value: string | undefined) {
  if (value === undefined) return undefined
  if (!/^-?\d+$/.test(value)) fail("command.failed", `Invalid history index: ${value}`, "system", false, { value })
  return Number(value)
}

function formatPluginDetails(loaded: Awaited<ReturnType<typeof loadPlugins>>[number]) {
  const hooks = Object.keys(loaded.plugin.hooks ?? {}).sort()
  return [
    `Plugin: ${loaded.name}`,
    ...(loaded.path ? [`path: ${loaded.path}`] : []),
    ...(loaded.plugin.requires?.core ? [`requires.core: ${loaded.plugin.requires.core}`] : []),
    `tools: ${loaded.plugin.tools?.length ? loaded.plugin.tools.map((tool) => tool.name).join(", ") : "(none)"}`,
    `hooks: ${hooks.length ? hooks.join(", ") : "(none)"}`,
    `events: ${loaded.plugin.events?.length ?? 0}`,
  ].join("\n")
}

function normalizeExecution(result: string | SlashCommandExecutionResult): SlashCommandExecutionResult {
  return typeof result === "string" ? { output: result } : result
}

function commandRegistry(): Record<string, SlashCommandDefinition> {
  return {
    help: {
      description: "Show available slash commands or command-specific help.",
      usage: "/help [command]",
      async execute(args) {
        if (!args.length) {
          return [
            "Available commands:",
            ...Object.entries(commandRegistry())
              .sort(([left], [right]) => left.localeCompare(right))
              .map(([name, command]) => `- /${name}: ${command.description}`),
          ].join("\n")
        }

        const target = args[0].replace(/^\//, "").toLowerCase()
        const command = commandRegistry()[target]
        if (!command) {
          fail("command.failed", `Unknown command: /${target}`, "system", false, {
            command: target,
            available: Object.keys(commandRegistry()).sort(),
          })
        }
        return [`/${target}`, command.description, `Usage: ${command.usage}`].join("\n")
      },
    },
    agent: {
      description: "List available agents or inspect a specific agent.",
      usage: "/agent [name]",
      async execute(args, ctx) {
        if (!args.length) {
          const names = await listByExtension(ctx.agentsDir, ".md")
          return formatList("Agents", names, `No agents found in ${ctx.agentsDir}`)
        }

          const agent = await loadAgent(ctx.agentsDir, args[0], ctx.allowedTools, {
            validateAllowedTools: false,
          })
        return [
          `Agent: ${agent.name}`,
          `model: ${agent.model}`,
          `tools: ${agent.tools.length ? agent.tools.join(", ") : "(none)"}`,
          `skills: ${agent.skills.length ? agent.skills.join(", ") : "(none)"}`,
        ].join("\n")
      },
    },
    session: {
      description: "Show the active chat session metadata.",
      usage: "/session",
      async execute(_args, ctx) {
        return ctx.describeSession ? await ctx.describeSession() : "No active session metadata available."
      },
    },
    fork: {
      description: "Fork the active persisted session and switch chat to the branch.",
      usage: "/fork [historyIndex]",
      async execute(args, ctx) {
        if (!ctx.forkSession) {
          fail("command.failed", "Session forking is unavailable in this context", "system", false)
        }
        return ctx.forkSession(parseOptionalHistoryIndex(args[0]))
      },
    },
    compact: {
      description: "Compact the active session into a required explicit summary.",
      usage: "/compact <summary>",
      async execute(args, ctx) {
        const summary = args.join(" ").trim()
        if (!summary) {
          fail("command.failed", "Usage: /compact <summary>", "system", false)
        }
        if (!ctx.compactSession) {
          fail("command.failed", "Session compaction is unavailable in this context", "system", false)
        }
        return ctx.compactSession(summary)
      },
    },
    model: {
      description: "Inspect the active model or switch to a configured model for the current session.",
      usage: "/model [model-id]",
      async execute(args, ctx) {
        if (!args.length) {
          const active = ctx.getActiveModel ? ctx.getActiveModel() : "(unknown)"
          const available = ctx.listModels ? ctx.listModels() : []
          const lines = [`Active model: ${active}`]
          if (available.length) lines.push(`Available: ${available.join(", ")}`)
          return lines.join("\n")
        }

        const targetModel = args[0]
        if (!ctx.switchModel) {
          fail("command.failed", "Model switching is unavailable in this context", "system", false)
        }
        return ctx.switchModel(targetModel)
      },
    },
    plugin: {
      description: "List available plugins or inspect a specific plugin.",
      usage: "/plugin [name]",
      async execute(args, ctx) {
        const plugins = await loadPlugins({
          enabled: true,
          pluginsDir: ctx.pluginsDir,
        })
        if (!args.length) {
          return formatList("Plugins", plugins.map((plugin) => plugin.name), `No plugins found in ${ctx.pluginsDir}`)
        }

        const target = plugins.find((plugin) => plugin.name === args[0])
        if (!target) {
          fail("command.failed", `Unknown plugin: ${args[0]}`, "system", false, {
            plugin: args[0],
            available: plugins.map((plugin) => plugin.name),
          })
        }
        return formatPluginDetails(target)
      },
    },
    skill: {
      description: "List available skills or inspect a specific skill.",
      usage: "/skill [name]",
      async execute(args, ctx) {
        if (!args.length) {
          const names = await listSkillNames(ctx.skillsDir)
          return formatList("Skills", names, `No skills found in ${ctx.skillsDir}`)
        }

        const [skill] = await loadSkills(ctx.skillsDir, [args[0]])
        return [
          `Skill: ${skill.name}`,
          `path: ${skill.path}`,
          `description: ${skill.description}`,
        ].join("\n")
      },
    },
    workflow: {
      description: "List available workflows or inspect a specific workflow.",
      usage: "/workflow [name]",
      async execute(args, ctx) {
        if (!args.length) {
          const names = await listByExtension(ctx.workflowsDir, ".json")
          return formatList("Workflows", names, `No workflows found in ${ctx.workflowsDir}`)
        }

        const workflow = await loadWorkflow(ctx.workflowsDir, args[0])
        return [
          `Workflow: ${workflow.name}`,
          ...(workflow.description ? [`description: ${workflow.description}`] : []),
          `steps: ${workflow.steps.length}`,
          ...workflow.steps.map((step, index) => `${index + 1}. ${step.id} -> ${step.agent}`),
        ].join("\n")
      },
    },
  }
}

export function listSlashCommands() {
  return [...KNOWN_SLASH_COMMANDS].sort()
}

export async function executeSlashCommand(command: SlashCommand, ctx: SlashCommandContext) {
  const registry = commandRegistry()
  const definition = registry[command.name]
  if (!definition) {
    fail("command.failed", `Unknown command: /${command.name}`, "system", false, {
      command: command.name,
      available: Object.keys(registry).sort(),
    })
  }
  return normalizeExecution(await definition.execute(command.args, ctx))
}
