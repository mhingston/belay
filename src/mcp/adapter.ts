/**
 * MCP (Model Context Protocol) stdio adapter.
 *
 * Connects to an external tool server using a JSON-RPC 2.0 over stdio transport,
 * performs the MCP initialization handshake, and returns Belay `Tool` wrappers
 * for every tool the server advertises.
 *
 * Opt-in and fully explicit — no auto-discovery.  Configure servers in
 * `belay.config.json` under `mcpServers`, or pass them directly to
 * `loadMcpTools()` / `createMcpPlugin()`.
 *
 * Only the `stdio` transport is supported.  SSE/HTTP transport can be added
 * as a follow-up without changing the adapter interface.
 *
 * ## Tool namespacing
 *
 * By default every tool imported from an MCP server is registered under a
 * namespaced name: `{serverName}.{toolName}` (e.g. `my-server.list_files`).
 * This mirrors the existing built-in naming convention (`fs.read`, `git.status`)
 * and prevents silent collisions with built-in or plugin-defined tools.
 *
 * The `namespace` option in `McpServerConfig` lets callers customise or
 * disable this behaviour.  `allowedTools` filtering always uses the original
 * server-side tool names regardless of the namespace setting.
 */

import { spawn } from "node:child_process"
import { createInterface } from "node:readline"
import { z } from "zod"
import type { Plugin, Tool, ToolExecutionContext } from "../types.js"

// ---------------------------------------------------------------------------
// Public configuration types
// ---------------------------------------------------------------------------

export interface McpServerConfig {
  /** Human-readable label used in tool names and error messages. */
  name: string
  transport: "stdio"
  /** Executable to spawn (e.g. "npx", "python", "/usr/local/bin/my-mcp"). */
  command: string
  /** Arguments passed to the subprocess. */
  args?: string[]
  /** Extra environment variables merged into the subprocess environment. */
  env?: Record<string, string>
  /**
   * Optional allow-list of tool names to import from this server.
   * Names are matched against the original server-side tool names *before*
   * any namespace prefix is applied.  When omitted all advertised tools are
   * imported.
   */
  allowedTools?: string[]
  /**
   * Controls how imported tool names are prefixed to avoid collisions with
   * built-in and plugin-defined tools.
   *
   * - `true` (default) — prefix as `{name}.{toolName}`, consistent with the
   *   built-in `fs.read` / `git.status` naming convention.
   * - `false` — use raw server-side names.  The caller accepts responsibility
   *   for ensuring those names do not collide with registered tools.
   * - `string` — use the given string verbatim as the prefix, e.g. `"mcp_"`.
   */
  namespace?: boolean | string
  /**
   * Milliseconds to wait for a single JSON-RPC response before rejecting.
   * Defaults to 30 000 ms.
   */
  requestTimeoutMs?: number
}

/** Return type of {@link loadMcpTools}. */
export interface McpToolsResult {
  /** Belay Tool wrappers ready to pass to a plugin or RunOptions. */
  tools: Tool[]
  /** Kills the MCP subprocess.  Call when the tools are no longer needed. */
  dispose: () => void
}

/** Return type of {@link createMcpPlugin}. */
export interface McpPluginResult {
  /** A fully-formed Belay Plugin that can be passed directly in `RunOptions.plugins`. */
  plugin: Plugin
  /** Kills the MCP subprocess.  Call when the plugin is no longer needed. */
  dispose: () => void
}

// ---------------------------------------------------------------------------
// JSON-RPC helpers (internal)
// ---------------------------------------------------------------------------

interface JsonRpcRequest {
  jsonrpc: "2.0"
  id: number
  method: string
  params?: unknown
}

interface JsonRpcNotification {
  jsonrpc: "2.0"
  method: string
  params?: unknown
}

interface JsonRpcResponse {
  jsonrpc: "2.0"
  id: number
  result?: unknown
  error?: { code: number; message: string; data?: unknown }
}

// ---------------------------------------------------------------------------
// MCP protocol shapes
// ---------------------------------------------------------------------------

const mcpToolSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  inputSchema: z
    .object({
      type: z.literal("object"),
      properties: z.record(z.string(), z.unknown()).optional(),
      required: z.array(z.string()).optional(),
    })
    .passthrough()
    .optional(),
})

