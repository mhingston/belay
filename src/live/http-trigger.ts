import { once } from "node:events"
import { createServer, type IncomingMessage, type ServerResponse } from "node:http"
import { parseChatTriggerEnvelope, type ChatTriggerEnvelope, type ChatTriggerSource } from "./chat.js"

class AsyncQueue<T> implements AsyncIterable<T> {
  readonly #values: T[] = []
  readonly #waiters: Array<(result: IteratorResult<T>) => void> = []
  #closed = false

  push(value: T) {
    if (this.#closed) return
    const waiter = this.#waiters.shift()
    if (waiter) {
      waiter({ done: false, value })
      return
    }
    this.#values.push(value)
  }

  close() {
    if (this.#closed) return
    this.#closed = true
    for (const waiter of this.#waiters.splice(0)) waiter({ done: true, value: undefined })
  }

  [Symbol.asyncIterator]() {
    return {
      next: async (): Promise<IteratorResult<T>> => {
        const value = this.#values.shift()
        if (value !== undefined) return { done: false, value }
        if (this.#closed) return { done: true, value: undefined }
        return await new Promise<IteratorResult<T>>((resolve) => this.#waiters.push(resolve))
      },
    }
  }
}

export interface HttpChatTriggerServerOptions {
  host?: string
  port?: number
}

export interface HttpChatTriggerServer extends ChatTriggerSource {
  host: string
  port: number
  path: string
  url: string
}

async function readBody(request: IncomingMessage) {
  const chunks: Buffer[] = []
  for await (const chunk of request) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
  return Buffer.concat(chunks).toString("utf8")
}

function writeJson(response: ServerResponse, statusCode: number, payload: Record<string, unknown>) {
  response.statusCode = statusCode
  response.setHeader("content-type", "application/json; charset=utf-8")
  response.end(JSON.stringify(payload))
}

export async function createHttpChatTriggerServer(options: HttpChatTriggerServerOptions = {}): Promise<HttpChatTriggerServer> {
  const host = options.host ?? "127.0.0.1"
  const port = options.port ?? 0
  const path = "/trigger"
  const queue = new AsyncQueue<ChatTriggerEnvelope>()
  const server = createServer(async (request, response) => {
    if (request.method !== "POST" || (request.url ?? "") !== path) {
      writeJson(response, 404, { ok: false, error: "Not found" })
      return
    }

    const body = await readBody(request)
    const contentType = request.headers["content-type"]

    try {
      const raw =
        typeof contentType === "string" && contentType.includes("application/json")
          ? (JSON.parse(body || '""') as unknown)
          : body
      const parsed = parseChatTriggerEnvelope(raw)

      if (parsed.kind === "skip") {
        writeJson(response, 202, { ok: true, queued: false })
        return
      }

      if (parsed.kind === "invalid") {
        writeJson(response, 400, { ok: false, error: parsed.error.message })
        return
      }

      queue.push(parsed.value)
      writeJson(response, 202, { ok: true, queued: true })
    } catch (error) {
      writeJson(response, 400, {
        ok: false,
        error: error instanceof Error ? error.message : "Invalid request body",
      })
    }
  })

  server.listen(port, host)
  await once(server, "listening")

  const address = server.address()
  if (!address || typeof address === "string") {
    throw new Error("Unable to resolve chat trigger server address")
  }

  const close = async () => {
    queue.close()
    await new Promise<void>((resolve, reject) => {
      server.close((error) => {
        if (error) {
          reject(error)
          return
        }
        resolve()
      })
    })
  }

  return {
    triggers: queue,
    close,
    host: address.address,
    port: address.port,
    path,
    url: `http://${address.address}:${address.port}${path}`,
  }
}
