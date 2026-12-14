import { afterEach, describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import { LoopbackRpcServer } from '../src/protocol/rpc-server.js'

describe('protocol/rpc-server', () => {
  let server: LoopbackRpcServer | null = null

  afterEach(async () => {
    if (server) {
      await server.close()
      server = null
    }
  })

  it('rejects unauthorized clients and supports bidirectional JSON-RPC 2.0', async () => {
    server = new LoopbackRpcServer({ defaultTimeoutMs: 2_000 })
    const { url, token } = await server.start()

    // Unauthorized attempt must fail handshake
    await expect(
      new Promise<void>((resolve, reject) => {
        const bad = new WebSocket(url, { headers: { Authorization: 'Bearer wrong-token' } })
        bad.once('open', () => {
          bad.close()
          resolve()
        })
        bad.once('error', reject)
      }),
    ).rejects.toThrow()

    // Register host handler
    server.handle('llbot.hello', (params: { coreVersion: string }) => ({
      ok: true,
      echo: params.coreVersion,
    }))

    // Connect authorized client
    const client = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } })
    await new Promise<void>((resolve, reject) => {
      client.once('open', () => resolve())
      client.once('error', reject)
    })

    // Client responds to host -> core `dice.roll`
    client.on('message', (raw) => {
      const msg = JSON.parse(raw.toString('utf8'))
      if (msg.method === 'dice.roll') {
        client.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { ok: true, result: '42', detail: '1d100=42', value: 42 },
          }),
        )
      }
    })

    // Core -> host request
    const helloResult = await new Promise<any>((resolve) => {
      client.once('message', (raw) => resolve(JSON.parse(raw.toString('utf8'))))
      client.send(
        JSON.stringify({
          jsonrpc: '2.0',
          id: 'c1',
          method: 'llbot.hello',
          params: { coreVersion: '1.5.0-test' },
        }),
      )
    })
    expect(helloResult).toEqual({
      jsonrpc: '2.0',
      id: 'c1',
      result: { ok: true, echo: '1.5.0-test' },
    })

    // Host -> core request
    const roll = await server.call('dice.roll', { expr: '1d100' })
    expect(roll).toEqual({ ok: true, result: '42', detail: '1d100=42', value: 42 })

    client.close()
  })

  it('does not invoke onDisconnect when a replaced older client closes', async () => {
    let disconnectCount = 0
    server = new LoopbackRpcServer({
      defaultTimeoutMs: 2_000,
      onDisconnect: () => {
        disconnectCount += 1
      },
    })
    const { url, token } = await server.start()

    const first = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } })
    await new Promise<void>((resolve, reject) => {
      first.once('open', () => resolve())
      first.once('error', reject)
    })

    const second = new WebSocket(url, { headers: { Authorization: `Bearer ${token}` } })
    await new Promise<void>((resolve, reject) => {
      second.once('open', () => resolve())
      second.once('error', reject)
    })

    await new Promise<void>((resolve) => {
      if (first.readyState === WebSocket.CLOSED) return resolve()
      first.once('close', () => resolve())
    })
    await new Promise((r) => setTimeout(r, 30))

    expect(server.isConnected).toBe(true)
    expect(disconnectCount).toBe(0)

    second.close()
    await new Promise((r) => setTimeout(r, 40))
    expect(disconnectCount).toBe(1)
  })
})
