import { randomBytes } from 'node:crypto'
import type { IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import { WebSocketServer, WebSocket } from 'ws'
import { LOOPBACK_HOST } from '../utils/constants.js'
import { isTimingSafeEqual } from '../utils/crypto.js'
import { formatErrorMessage } from '../utils/error.js'

const JSONRPC_VERSION = '2.0'
const RPC_WS_PATH = '/rpc'
const MAX_WS_PAYLOAD_BYTES = 32 * 1024 * 1024
const DEFAULT_RPC_TIMEOUT_MS = 10_000
const MIN_RPC_TIMEOUT_MS = 500
const TOKEN_RANDOM_BYTES = 32
const WS_CLOSE_NORMAL = 1000
const WS_CLOSE_REPLACED = 4001

/** Standard JSON-RPC 2.0 and LLBot IPC server error codes. */
export const RPC_ERROR_CODE = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INTERNAL_ERROR: -32603,
  SERVER_ERROR: -32000,
  TIMEOUT: -32001,
  BOT_NOT_FOUND: -32004,
} as const

/** Outbound or inbound JSON-RPC 2.0 request frame expecting a response. */
export interface JsonRpcRequest {
  jsonrpc: '2.0'
  id: string | number
  method: string
  params?: unknown
}

/** Fire-and-forget JSON-RPC 2.0 notification frame without an `id`. */
export interface JsonRpcNotification {
  jsonrpc: '2.0'
  method: string
  params?: unknown
}

/** Standard JSON-RPC 2.0 error object embedded in failed responses. */
export interface JsonRpcErrorObject {
  code: number
  message: string
  data?: unknown
}

/** JSON-RPC 2.0 response frame containing either `result` or `error`. */
export interface JsonRpcResponse {
  jsonrpc: '2.0'
  id: string | number | null
  result?: unknown
  error?: JsonRpcErrorObject
}

/**
 * Structured JSON-RPC 2.0 error carrying a numeric error code and optional payload data.
 */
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

/** Handler function registered for an incoming JSON-RPC 2.0 method. */
export type RpcHandler<P = any, R = any> = (params: P) => R | Promise<R>

interface PendingRequest {
  resolve: (value: any) => void
  reject: (err: Error) => void
  timer: ReturnType<typeof setTimeout>
}

/** Configuration options for `LoopbackRpcServer`. */
export interface RpcServerOptions {
  token?: string
  defaultTimeoutMs?: number
  onConnect?: () => void
  onDisconnect?: (code: number, reason: string) => void
  onError?: (err: Error) => void
}

/**
 * Loopback-only bidirectional JSON-RPC 2.0 WebSocket server authenticating the
 * managed sealdice-core sidecar via a per-session bearer token.
 */
export class LoopbackRpcServer {
  readonly token: string
  private wsServer: WebSocketServer | null = null
  private client: WebSocket | null = null
  private port: number | null = null
  private nextId = 1
  private defaultTimeoutMs: number
  private readonly handlers = new Map<string, RpcHandler>()
  private readonly pending = new Map<string | number, PendingRequest>()
  private readonly options: RpcServerOptions

  constructor(options: RpcServerOptions = {}) {
    this.options = options
    this.token = options.token ?? randomBytes(TOKEN_RANDOM_BYTES).toString('hex')
    this.defaultTimeoutMs = Math.max(MIN_RPC_TIMEOUT_MS, options.defaultTimeoutMs ?? DEFAULT_RPC_TIMEOUT_MS)
  }

  get address(): string | null {
    return this.port === null ? null : `ws://${LOOPBACK_HOST}:${this.port}${RPC_WS_PATH}`
  }

  get listenPort(): number | null {
    return this.port
  }

  get isConnected(): boolean {
    return this.client !== null && this.client.readyState === WebSocket.OPEN
  }

