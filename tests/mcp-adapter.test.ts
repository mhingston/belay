/**
 * Deterministic tests for the MCP stdio adapter.
 *
 * A local mock MCP server (tests/fixtures/mock-mcp-server.mjs) is spawned as a
 * real subprocess for every test group so the transport path is exercised end-to-
 * end without any network access.
 *
 * The mock server advertises two tools:
 *   echo – returns its `message` argument unchanged
 *   add  – returns the numeric sum of `a` and `b` as text
 */

import path from "node:path"
import { fileURLToPath } from "node:url"
import { afterEach, describe, expect, it } from "vitest"
import { createMcpPlugin, loadMcpTools } from "../src/mcp/adapter.js"
import type { McpServerConfig } from "../src/mcp/adapter.js"

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const mockServerPath = path.join(__dirname, "fixtures", "mock-mcp-server.mjs")

/** Minimal ToolExecutionContext for unit-level tool.execute calls. */
const mockCtx = {
  runId: "test-run-id",
  workingDirectory: "/tmp",
  allowedRoots: ["/tmp"],
  abortSignal: new AbortController().signal,
}

/** Base config pointing at the mock server. */
const baseConfig: McpServerConfig = {
  name: "mock",
  transport: "stdio",
  // Use the same runtime that launched vitest so .mjs top-level await works.
  command: process.execPath,
  args: [mockServerPath],
}

// Collect disposers so tests clean up even on failure.
const disposers: Array<() => void> = []
afterEach(() => {
  for (const dispose of disposers.splice(0)) {
    try {
      dispose()
    } catch {
      // ignore
    }
  }
})

// ---------------------------------------------------------------------------
// loadMcpTools – tool discovery
// ---------------------------------------------------------------------------

describe("loadMcpTools – tool discovery", () => {
  it("returns all tools advertised by the server", async () => {
    const { tools, dispose } = await loadMcpTools(baseConfig)
    disposers.push(dispose)
    expect(tools).toHaveLength(2)
  })

  it("assigns namespaced names using the server name as prefix (default)", async () => {
    const { tools, dispose } = await loadMcpTools(baseConfig)
    disposers.push(dispose)
    expect(tools.map((t) => t.name)).toEqual(["mock.echo", "mock.add"])
  })

  it("preserves the original description from the server", async () => {
    const { tools, dispose } = await loadMcpTools(baseConfig)
    disposers.push(dispose)
    const echo = tools.find((t) => t.name === "mock.echo")
    expect(echo?.description).toBe("Return the message unchanged")
  })
})

// ---------------------------------------------------------------------------
// loadMcpTools – namespacing
// ---------------------------------------------------------------------------

describe("loadMcpTools – namespace option", () => {
  it("uses raw server-side names when namespace: false", async () => {
    const { tools, dispose } = await loadMcpTools({ ...baseConfig, namespace: false })
    disposers.push(dispose)
    expect(tools.map((t) => t.name)).toEqual(["echo", "add"])
  })

  it("uses the provided string verbatim as the prefix", async () => {
    const { tools, dispose } = await loadMcpTools({ ...baseConfig, namespace: "ext_mock_" })
    disposers.push(dispose)
    expect(tools.map((t) => t.name)).toEqual(["ext_mock_echo", "ext_mock_add"])
  })

  it("namespace: true behaves identically to the default", async () => {
    const [defaultResult, explicitResult] = await Promise.all([
      loadMcpTools(baseConfig),
      loadMcpTools({ ...baseConfig, namespace: true }),
    ])
    disposers.push(defaultResult.dispose, explicitResult.dispose)
    expect(defaultResult.tools.map((t) => t.name)).toEqual(explicitResult.tools.map((t) => t.name))
  })

  it("default namespace does not collide with known built-in tool names", async () => {
    const { tools, dispose } = await loadMcpTools(baseConfig)
    disposers.push(dispose)
    const builtInNames = new Set(["fs.read", "fs.write", "git.status", "git.diff", "git.branch", "git.commit", "call_agent"])
    for (const tool of tools) {
      expect(builtInNames.has(tool.name), `unexpected collision for tool "${tool.name}"`).toBe(false)
    }
  })
})

// ---------------------------------------------------------------------------
// loadMcpTools – allowedTools filtering
// ---------------------------------------------------------------------------

describe("loadMcpTools – allowedTools filtering", () => {
  it("imports only the tools listed in allowedTools", async () => {
    const { tools, dispose } = await loadMcpTools({ ...baseConfig, allowedTools: ["echo"] })
    disposers.push(dispose)
    expect(tools).toHaveLength(1)
    expect(tools[0].name).toBe("mock.echo")
  })

  it("allowedTools uses server-side (pre-namespace) names", async () => {
    // Filtering with a server-side name should work even when a namespace prefix is active.
    const { tools, dispose } = await loadMcpTools({ ...baseConfig, allowedTools: ["add"] })
    disposers.push(dispose)
    expect(tools).toHaveLength(1)
    expect(tools[0].name).toBe("mock.add")
  })

  it("returns an empty list when allowedTools matches no advertised tool", async () => {
    const { tools, dispose } = await loadMcpTools({ ...baseConfig, allowedTools: ["nonexistent"] })
    disposers.push(dispose)
    expect(tools).toHaveLength(0)
  })
})

