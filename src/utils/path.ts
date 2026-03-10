import { access, realpath } from "node:fs/promises"
import path from "node:path"
import { fail } from "../errors.js"

async function exists(file: string) {
  try {
    await access(file)
    return true
  } catch {
    return false
  }
}

async function resolveWithExistingAncestor(file: string) {
  const parts: string[] = []
  let current = path.resolve(file)
  while (!(await exists(current))) {
    const parent = path.dirname(current)
    if (parent === current) break
    parts.unshift(path.basename(current))
    current = parent
  }
  const base = await realpath(current)
  return path.join(base, ...parts)
}

export async function canonicalRoots(roots: string[]) {
  const seen = new Set<string>()
  const out: string[] = []
  for (const root of roots) {
    const value = await resolveWithExistingAncestor(root)
    if (seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out
}

export function isWithinRoots(file: string, roots: string[]) {
  return roots.some((root) => file === root || file.startsWith(`${root}${path.sep}`))
}

export async function resolveReadPath(file: string, cwd: string, roots: string[]) {
  if (!file) fail("tool.validation_failed", "Missing file path", "tool")
  const target = await realpath(path.resolve(cwd, file))
  if (!isWithinRoots(target, roots)) {
    fail("permission.denied", `Path outside allowedRoots: ${target}`, "permission", false, { path: target })
  }
  return target
}

export async function resolveWritePath(file: string, cwd: string, roots: string[]) {
  if (!file) fail("tool.validation_failed", "Missing file path", "tool")
  const target = await resolveWithExistingAncestor(path.resolve(cwd, file))
  if (!isWithinRoots(target, roots)) {
    fail("permission.denied", `Path outside allowedRoots: ${target}`, "permission", false, { path: target })
  }
  return target
}
