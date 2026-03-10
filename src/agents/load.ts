import { readFile } from "node:fs/promises"
import path from "node:path"
import yaml from "js-yaml"
import { z } from "zod"
import { fail } from "../errors.js"
import type { Agent } from "../types.js"
import { BUILT_IN_TOOL_NAMES } from "../tools/fs.js"

const permissionRule = z.object({
  permission: z.string().min(1),
  pattern: z.string().min(1),
  action: z.enum(["allow", "ask", "deny"]),
})

const frontmatter = z.object({
  model: z.string().min(1),
  tools: z.array(z.string()).default(["fs.read", "fs.write"]),
  skills: z.array(z.string()).default([]),
  mode: z.enum(["primary", "subagent", "all"]).optional(),
  hidden: z.boolean().optional(),
  permission: z.array(permissionRule).optional(),
})

function split(markdown: string) {
  if (!markdown.startsWith("---\n")) return { data: {}, body: markdown.trim() }
  const end = markdown.indexOf("\n---\n", 4)
  if (end === -1) fail("config.invalid", "Unclosed agent frontmatter", "config")
  const raw = markdown.slice(4, end)
  return { data: yaml.load(raw) ?? {}, body: markdown.slice(end + 5).trim() }
}

export async function loadAgent(
  root: string,
  name = "coding",
  allowedToolNames: string[] = [...BUILT_IN_TOOL_NAMES],
  options: { validateAllowedTools?: boolean } = {},
) {
  const file = path.join(root, `${name}.md`)
  let text = ""
  try {
    text = await readFile(file, "utf8")
  } catch {
    fail("config.invalid", `Unknown agent: ${name}`, "config", false, { path: file })
  }
  const parsed = split(text)
  const meta = frontmatter.safeParse(parsed.data)
  if (!meta.success) fail("config.invalid", meta.error.message, "config")
  const agent: Agent = {
    name,
    model: meta.data.model,
    prompt: parsed.body,
    tools: meta.data.tools,
    skills: meta.data.skills,
    mode: meta.data.mode,
    hidden: meta.data.hidden,
    permission: meta.data.permission,
  }
  if (options.validateAllowedTools === false) return agent
  const allowedTools = new Set(allowedToolNames)
  for (const tool of agent.tools) {
    if (!allowedTools.has(tool as (typeof BUILT_IN_TOOL_NAMES)[number])) {
      fail("config.invalid", `Agent ${name} references disallowed tool ${tool}`, "config", false, { agent: name, tool })
    }
  }
  return agent
}
