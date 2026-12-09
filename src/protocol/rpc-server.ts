import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocketServer, WebSocket } from 'ws'

export interface JsonRpcRequest {
  jsonrpc: '2.0'
  id: string | number
  method: string
  params?: unknown
}

export interface JsonRpcNotification {
  jsonrpc: '2.0'
  method: string
  params?: unknown
}

export interface JsonRpcErrorObject {
  code: number
  message: string
  data?: unknown
}

export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: JsonRpcErrorObject
}

export class RpcError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message)
    this.name = 'RpcError'
  }
}

export type RpcHandler<P = any, R = any> = (params: P) => R | Promise<R>

interface PendingRequest {
  method: string
  resolve: (value: any) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

export interface RpcServerOptions {
  token?: string
  defaultTimeoutMs?: number
  onConnect?: () => void
  onDisconnect?: (code: number, reason: string) => void
  onError?: (err: Error) => void
}

function safeTokenEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

export class LoopbackRpcServer {
  readonly token: string
  private wss: WebSocketServer | null = null
  private client: WebSocket | null = null
  private port: number | null = null
  private nextId = 1
  private readonly defaultTimeoutMs: number
  private readonly handlers = new Map<string, RpcHandler>()
  private readonly pending = new Map<string | number, PendingRequest>()
  private readonly opts: RpcServerOptions

  constructor(opts: RpcServerOptions = {}) {
    this.opts = opts
    this.token = opts.token ?? randomBytes(32).toString('hex')
    this.defaultTimeoutMs = opts.defaultTimeoutMs ?? 10_000
  }

  get address(): string | null {
    return this.port === null ? null : `ws://127.0.0.1:${this.port}/rpc`
  }

  get listenPort(): number | null {
    return this.port
  }

  get isConnected(): boolean {
    return this.client !== null && this.client.readyState === WebSocket.OPEN
  }

  handle<P = any, R = any>(method: string, handler: RpcHandler<P, R>): () => void {
    this.handlers.set(method, handler as RpcHandler)
    return () => {
      if (this.handlers.get(method) === handler) {
        this.handlers.delete(method)
      }
    }
  }

  async start(): Promise<{ port: number; url: string; token: string }> {
    if (this.wss) {
      return { port: this.port!, url: this.address!, token: this.token }
    }

    const wss = new WebSocketServer({
      host: '127.0.0.1',
      port: 0,
      path: '/rpc',
      maxPayload: 32 * 1024 * 1024,
      verifyClient: ({ req }: { req: IncomingMessage }) => {
        const auth = req.headers.authorization ?? ''
        const expected = `Bearer ${this.token}`
        return safeTokenEquals(auth, expected)
      },
    })

    await new Promise<void>((resolve, reject) => {
      wss.once('listening', () => resolve())
      wss.once('error', (err) => reject(err))
    })

    const addr = wss.address() as AddressInfo
    this.wss = wss
    this.port = addr.port

    wss.on('error', (err) => {
      this.opts.onError?.(err)
    })

    wss.on('connection', (ws) => {
      if (this.client && this.client.readyState === WebSocket.OPEN) {
        this.client.close(4001, 'Replaced by newer core connection')
      }
      this.client = ws
      this.opts.onConnect?.()

      ws.on('message', (data) => {
        void this.onRawMessage(ws, data.toString('utf8'))
      })

      ws.on('close', (code, reasonBuf) => {
        const reason = reasonBuf.toString('utf8')
        if (this.client === ws) {
          this.client = null
          this.rejectAllPending(new Error(`IPC connection closed (${code}${reason ? `: ${reason}` : ''})`))
        }
        this.opts.onDisconnect?.(code, reason)
      })

      ws.on('error', (err) => {
        this.opts.onError?.(err)
      })
    })

    return { port: this.port, url: this.address!, token: this.token }
  }

  async call<R = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<R> {
    const ws = this.client
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      throw new RpcError(-32000, `IPC not connected when calling ${method}`)
    }