const mcpListToolsResult = z.object({
  tools: z.array(mcpToolSchema),
})

type McpTool = z.infer<typeof mcpToolSchema>

// ---------------------------------------------------------------------------
// Stdio MCP client
// ---------------------------------------------------------------------------

class McpStdioClient {
  private readonly proc: ReturnType<typeof spawn>
  private readonly lines: AsyncIterable<string>
  private nextId = 1
  private readonly pending = new Map<number, { resolve: (r: JsonRpcResponse) => void; reject: (e: Error) => void }>()
  private closed = false
  private readonly timeoutMs: number

  constructor(config: McpServerConfig) {
    this.timeoutMs = config.requestTimeoutMs ?? 30_000
    this.proc = spawn(config.command, config.args ?? [], {
      env: { ...process.env, ...(config.env ?? {}) },
      stdio: ["pipe", "pipe", "pipe"],
    })

    const rl = createInterface({ input: this.proc.stdout! })
    this.lines = rl as unknown as AsyncIterable<string>

    // Route incoming responses to pending requests
    void this.readLoop()

    this.proc.on("close", () => {
      this.closed = true
      for (const { reject } of this.pending.values()) {
        reject(new Error(`MCP server process closed unexpectedly`))
      }
      this.pending.clear()
    })
  }

  private async readLoop() {
    for await (const line of this.lines) {
      const trimmed = line.trim()
      if (!trimmed) continue
      let msg: JsonRpcResponse
      try {
        msg = JSON.parse(trimmed) as JsonRpcResponse
      } catch {
        continue
      }
      if (typeof msg.id === "number") {
        const handler = this.pending.get(msg.id)
        if (handler) {
          this.pending.delete(msg.id)
          if (msg.error) {
            handler.reject(new Error(`MCP error ${msg.error.code}: ${msg.error.message}`))
          } else {
            handler.resolve(msg)
          }
        }
      }
    }
  }

  private send(msg: JsonRpcRequest | JsonRpcNotification) {
    if (this.closed) throw new Error("MCP client is closed")
    this.proc.stdin!.write(JSON.stringify(msg) + "\n")
  }

  private request(method: string, params?: unknown): Promise<unknown> {
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(new Error("MCP client is closed"))
        return
      }
      const id = this.nextId++
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new Error(`MCP request "${method}" timed out after ${this.timeoutMs}ms`))
      }, this.timeoutMs)
      this.pending.set(id, {
        resolve: (r) => {
          clearTimeout(timer)
          resolve(r.result)
        },
        reject: (e) => {
          clearTimeout(timer)
          reject(e)
        },
      })
      this.send({ jsonrpc: "2.0", id, method, params })
    })
  }

  async initialize(): Promise<void> {
    await this.request("initialize", {
      protocolVersion: "2024-11-05",
      capabilities: {},
      clientInfo: { name: "belay", version: "1.0.0" },
    })
    this.send({ jsonrpc: "2.0", method: "notifications/initialized" })
  }

  async listTools(): Promise<McpTool[]> {
    const result = await this.request("tools/list")
    const parsed = mcpListToolsResult.safeParse(result)
    if (!parsed.success) {
      throw new Error(`Unexpected tools/list response from MCP server`)
    }
    return parsed.data.tools
  }

  async callTool(name: string, inputArgs: unknown): Promise<unknown> {
    return this.request("tools/call", { name, arguments: inputArgs })
  }

  close() {
    this.closed = true
    try {
      this.proc.stdin!.end()
    } catch {
      // ignore
    }
    this.proc.kill()
  }
}

// ---------------------------------------------------------------------------
// Internal helpers
// ---------------------------------------------------------------------------

/**
 * Resolve the belay-side tool name from a server-side name by applying the
 * caller's `namespace` preference.
 */
function resolveToolName(config: McpServerConfig, serverSideName: string): string {
  const { namespace, name } = config
  if (namespace === false) return serverSideName
  if (typeof namespace === "string") return `${namespace}${serverSideName}`
  // Default (undefined or true): `{serverName}.{toolName}`
  return `${name}.${serverSideName}`
}

