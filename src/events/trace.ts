import { mkdir, appendFile } from "node:fs/promises"
import path from "node:path"
import type { RunEvent } from "../types.js"

export async function createTraceWriter(root: string, runId: string) {
  const dir = path.join(root, ".runs", `${new Date().toISOString().replaceAll(":", "-")}-${runId}`)
  const file = path.join(dir, "run.jsonl")
  await mkdir(dir, { recursive: true })
  let chain = Promise.resolve()

  return {
    dir,
    file,
    write(event: RunEvent) {
      if (event.ephemeral) return
      chain = chain.then(() => appendFile(file, `${JSON.stringify(event)}\n`, "utf8"))
    },
    async close() {
      await chain
    },
  }
}
