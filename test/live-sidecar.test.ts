import { existsSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterEach, describe, expect, it } from 'vitest'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import { detectPlatformTarget } from '../src/runtime/binary-manager.js'
import * as plugin from '../src/index.js'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const target = detectPlatformTarget()
const localBinary = path.join(repoRoot, 'bin', target.assetName)
const hasLocalBinary = existsSync(localBinary)

async function waitFor(predicate: () => boolean, timeoutMs = 20_000, stepMs = 100): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((r) => setTimeout(r, stepMs))
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`)
}

describe.skipIf(!hasLocalBinary)('Live compiled sealdice-core-llbot sidecar E2E', () => {
  let app: TestApp | null = null

  afterEach(async () => {
    if (app) {
      if (app.ctx.sealdice) {
        await app.ctx.sealdice.stop('afterEach-cleanup').catch(() => {})
      }
      await new Promise((r) => setTimeout(r, 150))
      await app.dispose()
      app = null
    }
  })

  it(
    'boots real sealdice-core binary, rolls real dice commands, handles middleware consumption, and shuts down cleanly',
    async () => {
      app = await createTestApp()
      const bot = app.bot({
        platform: 'ntqq',
        selfId: '20260001',
        features: ['message.face', 'message.forward', 'guild.plain'],
      })

      app.ctx.plugin(plugin, {
        ...plugin.Config({}),
        binaryMode: 'manual',
        binaryPath: localBinary,
        autoStart: true,
        autoRestart: false,
        consumeMatchedMessages: true,
        logLevel: 0,
      })

      const downstreamSeen: string[] = []
      app.ctx.inject(['sealdice'], (ctx) => {
        ctx.on('bot/message', async (session, next) => {
          downstreamSeen.push(session.stripped.content)
          return next()
        })
      })

      await waitFor(() => Boolean(app?.ctx.sealdice?.isReady), 25_000)

      const service = app.ctx.sealdice
      const snapshot = service.getRuntimeSnapshot()
      expect(snapshot.state).toBe('running')
      expect(snapshot.pid).toBeGreaterThan(0)
      expect(snapshot.coreVersion).toBeTruthy()
      expect(snapshot.webuiAddr).toMatch(/^127\.0\.0\.1:\d+$/)

      // 1. Live dice.status RPC
      const status = await service.getCoreStatus()
      expect(status.ready).toBe(true)
      expect(status.endpoints.some((e) => e.botSid === 'ntqq:20260001')).toBe(true)

      // 2. Live dice.roll RPC (direct dicescript evaluation)
      const rollRes = await service.roll('3d6+2')
      expect(rollRes.ok).toBe(true)
      expect(Number(rollRes.value)).toBeGreaterThanOrEqual(5)
      expect(Number(rollRes.value)).toBeLessThanOrEqual(20)

      // 3. Live group message `.r 1d100` -> real SealDice reply (sent via async ReplyToSender + doSleepQQ) + consumed
      await bot.receive('.r 1d100', {
        userId: '10086',
        name: '测试调查员',
        guildId: '99887766',
      })
      await waitFor(() => bot.sent.length >= 1, 5_000, 50)
      expect(bot.sent[0].channelId).toBe('99887766')
      expect(bot.sent[0].content).toMatch(/1d100|D100|掷出了/i)
      expect(downstreamSeen).not.toContain('.r 1d100')

      // 4. Normal chat message passes through to downstream middleware
      const normalReplies = await bot.receive('今天跑什么团？', {
        userId: '10086',
        name: '测试调查员',
        guildId: '99887766',
      })
      expect(normalReplies).toHaveLength(0)
      expect(downstreamSeen).toContain('今天跑什么团？')

      // 5. Live dice.execute headless command RPC
      const execRes = await service.execute({
        groupId: 'rpc-test-grp',
        userId: '10086',
        nickname: '调查员',
        message: '.r 1d20',
      })
      expect(execRes.handled).toBe(true)
      expect(execRes.replies.length).toBeGreaterThanOrEqual(1)

      // 6. Verify SealDice internal WebUI is reachable locally
      const webRes = await fetch(`http://${snapshot.webuiAddr}/sd-api/preInfo`)
      expect(webRes.ok).toBe(true)

      // 7. Graceful shutdown
      await service.stop('test-done')
      expect(service.getRuntimeSnapshot().state).toBe('stopped')
    },
    35_000,
  )
})