// ---------------------------------------------------------------------------
// loadMcpTools – tool execution
// ---------------------------------------------------------------------------

describe("loadMcpTools – tool execution", () => {
  it("executes the echo tool and returns the server response", async () => {
    const { tools, dispose } = await loadMcpTools(baseConfig)
    disposers.push(dispose)
    const echo = tools.find((t) => t.name === "mock.echo")!
    const result = await echo.execute({ message: "hello world" }, mockCtx)
    expect(result).toEqual({ content: [{ type: "text", text: "hello world" }] })
  })

  it("executes the add tool and returns the numeric result as text", async () => {
    const { tools, dispose } = await loadMcpTools(baseConfig)
    disposers.push(dispose)
    const add = tools.find((t) => t.name === "mock.add")!
    const result = await add.execute({ a: 17, b: 25 }, mockCtx)
    expect(result).toEqual({ content: [{ type: "text", text: "42" }] })
  })

  it("executes tools using the server-side name even when namespaced", async () => {
    // The tool's belay name is "mock.echo" but the RPC call uses "echo".
    const { tools, dispose } = await loadMcpTools(baseConfig)
    disposers.push(dispose)
    const echo = tools.find((t) => t.name === "mock.echo")!
    // If the wrong name were sent to the server it would return an error;
    // a successful result confirms the original name is used on the wire.
    const result = await echo.execute({ message: "wire-name-check" }, mockCtx)
    expect((result as { content: Array<{ text: string }> }).content[0].text).toBe("wire-name-check")
  })
})

// ---------------------------------------------------------------------------
// loadMcpTools – permission request shape
// ---------------------------------------------------------------------------

describe("loadMcpTools – toPermissionRequest", () => {
  it("produces a permission request referencing the namespaced belay tool name", async () => {
    const { tools, dispose } = await loadMcpTools(baseConfig)
    disposers.push(dispose)
    const echo = tools.find((t) => t.name === "mock.echo")!
    const req = await echo.toPermissionRequest!({ message: "hi" }, mockCtx)
    expect(req.kind).toBe("custom-tool")
    expect(req.tool).toBe("mock.echo")
    expect(req.sessionId).toBe("test-run-id")
  })

  it("permission request reason names both the server and the original tool", async () => {
    const { tools, dispose } = await loadMcpTools(baseConfig)
    disposers.push(dispose)
    const echo = tools.find((t) => t.name === "mock.echo")!
    const req = await echo.toPermissionRequest!({}, mockCtx)
    expect(req.reason).toContain("mock")   // server name
    expect(req.reason).toContain("echo")   // original tool name
  })
})

// ---------------------------------------------------------------------------
// loadMcpTools – dispose
// ---------------------------------------------------------------------------

describe("loadMcpTools – dispose", () => {
  it("dispose() can be called multiple times without throwing", async () => {
    const { dispose } = await loadMcpTools(baseConfig)
    expect(() => dispose()).not.toThrow()
    expect(() => dispose()).not.toThrow()
  })
})

// ---------------------------------------------------------------------------
// createMcpPlugin
// ---------------------------------------------------------------------------

describe("createMcpPlugin", () => {
  it("returns a Plugin whose name is mcp.{serverName}", async () => {
    const { plugin, dispose } = await createMcpPlugin(baseConfig)
    disposers.push(dispose)
    expect(plugin.name).toBe("mcp.mock")
  })

  it("plugin.tools contains all tools from the server", async () => {
    const { plugin, dispose } = await createMcpPlugin(baseConfig)
    disposers.push(dispose)
    expect(plugin.tools).toHaveLength(2)
  })

  it("plugin tools have the same namespaced names as loadMcpTools", async () => {
    const { plugin, dispose } = await createMcpPlugin(baseConfig)
    disposers.push(dispose)
    const names = plugin.tools!.map((t) => t.name)
    expect(names).toContain("mock.echo")
    expect(names).toContain("mock.add")
  })

  it("plugin tools are executable", async () => {
    const { plugin, dispose } = await createMcpPlugin(baseConfig)
    disposers.push(dispose)
    const add = plugin.tools!.find((t) => t.name === "mock.add")!
    const result = await add.execute({ a: 10, b: 32 }, mockCtx)
    expect(result).toEqual({ content: [{ type: "text", text: "42" }] })
  })

  it("respects allowedTools when passed through createMcpPlugin", async () => {
    const { plugin, dispose } = await createMcpPlugin({ ...baseConfig, allowedTools: ["echo"] })
    disposers.push(dispose)
    expect(plugin.tools).toHaveLength(1)
    expect(plugin.tools![0].name).toBe("mock.echo")
  })
})
