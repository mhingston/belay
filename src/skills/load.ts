import { readFile } from "node:fs/promises"
import path from "node:path"
import yaml from "js-yaml"
import { z } from "zod"
import { fail } from "../errors.js"
import type { Skill } from "../types.js"

const frontmatter = z
  .object({
    name: z.string().min(1),
    description: z.string().min(1),
  })
  .passthrough()

function split(markdown: string) {
  if (!markdown.startsWith("---\n")) return { data: {}, body: markdown.trim() }
  const end = markdown.indexOf("\n---\n", 4)
  if (end === -1) fail("config.invalid", "Unclosed skill frontmatter", "config")
  const raw = markdown.slice(4, end)
  return { data: yaml.load(raw) ?? {}, body: markdown.slice(end + 5).trim() }
}

export interface LoadedSkill extends Skill {
  path: string
}

export async function loadSkills(root: string, names: string[]): Promise<LoadedSkill[]> {
  const loaded: LoadedSkill[] = []

  for (const requestedName of names) {
    const file = path.join(root, requestedName, "SKILL.md")
    let text = ""
    try {
      text = await readFile(file, "utf8")
    } catch {
      fail("config.invalid", `Unknown skill: ${requestedName}`, "config", false, { path: file, skill: requestedName })
    }

    const parsed = split(text)
    const meta = frontmatter.safeParse(parsed.data)
    if (!meta.success) fail("config.invalid", meta.error.message, "config", false, { path: file, skill: requestedName })
    if (meta.data.name !== requestedName) {
      fail("config.invalid", `Skill ${requestedName} frontmatter name must match directory name`, "config", false, {
        path: file,
        skill: requestedName,
        actualName: meta.data.name,
      })
    }

    loaded.push({
      name: meta.data.name,
      description: meta.data.description,
      prompt: parsed.body,
      path: file,
    })
  }

  return loaded
}
