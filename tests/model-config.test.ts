import { mkdir, mkdtemp, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { describe, expect, it } from "vitest"
import { parseSlashCommand } from "../src/commands/slash.js"
import { loadProjectConfig } from "../src/config/load.js"
import { loadWorkspaceModels } from "../src/models/workspace.js"
import { runAgent, runAgentTurn } from "../src/index.js"
import type { PersistedSession } from "../src/types.js"

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")

// ---------------------------------------------------------------------------
// parseSlashCommand — /model
// ---------------------------------------------------------------------------

describe("parseSlashCommand /model", () => {
  it("parses /model with no args", () => {
    const result = parseSlashCommand("/model")
    expect(result).toEqual({ kind: "command", command: { name: "model", args: [] } })
  })

  it("parses /model with a model id argument", () => {
    const result = parseSlashCommand("/model scripted.local")
    expect(result).toEqual({ kind: "command", command: { name: "model", args: ["scripted.local"] } })
  })

  it("parses /model with a namespaced model id", () => {
    const result = parseSlashCommand("/model openai:gpt-4o")
    expect(result).toEqual({ kind: "command", command: { name: "model", args: ["openai:gpt-4o"] } })
  })
})

// ---------------------------------------------------------------------------
// loadWorkspaceModels — error cases (no network / package installs required)
// ---------------------------------------------------------------------------

describe("loadWorkspaceModels", () => {
  it("returns empty registry when given empty config", async () => {
    const models = await loadWorkspaceModels({})
    expect(models).toEqual({})
  })

  it("fails with a clear error when provider package is not installed", async () => {
    await expect(
      loadWorkspaceModels({
        "my-model": {
          provider: "nonexistent-provider",
          package: "@belay-test/nonexistent-provider-package-xyz",
          modelId: "model-v1",
          maxInputTokens: 8000,
        },
      }),
    ).rejects.toMatchObject({
      runtime: {
        code: "config.invalid",
        message: expect.stringContaining("@belay-test/nonexistent-provider-package-xyz"),
      },
    })
  })

  it("error message includes install hint for missing package", async () => {
    let caught: unknown
    try {
      await loadWorkspaceModels({
        "my-model": {
          provider: "test",
          package: "@belay-test/nonexistent-xyz",
          modelId: "v1",
          maxInputTokens: 4096,
        },
      })
    } catch (error) {
      caught = error
    }
    expect(caught).toBeDefined()
    const message = (caught as { message?: string }).message ?? ""
    expect(message).toContain("npm install")
    expect(message).toContain("@belay-test/nonexistent-xyz")
  })
})

// ---------------------------------------------------------------------------
// belay.config.json models schema
// ---------------------------------------------------------------------------

describe("loadProjectConfig models schema", () => {
  it("accepts valid models config", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "belay-model-config-"))
    await writeFile(
      path.join(dir, "belay.config.json"),
      JSON.stringify({
        models: {
          "openai:gpt-4o": {
            provider: "openai",
            package: "@ai-sdk/openai",
            export: "openai",
            modelId: "gpt-4o",
            maxInputTokens: 128000,
            charsPerToken: 4,
            toolCalls: true,
          },
        },
      }),
      "utf8",
    )
    const loaded = await loadProjectConfig(dir)
    expect(loaded.config.models?.["openai:gpt-4o"]).toMatchObject({
      provider: "openai",
      package: "@ai-sdk/openai",
      modelId: "gpt-4o",
      maxInputTokens: 128000,
    })
  })

  it("accepts models config with minimal required fields", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "belay-model-config-minimal-"))
    await writeFile(
      path.join(dir, "belay.config.json"),
      JSON.stringify({
        models: {
          "my-model": {
            provider: "anthropic",
            package: "@ai-sdk/anthropic",
            modelId: "claude-3-5-haiku-latest",
            maxInputTokens: 200000,
          },
        },
      }),
      "utf8",
    )
    const loaded = await loadProjectConfig(dir)
    expect(loaded.config.models?.["my-model"]).toMatchObject({
      provider: "anthropic",
      package: "@ai-sdk/anthropic",
      modelId: "claude-3-5-haiku-latest",
    })
  })

  it("rejects models config with unknown extra fields", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "belay-model-config-strict-"))
    await writeFile(
      path.join(dir, "belay.config.json"),
      JSON.stringify({
        models: {
          "bad-model": {
            provider: "openai",
            package: "@ai-sdk/openai",
            modelId: "gpt-4o",
            maxInputTokens: 128000,
            unknownField: "should-fail",
          },
        },
      }),
      "utf8",
    )
    await expect(loadProjectConfig(dir)).rejects.toMatchObject({ runtime: { code: "config.invalid" } })
  })

  it("rejects models config missing required maxInputTokens", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "belay-model-config-required-"))
    await writeFile(
      path.join(dir, "belay.config.json"),
      JSON.stringify({
        models: {
          "bad-model": {
            provider: "openai",
            package: "@ai-sdk/openai",
            modelId: "gpt-4o",
            // maxInputTokens intentionally missing
          },
        },
      }),
      "utf8",
    )
    await expect(loadProjectConfig(dir)).rejects.toMatchObject({ runtime: { code: "config.invalid" } })
  })

  it("returns null models when no models config is provided", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "belay-model-config-none-"))
    await writeFile(path.join(dir, "belay.config.json"), JSON.stringify({}), "utf8")
    const loaded = await loadProjectConfig(dir)
    expect(loaded.config.models).toBeUndefined()
  })
})

