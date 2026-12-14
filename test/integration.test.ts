import { afterEach, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import { WebSocket } from 'ws'
import * as plugin from '../src/index.js'

/**
 * Full end-to-end integration test of the LuckySealDice plugin inside LuckyLilliaBot's
 * official TestApp neutral layer, paired with an in-test mock SealDice IPC client.
 */
describe('LuckySealDice integration (Option B IPC)', () => {
  let app: TestApp | null = null
  let mockCoreWs: WebSocket | null = null

  afterEach(async () => {
    if (mockCoreWs) {
      mockCoreWs.close()
      mockCoreWs = null
    }
    if (app) {
      await app.dispose()
      app = null
    }
  })

  it('bridges messages with middleware verdict, forwards actions, and exposes ctx.sealdice service', async () => {
    app = await createTestApp()

    const bot = app.bot({
      platform: 'ntqq',
      selfId: '100001',
      features: ['message.face', 'message.forward', 'guild.plain'],
    })

    // Mount LuckySealDice with autoStart=false so we connect our mock Go sidecar directly
    app.ctx.plugin(plugin, {
      ...plugin.Config({}),
      autoStart: false,
      consumeMatchedMessages: true,
    })

    // Register a downstream LLBot middleware after sealdice is mounted to verify consumption behavior
    const downstreamSeen: string[] = []
    app.ctx.inject(['sealdice'], (ctx) => {
      ctx.on('bot/message', async (session, next) => {
        downstreamSeen.push(session.stripped.content)
        return next()
      })
    })

    await new Promise((r) => setTimeout(r, 120))
    const service = app.ctx.sealdice
    expect(service).toBeDefined()
    expect(service.ipcUrl).toMatch(/^ws:\/\/127\.0\.0\.1:\d+\/rpc$/)

    // Connect a mock sealdice-core PlatformAdapterLLBot IPC client
    mockCoreWs = new WebSocket(service.ipcUrl!, {
      headers: { Authorization: `Bearer ${service.ipcToken}` },
    })
    await new Promise<void>((resolve, reject) => {
      mockCoreWs!.once('open', () => resolve())
      mockCoreWs!.once('error', reject)
    })

    let rpcSeq = 1
    const sendCoreCall = (method: string, params: unknown) =>
      new Promise<any>((resolve) => {
        const id = `mock-${rpcSeq++}`
        const onMsg = (raw: Buffer) => {
          const msg = JSON.parse(raw.toString('utf8'))
          if (msg.id === id) {
            mockCoreWs!.off('message', onMsg)
            resolve(msg.result)
          }
        }
        mockCoreWs!.on('message', onMsg)
        mockCoreWs!.send(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
      })

    // Mock core dispatcher for host -> core RPC calls
    const receivedReferrerKeys: string[] = []
    mockCoreWs.on('message', async (raw) => {
      const msg = JSON.parse(raw.toString('utf8'))
      if (!msg.method) return

      if (msg.method === 'event.message') {
        const p = msg.params
        if (p.referrerKey) receivedReferrerKeys.push(p.referrerKey)

        if (p.strippedText.startsWith('.r')) {
          await sendCoreCall('action.sendMessage', {
            botSid: p.botSid,
            targetType: p.messageType,
            targetId: p.messageType === 'group' ? p.groupId : p.sender.userId,
            text: '[CQ:at,qq=42] 掷骰结果：1d100=88',
            referrerKey: p.referrerKey,
          })
          mockCoreWs!.send(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { isHandled: true, replyCount: 1 },
            }),
          )
        } else {
          mockCoreWs!.send(
            JSON.stringify({
              jsonrpc: '2.0',
              id: msg.id,
              result: { isHandled: false, replyCount: 0 },
            }),
          )
        }
      } else if (msg.method === 'dice.roll') {
        mockCoreWs!.send(
          JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { isOk: true, result: '18', detail: '3d6=18', value: 18 },
          }),
        )
      }
    })

    // 1. Handshake llbot.hello
    const hello = await sendCoreCall('llbot.hello', {
      protocolVersion: '1.0',
      coreVersion: '1.5.0-llbot-mock',
      pid: 99999,
      webuiAddr: '127.0.0.1:13211',
      capabilities: ['sync-execute', 'forward', 'referrer', 'dice-roll'],
    })
    expect(hello.isOk).toBe(true)
    expect(hello.bots).toHaveLength(1)
    expect(hello.bots[0].sid).toBe('ntqq:100001')
    expect(service.isReady).toBe(true)

    // 2. Dice command should be handled by SealDice and consumed (not reaching downstream)
    const replies = await bot.receive('.r 1d100', {
      userId: '42',
      guildId: '777888',
      event: { referrer: { msgSeq: 'passive-token-1' } },
    })
    expect(replies).toHaveLength(1)
    expect(replies[0]).toContain('掷骰结果：1d100=88')
    expect(receivedReferrerKeys).toHaveLength(1)
    expect(downstreamSeen).not.toContain('.r 1d100')

    // 3. Normal chat message should pass through to downstream LLBot plugins
    const chatReplies = await bot.receive('hello everyone', {
      userId: '42',
      guildId: '777888',
    })
    expect(chatReplies).toHaveLength(0)
    expect(downstreamSeen).toContain('hello everyone')

    // 4. Other LLBot plugins can call ctx.sealdice.roll() directly
    const roll = await app.ctx.sealdice.roll('3d6')
    expect(roll).toEqual({ isOk: true, result: '18', detail: '3d6=18', value: 18 })
  })
})