// ---------------------------------------------------------------------------
// Belay Tool wrapper
// ---------------------------------------------------------------------------

function mcpToolToBelay(mcpTool: McpTool, client: McpStdioClient, config: McpServerConfig): Tool {
  const belayName = resolveToolName(config, mcpTool.name)
  const parameters = buildZodSchema(mcpTool.inputSchema)

  return {
    name: belayName,
    description: mcpTool.description ?? mcpTool.name,
    parameters,
    idempotent: false,
    async execute(args: unknown, _ctx: ToolExecutionContext) {
      // Always call the server using the original (server-side) tool name.
      return client.callTool(mcpTool.name, args)
    },
    toPermissionRequest: async (args: unknown, ctx: ToolExecutionContext) => ({
      kind: "custom-tool" as const,
      tool: belayName,
      args,
      sessionId: ctx.runId,
      reason: `MCP tool "${mcpTool.name}" from server "${config.name}"`,
    }),
  }
}

function buildZodSchema(inputSchema: McpTool["inputSchema"]): z.ZodType {
  if (!inputSchema?.properties) return z.object({}).passthrough()
  const required = new Set(inputSchema.required ?? [])
  const shape: Record<string, z.ZodType> = {}
  for (const [key, def] of Object.entries(inputSchema.properties ?? {})) {
    const prop = def as Record<string, unknown>
    let field: z.ZodType
    if (prop.type === "string") {
      field = z.string()
    } else if (prop.type === "number" || prop.type === "integer") {
      field = z.number()
    } else if (prop.type === "boolean") {
      field = z.boolean()
    } else {
      field = z.unknown()
    }
    shape[key] = required.has(key) ? field : field.optional()
  }
  return z.object(shape).passthrough()
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Connects to the MCP server described by `config`, performs the handshake,
 * and returns Belay `Tool` wrappers for all (or filtered) tools the server
 * exposes.  Tool names are namespaced by default — see `McpServerConfig.namespace`.
 *
 * `allowedTools` filtering uses the original server-side tool names, regardless
 * of the namespace setting.
 *
 * The returned `dispose` function kills the subprocess when the caller is done.
 *
 * @example
 * ```ts
 * const { tools, dispose } = await loadMcpTools({
 *   name: "my-server",
 *   transport: "stdio",
 *   command: "npx",
 *   args: ["-y", "my-mcp-server"],
 * })
 * // Tools are registered as "my-server.tool_name" by default.
 * const handle = runAgent(invocation, { plugins: [{ name: "mcp.my-server", tools }] })
 * await handle.result
 * dispose()
 * ```
 */
export async function loadMcpTools(config: McpServerConfig): Promise<McpToolsResult> {
  const client = new McpStdioClient(config)
  try {
    await client.initialize()
    const mcpTools = await client.listTools()
    const allowed = config.allowedTools ? new Set(config.allowedTools) : null
    // Filter by server-side name before applying namespace prefix.
    const filtered = allowed ? mcpTools.filter((t) => allowed.has(t.name)) : mcpTools
    const tools = filtered.map((t) => mcpToolToBelay(t, client, config))
    return { tools, dispose: () => client.close() }
  } catch (error) {
    client.close()
    throw error
  }
}

/**
 * Convenience factory that wraps {@link loadMcpTools} and returns a fully-formed
 * Belay `Plugin` ready to be passed in `RunOptions.plugins`.
 *
 * The plugin name is `"mcp.{config.name}"`.  Tool names follow the same
 * namespacing rules as `loadMcpTools`.
 *
 * @example
 * ```ts
 * const { plugin, dispose } = await createMcpPlugin({
 *   name: "my-server",
 *   transport: "stdio",
 *   command: "npx",
 *   args: ["-y", "my-mcp-server"],
 * })
 * const handle = runAgent(invocation, { plugins: [plugin] })
 * await handle.result
 * dispose()
 * ```
 */
export async function createMcpPlugin(config: McpServerConfig): Promise<McpPluginResult> {
  const { tools, dispose } = await loadMcpTools(config)
  const plugin: Plugin = {
    name: `mcp.${config.name}`,
    tools,
  }
  return { plugin, dispose }
}