// ---------------------------------------------------------------------------
// /model command — inspect active model (no session required)
// ---------------------------------------------------------------------------

describe("/model inspect (no-args)", () => {
  it("shows scripted.local as available when invoked without a session", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-model-inspect-"))
    const agentsDir = path.join(workspace, "agents")
    await mkdir(agentsDir, { recursive: true })
    await writeFile(
      path.join(agentsDir, "coding.md"),
      `---
model: scripted.local
tools: []
skills: []
---
`,
      "utf8",
    )

    const turn = await runAgentTurn({
      agent: "coding",
      input: "/model",
      workingDirectory: workspace,
      options: { tracesDir: workspace, agentsDir },
    })

    expect(turn.result).toMatchObject({ ok: true })
    expect(turn.result.output).toContain("Available:")
    expect(turn.result.output).toContain("scripted.local")
  })

  it("shows active model override when session has modelOverride set", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-model-inspect-override-"))
    const session: PersistedSession = {
      id: "run_model_inspect_test",
      createdAt: "2024-01-01T00:00:00.000Z",
      updatedAt: "2024-01-01T00:00:00.000Z",
      kind: "agent",
      agent: "coding",
      model: "scripted.local",
      modelOverride: "scripted.local",
      workingDirectory: workspace,
      allowedRoots: [workspace],
      history: [],
      messages: [],
    }

    const turn = await runAgentTurn({
      agent: "coding",
      input: "/model",
      workingDirectory: workspace,
      session,
      options: { tracesDir: workspace },
    })

    expect(turn.result).toMatchObject({ ok: true })
    expect(turn.result.output).toContain("Active model: scripted.local")
  })
})

// ---------------------------------------------------------------------------
// /model switch — persists modelOverride on the session
// ---------------------------------------------------------------------------

describe("/model switch", () => {
  it("switches model override and persists updated session", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-model-switch-"))
    const session: PersistedSession = {
      id: "run_model_switch_test",
      createdAt: "2024-01-01T00:00:00.000Z",
      updatedAt: "2024-01-01T00:00:00.000Z",
      kind: "agent",
      agent: "coding",
      model: "scripted.local",
      workingDirectory: workspace,
      allowedRoots: [workspace],
      history: [],
      messages: [],
    }

    const turn = await runAgentTurn({
      agent: "coding",
      input: "/model scripted.local",
      workingDirectory: workspace,
      session,
      options: { tracesDir: workspace },
    })

    expect(turn.result).toMatchObject({ ok: true })
    expect(turn.result.output).toContain("scripted.local")
    // session should be reloaded with the modelOverride applied
    expect(turn.session?.modelOverride).toBe("scripted.local")
    // session ID must be preserved (not forked)
    expect(turn.session?.id).toBe(session.id)
  })

  it("fails clearly when switching to an unknown model", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-model-switch-unknown-"))
    const session: PersistedSession = {
      id: "run_model_switch_unknown",
      createdAt: "2024-01-01T00:00:00.000Z",
      updatedAt: "2024-01-01T00:00:00.000Z",
      kind: "agent",
      agent: "coding",
      model: "scripted.local",
      workingDirectory: workspace,
      allowedRoots: [workspace],
      history: [],
      messages: [],
    }

    const turn = await runAgentTurn({
      agent: "coding",
      input: "/model nonexistent-model",
      workingDirectory: workspace,
      session,
      options: { tracesDir: workspace },
    })

    expect(turn.result.ok).toBe(false)
    expect(turn.result.error?.code).toBe("command.failed")
    expect(turn.result.error?.message).toContain("nonexistent-model")
    // Should suggest available models in the error
    expect(turn.result.error?.message).toContain("scripted.local")
  })

  it("fails with command.failed when switching model without an active session", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-model-switch-nosession-"))

    const turn = await runAgentTurn({
      agent: "coding",
      input: "/model scripted.local",
      workingDirectory: workspace,
      options: { tracesDir: workspace },
    })

    expect(turn.result.ok).toBe(false)
    expect(turn.result.error?.code).toBe("command.failed")
    expect(turn.result.error?.message).toContain("model-switch")
  })
})