  /** Update the default RPC request timeout applied when callers omit `timeoutMs`. */
  setDefaultTimeoutMs(timeoutMs: number): void {
    this.defaultTimeoutMs = Math.max(MIN_RPC_TIMEOUT_MS, timeoutMs)
  }

  /** Register a handler for an incoming JSON-RPC method and return a disposer. */
  handle<P = any, R = any>(method: string, handler: RpcHandler<P, R>): () => void {
    this.handlers.set(method, handler as RpcHandler)
    return () => {
      if (this.handlers.get(method) === handler) {
        this.handlers.delete(method)
      }
    }
  }

  /** Bind the loopback WebSocket server on an ephemeral port (idempotent). */
  async start(): Promise<{ port: number; url: string; token: string }> {
    if (this.wsServer) {
      return { port: this.port!, url: this.address!, token: this.token }
    }

    const wsServer = new WebSocketServer({
      host: LOOPBACK_HOST,
      port: 0,
      path: RPC_WS_PATH,
      maxPayload: MAX_WS_PAYLOAD_BYTES,
      verifyClient: ({ req }: { req: IncomingMessage }) => {
        const authHeader = req.headers.authorization ?? ''
        return isTimingSafeEqual(authHeader, `Bearer ${this.token}`)
      },
    })

    await new Promise<void>((resolve, reject) => {
      wsServer.once('listening', () => resolve())
      wsServer.once('error', (err) => reject(err))
    })

    const addr = wsServer.address() as AddressInfo
    this.wsServer = wsServer
    this.port = addr.port

    wsServer.on('error', (err) => {
      this.options.onError?.(err)
    })
    wsServer.on('connection', (socket) => {
      this.bindClientSocket(socket)
    })

    return { port: this.port, url: this.address!, token: this.token }
  }

  /** Invoke a JSON-RPC method on the connected sidecar and await its response. */
  async call<R = unknown>(method: string, params?: unknown, timeoutMs?: number): Promise<R> {
    const socket = this.client
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      throw new RpcError(RPC_ERROR_CODE.SERVER_ERROR, `IPC not connected when calling ${method}`)
    }

    const id = this.nextId++
    const payload: JsonRpcRequest = {
      jsonrpc: JSONRPC_VERSION,
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    }

