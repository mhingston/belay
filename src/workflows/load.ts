import { readFile } from "node:fs/promises"
import path from "node:path"
import { z } from "zod"
import { fail } from "../errors.js"
import type { Workflow } from "../types.js"

const workflowStepSchema = z
  .object({
    id: z.string().min(1),
    agent: z.string().min(1),
    input: z.string().optional(),
    metadata: z.record(z.string(), z.unknown()).optional(),
  })
  .strict()

const workflowSchema = z
  .object({
    name: z.string().min(1).optional(),
    description: z.string().min(1).optional(),
    steps: z.array(workflowStepSchema).min(1),
  })
  .strict()

export interface LoadedWorkflow extends Workflow {
  path: string
}

export async function loadWorkflow(root: string, name: string): Promise<LoadedWorkflow> {
  const file = path.join(root, `${name}.json`)
  let raw = ""

  try {
    raw = await readFile(file, "utf8")
  } catch {
    fail("config.invalid", `Unknown workflow: ${name}`, "config", false, { path: file, workflow: name })
  }

  let parsedJson: unknown
  try {
    parsedJson = JSON.parse(raw)
  } catch (error) {
    fail("config.invalid", `Invalid workflow JSON for ${name}`, "config", false, {
      path: file,
      workflow: name,
      error: error instanceof Error ? error.message : String(error),
    })
  }

  const parsed = workflowSchema.safeParse(parsedJson)
  if (!parsed.success) {
    fail("config.invalid", `Invalid workflow at ${file}`, "config", false, {
      path: file,
      workflow: name,
      issues: parsed.error.issues.map((issue) => ({
        path: issue.path.length ? issue.path.join(".") : "$",
        message: issue.message,
      })),
    })
  }

  if (parsed.data.name && parsed.data.name !== name) {
    fail("config.invalid", `Workflow ${name} name must match file name`, "config", false, {
      path: file,
      workflow: name,
      actualName: parsed.data.name,
    })
  }

  const seen = new Set<string>()
  for (const step of parsed.data.steps) {
    if (seen.has(step.id)) {
      fail("config.invalid", `Workflow ${name} contains duplicate step id ${step.id}`, "config", false, {
        path: file,
        workflow: name,
        stepId: step.id,
      })
    }
    seen.add(step.id)
  }

  return {
    name,
    description: parsed.data.description,
    steps: parsed.data.steps,
    path: file,
  }
}