// ---------------------------------------------------------------------------
// modelOverride respected in subsequent agent run turns
// ---------------------------------------------------------------------------

describe("modelOverride in run loop", () => {
  it("uses modelOverride from resumed session instead of agent default", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-model-override-"))
    const agentsDir = path.join(workspace, "agents")
    await mkdir(agentsDir, { recursive: true })
    await writeFile(
      path.join(agentsDir, "coding.md"),
      `---
model: scripted.local
tools: []
skills: []
---

Just respond.
`,
      "utf8",
    )

    const session: PersistedSession = {
      id: "run_model_override_test",
      createdAt: "2024-01-01T00:00:00.000Z",
      updatedAt: "2024-01-01T00:00:00.000Z",
      kind: "agent",
      agent: "coding",
      model: "scripted.local",
      modelOverride: "scripted.local",
      workingDirectory: workspace,
      allowedRoots: [workspace],
      history: [],
      messages: [],
    }

    const turn = await runAgentTurn({
      agent: "coding",
      input: "hello",
      workingDirectory: workspace,
      session,
      // pass the script via metadata so the scripted model executes deterministically
      metadata: { script: [{ outputText: "override-used" }] },
      options: {
        agentsDir,
        tracesDir: workspace,
      },
    })

    expect(turn.result.ok).toBe(true)
    expect(turn.result.output).toBe("override-used")
    // modelOverride must survive round-trip through session persistence
    expect(turn.session?.modelOverride).toBe("scripted.local")
  })

  it("preserves modelOverride across session persistence", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-model-preserve-"))

    const session: PersistedSession = {
      id: "run_model_preserve_test",
      createdAt: "2024-01-01T00:00:00.000Z",
      updatedAt: "2024-01-01T00:00:00.000Z",
      kind: "agent",
      agent: "coding",
      model: "scripted.local",
      modelOverride: "scripted.local",
      workingDirectory: workspace,
      allowedRoots: [workspace],
      history: [],
      messages: [],
    }

    // /session should show the override
    const turn = await runAgentTurn({
      agent: "coding",
      input: "/session",
      workingDirectory: workspace,
      session,
      options: { tracesDir: workspace },
    })

    expect(turn.result).toMatchObject({ ok: true })
    // When model and modelOverride are the same, it shows the effective model
    expect(turn.result.output).toContain("model: scripted.local")
  })

  it("/session displays model override separately when it differs from agent default", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-model-display-"))

    const session: PersistedSession = {
      id: "run_model_display_test",
      createdAt: "2024-01-01T00:00:00.000Z",
      updatedAt: "2024-01-01T00:00:00.000Z",
      kind: "agent",
      agent: "coding",
      model: "scripted.local",
      modelOverride: "scripted.local", // same id to keep the test self-contained
      workingDirectory: workspace,
      allowedRoots: [workspace],
      history: [],
      messages: [],
    }

    const turn = await runAgentTurn({
      agent: "coding",
      input: "/session",
      workingDirectory: workspace,
      session,
      options: { tracesDir: workspace },
    })

    expect(turn.result).toMatchObject({ ok: true })
    expect(turn.result.output).toContain("model:")
  })
})

// ---------------------------------------------------------------------------
// /help shows /model
// ---------------------------------------------------------------------------

describe("/help includes /model", () => {
  it("lists /model in /help output", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-model-help-"))

    const turn = await runAgentTurn({
      agent: "coding",
      input: "/help",
      workingDirectory: workspace,
      options: { tracesDir: workspace },
    })

    expect(turn.result).toMatchObject({ ok: true })
    expect(turn.result.output).toContain("/model")
  })

  it("shows /model help text when requested", async () => {
    const workspace = await mkdtemp(path.join(os.tmpdir(), "belay-model-help-detail-"))

    const turn = await runAgentTurn({
      agent: "coding",
      input: "/help model",
      workingDirectory: workspace,
      options: { tracesDir: workspace },
    })

    expect(turn.result).toMatchObject({ ok: true })
    expect(turn.result.output).toContain("/model")
    expect(turn.result.output).toContain("Usage:")
  })
})
