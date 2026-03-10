#!/usr/bin/env node
/**
 * Minimal deterministic stdio MCP server used exclusively by the belay test suite.
 *
 * Advertises two tools:
 *   echo  – returns its `message` argument unchanged
 *   add   – returns the numeric sum of `a` and `b`
 *
 * Implements the JSON-RPC 2.0 over stdio transport used by the MCP protocol.
 */

import { createInterface } from "node:readline"

const TOOLS = [
  {
    name: "echo",
    description: "Return the message unchanged",
    inputSchema: {
      type: "object",
      properties: { message: { type: "string" } },
      required: ["message"],
    },
  },
  {
    name: "add",
    description: "Add two numbers and return the sum as text",
    inputSchema: {
      type: "object",
      properties: {
        a: { type: "number" },
        b: { type: "number" },
      },
      required: ["a", "b"],
    },
  },
]

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n")
}

const rl = createInterface({ input: process.stdin, terminal: false })

for await (const line of rl) {
  const trimmed = line.trim()
  if (!trimmed) continue

  let msg
  try {
    msg = JSON.parse(trimmed)
  } catch {
    continue
  }

  const { id, method, params } = msg

  switch (method) {
    case "initialize":
      send({
        jsonrpc: "2.0",
        id,
        result: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          serverInfo: { name: "mock", version: "0.1.0" },
        },
      })
      break

    case "notifications/initialized":
      // Notification — no response expected.
      break

    case "tools/list":
      send({ jsonrpc: "2.0", id, result: { tools: TOOLS } })
      break

    case "tools/call": {
      const { name, arguments: args } = params ?? {}
      if (name === "echo") {
        send({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: String(args?.message ?? "") }] },
        })
      } else if (name === "add") {
        send({
          jsonrpc: "2.0",
          id,
          result: { content: [{ type: "text", text: String((args?.a ?? 0) + (args?.b ?? 0)) }] },
        })
      } else {
        send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Tool not found: ${name}` } })
      }
      break
    }

    default:
      if (id !== undefined) {
        send({ jsonrpc: "2.0", id, error: { code: -32601, message: `Method not found: ${method}` } })
      }
  }
}
