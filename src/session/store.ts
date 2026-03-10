import { mkdir, readdir, readFile, writeFile } from "node:fs/promises"
import path from "node:path"
import { fail } from "../errors.js"
import { SessionPermissionCache } from "../permissions/cache.js"
import { runAgent } from "../gateway/run.js"
import type { PersistedSession, RunHandle, RunOptions, SessionHistoryEntry } from "../types.js"

export async function persistSessionSnapshot(runDir: string, session: PersistedSession) {
  await writeFile(path.join(runDir, "session.json"), JSON.stringify(session, null, 2), "utf8")
}

async function tryFindRunDirectory(tracesRoot: string, runId: string) {
  const root = path.join(tracesRoot, ".runs")
  try {
    const entries = await readdir(root, { withFileTypes: true })
    const match = entries.find((entry) => entry.isDirectory() && entry.name.endsWith(`-${runId}`))
    return match ? path.join(root, match.name) : null
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null
    throw error
  }
}

async function findRunDirectory(tracesRoot: string, runId: string) {
  const directory = await tryFindRunDirectory(tracesRoot, runId)
  if (!directory) {
    fail("config.invalid", `Unknown persisted session: ${runId}`, "config", false, { runId, tracesRoot })
  }
  return directory
}

async function createRunDirectory(tracesRoot: string, runId: string) {
  const dir = path.join(tracesRoot, ".runs", `${new Date().toISOString().replaceAll(":", "-")}-${runId}`)
  await mkdir(dir, { recursive: true })
  return dir
}

export async function loadPersistedSession(tracesRoot: string, runId: string): Promise<PersistedSession> {
  const file = path.join(await findRunDirectory(tracesRoot, runId), "session.json")
  try {
    return JSON.parse(await readFile(file, "utf8")) as PersistedSession
  } catch (error) {
    fail("config.invalid", `Unable to load persisted session for ${runId}`, "config", false, {
      runId,
      file,
      error: error instanceof Error ? error.message : String(error),
    })
  }
}

export async function persistManagedSessionSnapshot(tracesRoot: string, session: PersistedSession) {
  const runDir = (await tryFindRunDirectory(tracesRoot, session.id)) ?? (await createRunDirectory(tracesRoot, session.id))
  await persistSessionSnapshot(runDir, session)
  return runDir
}

export function resumeSession(
  session: PersistedSession,
  input: string,
  options: RunOptions = {},
): RunHandle {
  if (session.kind && session.kind !== "agent") {
    fail("config.invalid", `Unsupported persisted session kind: ${session.kind}`, "config", false, {
      kind: session.kind,
      sessionId: session.id,
    })
  }
  const permissionCache =
    options.permissionCache ??
    (session.permissionCache?.length ? SessionPermissionCache.fromSnapshot(session.permissionCache) : undefined)

  return runAgent(
    {
      source: "manual",
      agent: session.agent,
      input,
      workingDirectory: session.workingDirectory,
      allowedRoots: session.allowedRoots,
      loadWorkspaceInstructions: session.loadWorkspaceInstructions,
      maxInputTokens: session.maxInputTokens,
    },
    {
      ...options,
      permissionCache,
      resumeSession: session,
    },
  )
}

/**
 * Creates a new session forked from `session` that retains only the history
 * entries up to (and including) `afterHistoryIndex`.  The forked session gets a
 * fresh ID so it can be persisted independently.  Passing `afterHistoryIndex`
 * of `-1` creates an empty-history fork.  Useful for replaying a session from
 * a known checkpoint without modifying the original.
 */
export function branchSession(session: PersistedSession, afterHistoryIndex: number): PersistedSession {
  const slicedHistory: SessionHistoryEntry[] = afterHistoryIndex < 0
    ? []
    : session.history.slice(0, afterHistoryIndex + 1)
  const now = new Date().toISOString()
  return {
    ...session,
    id: `run_${crypto.randomUUID()}`,
    createdAt: now,
    updatedAt: now,
    history: slicedHistory,
    messages: [],
  }
}

/**
 * Returns a new session whose entire conversation history has been replaced by
 * a single compacted system-level summary entry.  The summary text is written
 * as an assistant turn so the model understands prior context without receiving
 * every individual tool call/result.  Leaves the original session unchanged.
 */
export function compactSession(session: PersistedSession, summaryText: string): PersistedSession {
  const compactedEntry: SessionHistoryEntry = {
    kind: "assistant",
    content: `[Compacted session summary]\n${summaryText}`,
  }
  const now = new Date().toISOString()
  return {
    ...session,
    updatedAt: now,
    history: [compactedEntry],
    messages: [],
  }
}