    const effectiveTimeout = timeoutMs ?? this.defaultTimeoutMs
    return new Promise<R>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        reject(
          new RpcError(
            RPC_ERROR_CODE.TIMEOUT,
            `IPC request "${method}" timed out after ${effectiveTimeout}ms`,
          ),
        )
      }, effectiveTimeout)
      timer.unref?.()

      this.pending.set(id, { resolve, reject, timer })
      socket.send(JSON.stringify(payload), (err) => {
        if (err) {
          clearTimeout(timer)
          this.pending.delete(id)
          reject(err)
        }
      })
    })
  }

  /** Send a fire-and-forget JSON-RPC notification to the connected sidecar. */
  notify(method: string, params?: unknown): boolean {
    const socket = this.client
    if (!socket || socket.readyState !== WebSocket.OPEN) {
      return false
    }
    const payload: JsonRpcNotification = {
      jsonrpc: JSONRPC_VERSION,
      method,
      ...(params !== undefined ? { params } : {}),
    }
    socket.send(JSON.stringify(payload))
    return true
  }

  /** Close the active sidecar connection and shut down the WebSocket server. */
  async close(): Promise<void> {
    this.rejectAllPending(new Error('IPC server closing'))
    if (this.client) {
      try {
        this.client.close(WS_CLOSE_NORMAL, 'Host shutting down')
      } catch {
        // Socket may already be closing or terminated.
      }
      this.client = null
    }
    if (this.wsServer) {
      const server = this.wsServer
      this.wsServer = null
      this.port = null
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  }

  private bindClientSocket(socket: WebSocket): void {
    if (this.client && this.client.readyState === WebSocket.OPEN) {
      this.client.close(WS_CLOSE_REPLACED, 'Replaced by newer core connection')
    }
    this.client = socket
    this.options.onConnect?.()

    socket.on('message', (payload) => {
      void this.handleRawMessage(socket, payload.toString('utf8'))
    })

    socket.on('close', (code, reasonBuf) => {
      const reason = reasonBuf.toString('utf8')
      // Guard against stale close events from a previously replaced socket clearing active state.
      if (this.client === socket) {
        this.client = null
        this.rejectAllPending(
          new Error(`IPC connection closed (${code}${reason ? `: ${reason}` : ''})`),
        )
        this.options.onDisconnect?.(code, reason)
      }
    })

    socket.on('error', (err) => {
      this.options.onError?.(err)
    })
  }

  private rejectAllPending(err: Error): void {
    for (const [id, entry] of this.pending.entries()) {
      clearTimeout(entry.timer)
      entry.reject(err)
      this.pending.delete(id)
    }
  }

  private async handleRawMessage(socket: WebSocket, rawMessage: string): Promise<void> {
    let frame: any
    try {
      frame = JSON.parse(rawMessage)
    } catch {
      this.sendError(socket, null, RPC_ERROR_CODE.PARSE_ERROR, 'Parse error')
      return
    }

    if (!frame || typeof frame !== 'object' || frame.jsonrpc !== JSONRPC_VERSION) {
      this.sendError(socket, frame?.id ?? null, RPC_ERROR_CODE.INVALID_REQUEST, 'Invalid Request')
      return
    }

    if ('id' in frame && !('method' in frame)) {
      this.handleIncomingResponse(frame)
      return
    }

    await this.handleIncomingRequest(socket, frame)
  }

  private handleIncomingResponse(frame: any): void {
    const entry = this.pending.get(frame.id)
    if (!entry) return
    clearTimeout(entry.timer)
    this.pending.delete(frame.id)
    if (frame.error) {
      entry.reject(
        new RpcError(
          typeof frame.error.code === 'number' ? frame.error.code : RPC_ERROR_CODE.SERVER_ERROR,
          String(frame.error.message ?? 'Unknown RPC error'),
          frame.error.data,
        ),
      )
      return
    }
    entry.resolve(frame.result)
  }

  private async handleIncomingRequest(socket: WebSocket, frame: any): Promise<void> {
    const hasId = 'id' in frame && frame.id !== undefined
    if (typeof frame.method !== 'string') {
      if (hasId) {
        this.sendError(socket, frame.id, RPC_ERROR_CODE.INVALID_REQUEST, 'Invalid Request: missing method')
      }
      return
    }

    const handler = this.handlers.get(frame.method)
    if (!handler) {
      if (hasId) {
        this.sendError(socket, frame.id, RPC_ERROR_CODE.METHOD_NOT_FOUND, `Method not found: ${frame.method}`)
      }
      return
    }

    try {
      const result = await handler(frame.params)
      if (hasId) {
        this.sendResponse(socket, {
          jsonrpc: JSONRPC_VERSION,
          id: frame.id,
          result: result ?? null,
        })
      }
    } catch (err) {
      if (!hasId) return
      if (err instanceof RpcError) {
        this.sendError(socket, frame.id, err.code, err.message, err.data)
      } else {
        this.sendError(socket, frame.id, RPC_ERROR_CODE.INTERNAL_ERROR, formatErrorMessage(err))
      }
    }
  }

  private sendError(
    socket: WebSocket,
    id: string | number | null,
    code: number,
    message: string,
    data?: unknown,
  ): void {
    this.sendResponse(socket, {
      jsonrpc: JSONRPC_VERSION,
      id,
      error: data !== undefined ? { code, message, data } : { code, message },
    })
  }

  private sendResponse(socket: WebSocket, response: JsonRpcResponse): void {
    if (socket.readyState === WebSocket.OPEN) {
      socket.send(JSON.stringify(response))
    }
  }
}
