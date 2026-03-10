import { mkdtemp, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { describe, expect, it } from "vitest"
import { createCopilot, readCliToken } from "ai-sdk-provider-github"
import { createVercelModelAdapter, runAgent } from "../src/index.js"

const EXPECTED = "BELAY_GITHUB_PROVIDER_OK"
const liveEnabled = process.env.BELAY_LIVE_GITHUB_E2E === "1"
const authPresent = Boolean(readCliToken())

function countTokens(messages: Array<{ content: string; toolCalls?: unknown; toolResult?: unknown }>) {
  return messages.reduce((sum, message) => {
    const weight = `${message.content}${message.toolCalls ? JSON.stringify(message.toolCalls) : ""}${message.toolResult ? JSON.stringify(message.toolResult) : ""}`
    return sum + Math.max(1, Math.ceil(weight.length / 4))
  }, 0)
}

async function collect(handle: ReturnType<typeof runAgent>) {
  const events: string[] = []
  for await (const event of handle.events) events.push(event.type)
  const result = await handle.result
  return { events, result }
}

describe("ai-sdk-provider-github E2E", () => {
  it.skipIf(!(liveEnabled && authPresent))(
    "runs belay end-to-end with a live GitHub Copilot model",
    async () => {
      const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-github-e2e-"))
      const agentsDir = await mkdtemp(path.join(os.tmpdir(), "belay-github-agents-"))

      await writeFile(
        path.join(agentsDir, "github-e2e.md"),
        `---
model: github.gpt-4o
tools: []
skills: []
---

Reply exactly as instructed by the user.
`,
        "utf8",
      )

      const copilot = createCopilot()
      const handle = runAgent(
        {
          source: "manual",
          agent: "github-e2e",
          input: `Return only the exact string ${EXPECTED} with no punctuation, code fences, or extra words.`,
          workingDirectory: workspace,
          allowedRoots: [workspace],
        },
        {
          agentsDir,
          models: {
            "github.gpt-4o": createVercelModelAdapter({
              id: "github.gpt-4o",
              provider: "github-copilot",
              sdkModel: copilot("gpt-4o"),
              maxInputTokens: 8192,
              countTokens,
            }),
          },
        },
      )

      const { events, result } = await collect(handle)
      expect(result.ok).toBe(true)
      expect(result.output?.trim()).toBe(EXPECTED)
      expect(events).toContain("llm.called")
      expect(events).toContain("llm.response")
      expect(events).toContain("run.finished")
    },
    60_000,
  )
})