    const id = this.nextId++
    const payload: JsonRpcRequest = {
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    }

    const effectiveTimeout = timeoutMs ?? this.defaultTimeoutMs
    return new Promise<R>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(new RpcError(-32001, `IPC request "${method}" timed out after ${effectiveTimeout}ms`))
      }, effectiveTimeout)
      timer.unref?.()

      this.pending.set(id, { method, resolve, reject, timer })
      ws.send(JSON.stringify(payload), (err) => {
        if (err) {
          clearTimeout(timer)
          this.pending.delete(id)
          reject(err)
        }
      })
    })
  }

  notify(method: string, params?: unknown): boolean {
    const ws = this.client
    if (!ws || ws.readyState !== WebSocket.OPEN) {
      return false
    }
    const payload: JsonRpcNotification = {
      jsonrpc: '2.0',
      method,
      ...(params !== undefined ? { params } : {}),
    }
    ws.send(JSON.stringify(payload))
    return true
  }

  async close(): Promise<void> {
    this.rejectAllPending(new Error('IPC server closing'))
    if (this.client) {
      try {
        this.client.close(1000, 'Host shutting down')
      } catch {
        // ignore close race
      }
      this.client = null
    }
    if (this.wss) {
      const wss = this.wss
      this.wss = null
      this.port = null
      await new Promise<void>((resolve) => wss.close(() => resolve()))
    }
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer)
      entry.reject(err)
      this.pending.delete(id)
    }
  }

  private async onRawMessage(ws: WebSocket, raw: string): Promise<void> {
    let msg: any
    try {
      msg = JSON.parse(raw)
    } catch {
      this.sendResponse(ws, {
        jsonrpc: '2.0',
        id: null,
        error: { code: -32700, message: 'Parse error' },
      })
      return
    }

    if (!msg || typeof msg !== 'object' || msg.jsonrpc !== '2.0') {
      this.sendResponse(ws, {
        jsonrpc: '2.0',
        id: msg?.id ?? null,
        error: { code: -32600, message: 'Invalid Request' },
      })
      return
    }

    // Response to an outgoing host -> core request
    if ('id' in msg && !('method' in msg)) {
      const entry = this.pending.get(msg.id)
      if (!entry) return
      clearTimeout(entry.timer)
      this.pending.delete(msg.id)
      if (msg.error) {
        entry.reject(
          new RpcError(
            typeof msg.error.code === 'number' ? msg.error.code : -32000,
            String(msg.error.message ?? 'Unknown RPC error'),
            msg.error.data,
          ),
        )
      } else {
        entry.resolve(msg.result)
      }
      return
    }

    // Incoming core -> host request or notification
    if (typeof msg.method !== 'string') {
      if ('id' in msg) {
        this.sendResponse(ws, {
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32600, message: 'Invalid Request: missing method' },
        })
      }
      return
    }

    const handler = this.handlers.get(msg.method)
    const hasId = 'id' in msg && msg.id !== undefined
    if (!handler) {
      if (hasId) {
        this.sendResponse(ws, {
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32601, message: `Method not found: ${msg.method}` },
        })
      }
      return
    }

    try {
      const result = await handler(msg.params)
      if (hasId) {
        this.sendResponse(ws, {
          jsonrpc: '2.0',
          id: msg.id,
          result: result ?? null,
        })
      }
    } catch (err) {
      if (hasId) {
        const rpcErr =
          err instanceof RpcError
            ? { code: err.code, message: err.message, data: err.data }
            : { code: -32603, message: err instanceof Error ? err.message : String(err) }
        this.sendResponse(ws, {
          jsonrpc: '2.0',
          id: msg.id,
          error: rpcErr,
        })
      }
    }
  }

  private sendResponse(ws: WebSocket, response: JsonRpcResponse): void {
    if (ws.readyState === WebSocket.OPEN) {
      ws.send(JSON.stringify(response))
    }
  }
}
