import { execFile } from "node:child_process"
import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

function exec(command: string, args: string[], cwd: string) {
  return new Promise<{ stdout: string; stderr: string }>((resolve, reject) => {
    execFile(command, args, { cwd }, (error, stdout, stderr) => {
      if (error) {
        reject(Object.assign(error, { stdout, stderr }))
        return
      }
      resolve({ stdout, stderr })
    })
  })
}

describe("CLI run E2E", () => {
  it("runs a scripted agent through the CLI entrypoint end-to-end", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-cli-e2e-"))
    const agentsDir = path.join(workspace, "agents")
    const scriptFile = path.join(workspace, "script.json")
    await mkdir(agentsDir, { recursive: true })
    await writeFile(path.join(workspace, "note.txt"), "hello", "utf8")
    await writeFile(
      path.join(agentsDir, "coding.md"),
      `---
model: scripted.local
tools:
  - fs.read
skills: []
---

Read the requested note.
`,
      "utf8",
    )
    await writeFile(
      scriptFile,
      JSON.stringify([
        { toolCalls: [{ name: "fs.read", args: { path: "note.txt" } }] },
        { outputText: "done" },
      ]),
      "utf8",
    )

    const { stdout, stderr } = await exec(
      "node",
      ["--import", "tsx", "./src/cli.ts", "run", "coding", "read note", "--cwd", workspace, "--script", scriptFile, "--allow-read"],
      root,
    )

    expect(stderr).toBe("")
    expect(stdout.trim()).toBe("done")
  })

  it("preserves a flag-like run prompt instead of consuming it as CLI help", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-cli-e2e-flag-prompt-"))
    const agentsDir = path.join(workspace, "agents")
    const scriptFile = path.join(workspace, "script.json")
    await mkdir(agentsDir, { recursive: true })
    await writeFile(
      path.join(agentsDir, "coding.md"),
      `---
model: scripted.local
tools: []
skills: []
---

Echo the prompt.
`,
      "utf8",
    )
    await writeFile(scriptFile, JSON.stringify([{ outputText: "done" }]), "utf8")

    const { stdout, stderr } = await exec(
      "node",
      ["--import", "tsx", "./src/cli.ts", "run", "coding", "--help", "--cwd", workspace, "--script", scriptFile],
      root,
    )

    expect(stderr).toBe("")
    expect(stdout.trim()).toBe("done")
  })

  it("supports flag-like workflow prompts when separated with --", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-cli-e2e-workflow-flag-prompt-"))
    const agentsDir = path.join(workspace, "agents")
    const workflowsDir = path.join(workspace, "workflows")
    await mkdir(agentsDir, { recursive: true })
    await mkdir(workflowsDir, { recursive: true })
    await writeFile(
      path.join(agentsDir, "coding.md"),
      `---
model: scripted.local
tools: []
skills: []
---

Echo the prompt.
`,
      "utf8",
    )
    await writeFile(
      path.join(workflowsDir, "triage.json"),
      JSON.stringify({ steps: [{ id: "inspect", agent: "coding" }] }),
      "utf8",
    )

    const { stdout, stderr } = await exec(
      "node",
      ["--import", "tsx", "./src/cli.ts", "workflow", "triage", "--cwd", workspace, "--", "--help"],
      root,
    )

    expect(stderr).toBe("")
    expect(stdout.trim()).toBe("Echo: --help")
  })
})
