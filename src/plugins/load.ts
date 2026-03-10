import { readdir } from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { fail } from "../errors.js"
import type { Plugin } from "../types.js"
import { BELAY_CORE_VERSION } from "../version.js"

export interface LoadedPlugin {
  name: string
  path: string | null
  plugin: Plugin
}

function parseVersion(value: string) {
  const match = value.trim().match(/^(\d+)\.(\d+)\.(\d+)$/)
  if (!match) return null
  return match.slice(1).map((item) => Number(item))
}

function compareVersions(left: number[], right: number[]) {
  for (let index = 0; index < 3; index += 1) {
    const delta = (left[index] ?? 0) - (right[index] ?? 0)
    if (delta !== 0) return delta
  }
  return 0
}

export function isCoreVersionCompatible(range: string | undefined, version = BELAY_CORE_VERSION) {
  if (!range || range === "*") return true
  const current = parseVersion(version)
  if (!current) return false

  const normalized = range.trim()
  const operator = normalized[0]
  const target = parseVersion(operator === "^" || operator === "~" ? normalized.slice(1) : normalized)
  if (!target) return false

  const comparison = compareVersions(current, target)
  if (operator === "^") return current[0] === target[0] && comparison >= 0
  if (operator === "~") return current[0] === target[0] && current[1] === target[1] && comparison >= 0
  return comparison === 0
}

function isPlugin(value: unknown): value is Plugin {
  return Boolean(value) && typeof value === "object" && typeof (value as Plugin).name === "string"
}

async function listPluginFiles(root: string) {
  try {
    const entries = await readdir(root, { withFileTypes: true })
    return entries
      .filter((entry) => entry.isFile() && [".js", ".mjs", ".cjs", ".ts"].includes(path.extname(entry.name)))
      .map((entry) => path.join(root, entry.name))
      .sort((left, right) => left.localeCompare(right))
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return []
    throw error
  }
}

async function importPlugin(file: string) {
  const module = await import(pathToFileURL(file).href)
  const plugin = module.default ?? module.plugin
  if (!isPlugin(plugin)) {
    fail("config.invalid", `Plugin module ${file} must export a plugin object`, "config", false, { path: file })
  }
  return plugin
}

function assertCompatibility(loaded: LoadedPlugin) {
  const range = loaded.plugin.requires?.core
  if (isCoreVersionCompatible(range)) return
  fail("plugin.incompatible", `Plugin ${loaded.name} requires belay core ${range}`, "config", false, {
    plugin: loaded.name,
    path: loaded.path,
    requiredCore: range,
    currentCore: BELAY_CORE_VERSION,
  })
}

export async function loadPlugins(input: {
  enabled: boolean
  pluginsDir: string
  injected?: Plugin[]
}) {
  if (!input.enabled) return [] as LoadedPlugin[]

  const discovered = await Promise.all(
    (await listPluginFiles(input.pluginsDir)).map(async (file) => ({
      name: path.basename(file),
      path: file,
      plugin: await importPlugin(file),
    })),
  )
  const injected = (input.injected ?? []).map((plugin) => ({ name: plugin.name, path: null, plugin }))
  const loaded = [...discovered, ...injected].map((entry) => ({
    name: entry.plugin.name,
    path: entry.path,
    plugin: entry.plugin,
  }))
  for (const plugin of loaded) assertCompatibility(plugin)
  return loaded
}
