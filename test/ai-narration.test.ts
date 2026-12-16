import { readFile, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { Service } from '@luckylillia-dev/plugin-sdk'
import { createTestApp, type TestApp } from '@luckylillia-dev/plugin-sdk/testing'
import { WebSocket } from 'ws'
import { AiNarrationStateStore } from '../src/ai/state-store.js'
import {
  RollNarrationEngine,
  buildNarrationMessages,
  cleanModelOutput,
  composeFinalRollText,
  isLoopbackUrl,
  resolveChatCompletionsUrl,
} from '../src/ai/narrator.js'
import { LuckyGeminiPersonaBridge, expandLuckyGeminiMacros, normalizeLuckyGeminiPreset } from '../src/ai/persona-compat.js'
import {
  applyNarratedTextToWireElements,
  classifyTriggerCommand,
  detectRollReply,
} from '../src/ai/roll-detector.js'
import * as plugin from '../src/index.js'
import type { LLBotAiChatMessage, LLBotAiChatOptions, LLBotAiProvider } from '../src/types.js'

describe('AI roll detection and composition', () => {
  it('classifies roll/check commands and ignores non-roll or help commands', () => {
    expect(classifyTriggerCommand('.r 1d100')).toEqual({ kind: 'roll', isHidden: false })
    expect(classifyTriggerCommand('.r1d100')).toEqual({ kind: 'roll', isHidden: false })
    expect(classifyTriggerCommand('。rd')).toEqual({ kind: 'roll', isHidden: false })
    expect(classifyTriggerCommand('.d20+3')).toEqual({ kind: 'roll', isHidden: false })
    expect(classifyTriggerCommand('.rh 1d100 暗中观察')).toEqual({ kind: 'roll', isHidden: true })
    expect(classifyTriggerCommand('.ra 侦察 偷看门缝')).toEqual({ kind: 'check', isHidden: false })
    expect(classifyTriggerCommand('.ra侦察')).toEqual({ kind: 'check', isHidden: false })
    expect(classifyTriggerCommand('.rc 聆听')).toEqual({ kind: 'check', isHidden: false })
    expect(classifyTriggerCommand('.rah 潜行')).toEqual({ kind: 'check', isHidden: true })
    expect(classifyTriggerCommand('.rb2 侦察')).toEqual({ kind: 'check', isHidden: false })
    expect(classifyTriggerCommand('.sc 1/1d10')).toEqual({ kind: 'san', isHidden: false })
    expect(classifyTriggerCommand('.en 侦察')).toEqual({ kind: 'growth', isHidden: false })
    expect(classifyTriggerCommand('.ti')).toEqual({ kind: 'madness', isHidden: false })

    // Non-roll & help commands must be ignored
    expect(classifyTriggerCommand('.r help')).toBeNull()
    expect(classifyTriggerCommand('.ra 帮助')).toBeNull()
    expect(classifyTriggerCommand('.st 侦察60')).toBeNull()
    expect(classifyTriggerCommand('.rules')).toBeNull()
    expect(classifyTriggerCommand('.setcoc 2')).toBeNull()
    expect(classifyTriggerCommand('.raw 123')).toBeNull()
    expect(classifyTriggerCommand('.time')).toBeNull()
    expect(classifyTriggerCommand('.list')).toBeNull()
    expect(classifyTriggerCommand('hello world')).toBeNull()
  })

  it('never narrates hidden-roll public group notices or .st commandInfo replies', () => {
    const groupNotice = detectRollReply(
      {
        botSid: 'ntqq:100',
        targetType: 'group',
        targetId: '888',
        text: '调查员A在暗中掷出了骰子',
        meta: {
          commandHideFlag: 'QQ-Group:888',
          commandInfo: { cmd: 'roll', hide: true, pcName: '调查员A' },
        },
      },
      [{ type: 'text', text: '调查员A在暗中掷出了骰子' }],
      null,
    )
    expect(groupNotice).toBeNull()

    const privateResult = detectRollReply(
      {
        botSid: 'ntqq:100',
        targetType: 'private',
        targetId: '42',
        text: '在群测试群中，调查员A掷出了 1d100=7',
        meta: {
          commandHideFlag: 'QQ-Group:888',
          commandInfo: {
            cmd: 'roll',
            hide: true,
            pcName: '调查员A',
            items: [{ expr: '1d100', value: 7 }],
          },
        },
      },
      [{ type: 'text', text: '在群测试群中，调查员A掷出了 1d100=7' }],
      null,
    )
    expect(privateResult).not.toBeNull()
    expect(privateResult?.isHiddenRoll).toBe(true)
    expect(privateResult?.groupId).toBe('888')

    const stReply = detectRollReply(
      {
        botSid: 'ntqq:100',
        targetType: 'group',
        targetId: '888',
        text: '已记录属性',
        meta: {
          commandInfo: { cmd: 'st', pcName: '调查员A', items: [] },
        },
      },
      [{ type: 'text', text: '已记录属性' }],
      null,
    )
    expect(stReply).toBeNull()
  })

  it('preserves non-text WireElements when splicing narrated copy', () => {
    const updated = applyNarratedTextToWireElements(
      [
        { type: 'at', id: '42' },
        { type: 'text', text: ' 掷骰结果：1d100=88' },
      ],
      '掷骰结果：1d100=88\n骰子滑落桌沿，命运似乎并不站在你这边。',
    )
    expect(updated).toEqual([
      { type: 'at', id: '42' },
      { type: 'text', text: ' 掷骰结果：1d100=88\n骰子滑落桌沿，命运似乎并不站在你这边。' },
    ])
  })

  it('composes append & rewrite modes and enforces preserveResultGuard when AI drops numbers', () => {
    const original = '测试调查员进行侦察检定: D100=3/60 大成功！'
    const commandInfo = {
      cmd: 'ra',
      rule: 'coc7',
      items: [{ outcome: 3, attrValue: 60, rank: 4 }],
    }

    const appended = composeFinalRollText(
      original,
      '<think>internal</think>\n你的目光如鹰隼般扫过尘埃，瞬间发现了暗格。',
      'append',
      '\n',
      true,
      commandInfo,
    )
    expect(appended.hasPreservedGuardTriggered).toBe(false)
    expect(appended.finalText).toBe(
      `${original}\n你的目光如鹰隼般扫过尘埃，瞬间发现了暗格。`,
    )

    const rewrittenOk = composeFinalRollText(
      original,
      '测试调查员凝神细查（侦察 D100=3/60，大成功！），连门缝后微不可察的划痕都尽收眼底。',
      'rewrite',
      '\n',
      true,
      commandInfo,
    )
    expect(rewrittenOk.hasPreservedGuardTriggered).toBe(false)
    expect(rewrittenOk.finalText).toContain('3/60')

    const rewrittenMissingNumber = composeFinalRollText(
      original,
      '测试调查员眼神犀利，轻松发现了隐藏的线索！',
      'rewrite',
      '\n',
      true,
      commandInfo,
    )
    expect(rewrittenMissingNumber.hasPreservedGuardTriggered).toBe(true)
    expect(rewrittenMissingNumber.finalText).toContain(`（原结果：${original}）`)

    // Negative sign flip must trigger result preservation guard (5 != -5)
    const rewrittenSignFlip = composeFinalRollText(
      '掷骰结果：1d10-15=-5',
      '骰子显示为 5 点，意外地安全通过了。',
      'rewrite',
      '\n',
      true,
    )
    expect(rewrittenSignFlip.hasPreservedGuardTriggered).toBe(true)
  })

  it('resolves OpenAI-compatible URLs and calls built-in API cleanly with fallback on error', async () => {
    expect(resolveChatCompletionsUrl('https://api.example.com/v1')).toBe(
      'https://api.example.com/v1/chat/completions',
    )
    expect(resolveChatCompletionsUrl('https://api.example.com/v1/chat/completions')).toBe(
      'https://api.example.com/v1/chat/completions',
    )

    let capturedBody: any = null
    const mockFetch: typeof fetch = async (_url, init) => {
      capturedBody = JSON.parse(String(init?.body ?? '{}'))
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '冰冷的门把后似乎有什么东西动了一下。' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    }

    const engine = new RollNarrationEngine(mockFetch)
    const cfg = plugin.Config({}).aiNarration
    cfg.enabled = true
    cfg.apiBaseUrl = 'https://mock.llm/v1'
    cfg.apiKey = 'sk-test'
    cfg.model = 'test-model'

    const outcome = await engine.preview(
      {
        triggerCommand: '.ra 侦察 门缝',
        originalText: '阿卡姆调查员进行侦察检定: D100=12/60 困难成功',
        recentMessages: [
          { userId: '42', nickname: '阿卡姆调查员', text: '我俯下身透过门缝往里看', timestamp: 1 },
        ],
      },
      cfg,
    )

    expect(outcome.usedNarrator).toBe('openai:test-model')
    expect(outcome.finalText).toBe(
      '阿卡姆调查员进行侦察检定: D100=12/60 困难成功\n冰冷的门把后似乎有什么东西动了一下。',
    )
    expect(capturedBody.model).toBe('test-model')
    expect(capturedBody.messages[1].content).toContain('我俯下身透过门缝往里看')
    // preview() infers commandKind='check' from triggerCommand '.ra ...' when commandInfo is omitted
    expect(capturedBody.messages[1].content).toContain('技能/属性检定')

    const failingEngine = new RollNarrationEngine(async () => new Response('boom', { status: 500 }))
    const fallbackOutcome = await failingEngine.preview(
      { originalText: '1d100=50' },
      cfg,
    )
    expect(fallbackOutcome.finalText).toBe('1d100=50')
    expect(fallbackOutcome.aiText).toBeNull()
    expect(fallbackOutcome.fallbackReason).toContain('HTTP 500')

    const msgs = buildNarrationMessages(
      {
        botSid: 'ntqq:1',
        platform: 'ntqq',
        targetType: 'group',
        targetId: '100',
        groupId: '100',
        groupName: '跑团群',
        userId: '42',
        playerName: '调查员',
        triggerCommand: '.r 1d100',
        originalText: '掷骰结果：1d100=99 大失败',
        mode: 'rewrite',
        stylePrompt: '冷峻的克苏鲁守秘人风格',
        commandKind: 'roll',
        isHiddenRoll: false,
        recentMessages: [],
      },
      cfg,
    )
    expect(msgs[0].content).toContain('融合改写模式')
    expect(msgs[0].content).toContain('冷峻的克苏鲁守秘人风格')
  })

  it('persists per-group overrides in AiNarrationStateStore and resolves allow/block policies', async () => {
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lsd-ai-state-'))
    try {
      const store = new AiNarrationStateStore()
      await store.init(tmpDir)
      await store.setGroupOverride('10001', {
        isEnabled: true,
        mode: 'rewrite',
        stylePrompt: '热心吐槽系骰娘',
      })

      const reloaded = new AiNarrationStateStore()
      await reloaded.init(tmpDir)
      const cfg = plugin.Config({}).aiNarration
      cfg.enabled = true
      cfg.allowedGroups = ['20002']
      cfg.blockedGroups = ['99999']

      expect(reloaded.resolvePolicy('group', '10001', cfg)).toEqual({
        isEnabled: true,
        mode: 'rewrite',
        stylePrompt: '热心吐槽系骰娘',
      })
      expect(reloaded.resolvePolicy('group', '30003', cfg).isEnabled).toBe(false)
      expect(reloaded.resolvePolicy('group', '20002', cfg).isEnabled).toBe(true)
      expect(reloaded.resolvePolicy('group', '99999', cfg).isEnabled).toBe(false)

      // Even when global enabled=false, explicit per-group `.aidice on` activates that group only
      cfg.enabled = false
      expect(reloaded.resolvePolicy('group', '10001', cfg).isEnabled).toBe(true)
      expect(reloaded.resolvePolicy('group', '20002', cfg).isEnabled).toBe(false)
      expect(reloaded.resolvePolicy('group', '99999', cfg).isEnabled).toBe(false)

      // Clearing all fields deletes the override and returns undefined
      const cleared = await reloaded.setGroupOverride('10001', {
        isEnabled: undefined,
        mode: undefined,
        stylePrompt: undefined,
      })
      expect(cleared).toBeUndefined()
      expect(reloaded.getGroupOverride('10001')).toBeUndefined()

      // Transparent migration of legacy `enabled` field in persisted JSON
      await writeFile(
        path.join(tmpDir, 'ai-narration-state.json'),
        JSON.stringify({
          version: 1,
          groups: { '88888': { enabled: true, mode: 'append', updatedAt: 1000 } },
        }),
        'utf8',
      )
      const migrated = new AiNarrationStateStore()
      await migrated.init(tmpDir)
      expect(migrated.getGroupOverride('88888')?.isEnabled).toBe(true)
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })
})

describe('LuckySealDice AI narration E2E integration', () => {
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

  it('supports external narrator hook, chat context injection, .aidice group commands, and finalText echo', async () => {
    app = await createTestApp()
    const bot = app.bot({
      platform: 'ntqq',
      selfId: '300001',
      features: ['message.plain'],
    })

    const cfg = plugin.Config({})
    cfg.autoStart = false
    cfg.aiNarration.enabled = true
    cfg.aiNarration.mode = 'append'
    cfg.aiNarration.contextMessages = 5

    app.ctx.plugin(plugin, cfg)
    await new Promise((r) => setTimeout(r, 100))

    const service = app.ctx.sealdice
    expect(service).toBeDefined()

    const capturedContexts: any[] = []
    const disposeNarrator = service.registerRollNarrator('mock-ai-plugin', async (rollCtx) => {
      capturedContexts.push(rollCtx)
      if (rollCtx.mode === 'rewrite') {
        return `【KP旁白】${rollCtx.playerName} 掷出了惊人的结果（${rollCtx.originalText}），尘封的秘密就此揭开！`
      }
      return `旁白：结合「${rollCtx.recentMessages.at(-1)?.text ?? '无上下文'}」的氛围，这一骰意义非凡。`
    })

    mockCoreWs = new WebSocket(service.ipcUrl!, {
      headers: { Authorization: `Bearer ${service.ipcToken}` },
    })
    await new Promise<void>((resolve, reject) => {
      mockCoreWs!.once('open', () => resolve())
      mockCoreWs!.once('error', reject)
    })

    let rpcSeq = 1
    const sendActionResults: any[] = []
    const sendCoreCall = (method: string, params: unknown) =>
      new Promise<any>((resolve) => {
        const id = `mock-ai-${rpcSeq++}`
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

    mockCoreWs.on('message', async (raw) => {
      const msg = JSON.parse(raw.toString('utf8'))
      if (msg.method !== 'event.message') return
      const p = msg.params

      if (p.strippedText.startsWith('.ra')) {
        const actionRes = await sendCoreCall('action.sendMessage', {
          botSid: p.botSid,
          targetType: p.messageType,
          targetId: p.messageType === 'group' ? p.groupId : p.sender.userId,
          text: '调查员A进行侦察检定: D100=5/60 极难成功！',
          referrerKey: p.referrerKey,
          meta: {
            ruleSystem: 'coc7',
            playerName: '调查员A',
            groupName: p.groupName,
            commandInfo: {
              cmd: 'ra',
              rule: 'coc7',
              pcName: '调查员A',
              items: [{ outcome: 5, attrValue: 60, rank: 3 }],
            },
          },
        })
        sendActionResults.push(actionRes)
        mockCoreWs!.send(
          JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { isHandled: true, replyCount: 1 } }),
        )
      } else {
        mockCoreWs!.send(
          JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { isHandled: false, replyCount: 0 } }),
        )
      }
    })

    await sendCoreCall('llbot.hello', {
      protocolVersion: '1.0',
      coreVersion: '1.5.0-llbot-mock',
      pid: 12345,
      webuiAddr: '127.0.0.1:13211',
      capabilities: ['sync-execute', 'action-meta'],
    })

    // 1. Ordinary RP chat message is recorded into recent context buffer
    await bot.receive('我举起煤油灯照向地下室的石壁', {
      userId: '42',
      name: '调查员A',
      guildId: '555666',
    })

    // 2. Roll check -> append mode keeps original result and appends AI narration with recent context
    const firstReplies = await bot.receive('.ra 侦察 石壁铭文', {
      userId: '42',
      name: '调查员A',
      guildId: '555666',
    })
    expect(firstReplies).toHaveLength(1)
    expect(firstReplies[0]).toContain('调查员A进行侦察检定: D100=5/60 极难成功！')
    expect(firstReplies[0]).toContain('我举起煤油灯照向地下室的石壁')
    expect(capturedContexts).toHaveLength(1)
    expect(capturedContexts[0].commandKind).toBe('check')
    expect(capturedContexts[0].ruleSystem).toBe('coc7')
    expect(sendActionResults[0].finalText).toBe(firstReplies[0])

    // 3. Switch group to rewrite mode and set custom style via .aidice commands
    const modeReplies = await bot.receive('.aidice mode rewrite', {
      userId: '42',
      name: '调查员A',
      guildId: '555666',
    })
    expect(modeReplies[0]).toContain('AI 融合改写')

    const styleReplies = await bot.receive('.aidice style 克苏鲁低沉旁白', {
      userId: '42',
      name: '调查员A',
      guildId: '555666',
    })
    expect(styleReplies[0]).toContain('克苏鲁低沉旁白')

    const secondReplies = await bot.receive('.ra 侦察 暗门', {
      userId: '42',
      name: '调查员A',
      guildId: '555666',
    })
    expect(secondReplies[0]).toContain('【KP旁白】')
    expect(secondReplies[0]).toContain('D100=5/60')
    expect(capturedContexts[1].stylePrompt).toBe('克苏鲁低沉旁白')

    // 4. Disable AI narration for this group via `.aidice off` -> original SealDice text untouched
    const offReplies = await bot.receive('.aidice off', {
      userId: '42',
      name: '调查员A',
      guildId: '555666',
    })
    expect(offReplies[0]).toContain('已为本群关闭')

    const thirdReplies = await bot.receive('.ra 侦察 地板', {
      userId: '42',
      name: '调查员A',
      guildId: '555666',
    })
    expect(thirdReplies[0]).toBe('调查员A进行侦察检定: D100=5/60 极难成功！')
    expect(capturedContexts).toHaveLength(2)

    // 5. Status command works and shows external narrator
    const statusReplies = await bot.receive('.aidice status', {
      userId: '42',
      name: '调查员A',
      guildId: '555666',
    })
    expect(statusReplies[0]).toContain('mock-ai-plugin')

    disposeNarrator()
    expect(service.getAiNarrationStatus().hasCustomNarrator).toBe(false)
  })

  it('auto-binds LuckyGemini ctx.ai service (AgyAiProviderService shape) and supports keyless local OpenAI bridge', async () => {
    // 1. Keyless loopback OpenAI Bridge (e.g. LuckyGemini OpenAIBridgeServer at http://127.0.0.1:8789/v1)
    expect(isLoopbackUrl('http://127.0.0.1:8789/v1')).toBe(true)
    expect(isLoopbackUrl('http://localhost:8789/v1')).toBe(true)
    expect(isLoopbackUrl('https://api.openai.com/v1')).toBe(false)

    let bridgeHeaders: Record<string, string> | undefined
    let bridgeBody: Record<string, unknown> | undefined
    const bridgeEngine = new RollNarrationEngine(async (_url, init) => {
      bridgeHeaders = init?.headers as Record<string, string>
      bridgeBody = JSON.parse(String(init?.body ?? '{}'))
      return new Response(
        JSON.stringify({
          choices: [{ message: { content: '通过本地 LuckyGemini Bridge 生成的旁白。' } }],
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )
    })

    const bridgeCfg = plugin.Config({}).aiNarration
    bridgeCfg.enabled = true
    bridgeCfg.providerSource = 'openai'
    bridgeCfg.apiBaseUrl = 'http://127.0.0.1:8789/v1'
    bridgeCfg.apiKey = ''
    bridgeCfg.model = ''

    expect(bridgeEngine.isBuiltinConfigured(bridgeCfg)).toBe(true)
    const bridgeRes = await bridgeEngine.preview(
      { originalText: '调查员掷出了 1d100=42' },
      bridgeCfg,
    )
    expect(bridgeRes.finalText).toBe('调查员掷出了 1d100=42\n通过本地 LuckyGemini Bridge 生成的旁白。')
    expect(bridgeHeaders?.Authorization).toBeUndefined()
    expect(bridgeBody?.model).toBeUndefined()

    // 2. Native Cordis `ctx.ai` provider mimicking LuckyGemini's AgyAiProviderService
    const aiCalls: Array<{ input: string | LLBotAiChatMessage[]; options?: LLBotAiChatOptions }> = []
    class MockLuckyGeminiAiService extends Service implements LLBotAiProvider {
      constructor(ctx: any) {
        super(ctx, 'ai')
      }
      defaultName() {
        return 'agy-cli'
      }
      list() {
        return [
          {
            name: 'agy-cli',
            models: ['gemini-2.5-flash', 'gemini-2.5-pro'],
            model: 'gemini-2.5-flash',
            proxy: false,
          },
        ]
      }
      get(name?: string) {
        if (name && name !== 'agy-cli') return undefined
        return this.list()[0]
      }
      async chat(input: string | LLBotAiChatMessage[], options?: LLBotAiChatOptions) {
        aiCalls.push({ input, options })
        return {
          text: '来自 LuckyGemini 的克苏鲁低语：门扉背后的阴影似乎也在注视着你。',
          ai: options?.ai || 'agy-cli',
          model: options?.model || 'gemini-2.5-flash',
          finishReason: 'stop',
        }
      }
    }

    app = await createTestApp()
    const bot = app.bot({
      platform: 'ntqq',
      selfId: '300002',
      features: ['message.plain'],
    })

    // Register LuckyGemini-compatible `ctx.ai` service alongside LuckySealDice
    app.ctx.plugin(MockLuckyGeminiAiService as any)

    const cfg = plugin.Config({})
    cfg.autoStart = false
    cfg.aiNarration.enabled = true
    cfg.aiNarration.providerSource = 'auto'
    cfg.aiNarration.aiModel = { ai: 'agy-cli', model: 'gemini-2.5-pro' }
    cfg.aiNarration.apiKey = '' // No API key needed when using LuckyGemini ctx.ai!

    app.ctx.plugin(plugin, cfg)
    await new Promise((r) => setTimeout(r, 120))

    const service = app.ctx.sealdice
    const status = service.getAiNarrationStatus()
    expect(status.isLlbotAiAvailable).toBe(true)
    expect(status.llbotAiServices[0].name).toBe('agy-cli')

    const statusReply = await bot.receive('.aidice status', {
      userId: '77',
      name: '侦探',
      guildId: '666777',
    })
    expect(statusReply[0]).toContain('LLBot AI 服务 (agy-cli / gemini-2.5-pro)')

    const previewRes = await service.previewRollNarration({
      triggerCommand: '.sc 1/1d10',
      originalText: '侦探进行理智检定: D100=88/65 失败，理智损失 6 点 (65 -> 59)',
      commandInfo: { cmd: 'sc', rule: 'coc7', items: [{ outcome: 88, sanOld: 65, sanNew: 59 }] },
    })

    expect(previewRes.usedNarrator).toBe('llbot-ai:agy-cli/gemini-2.5-pro')
    expect(previewRes.finalText).toContain('D100=88/65 失败，理智损失 6 点 (65 -> 59)')
    expect(previewRes.finalText).toContain('来自 LuckyGemini 的克苏鲁低语')
    expect(aiCalls).toHaveLength(1)
    expect(aiCalls[0].options?.ai).toBe('agy-cli')
    expect(aiCalls[0].options?.model).toBe('gemini-2.5-pro')
    expect(Array.isArray(aiCalls[0].input)).toBe(true)
  })

  it('syncs LuckyGemini persona, style, lorebook, per-group workspace override, and runtime ctx.ai persona hook', async () => {
    const tmpInstance = await mkdtemp(path.join(os.tmpdir(), 'lsd-lg-persona-'))
    try {
      const sealdiceShared = path.join(
        tmpInstance,
        'plugin-data',
        'luckylillia-plugin-sealdice',
        'shared',
      )
      const lgShared = path.join(
        tmpInstance,
        'plugin-data',
        'luckylillia-plugin-lucky-gemini',
        'shared',
      )
      await mkdir(sealdiceShared, { recursive: true })
      await mkdir(path.join(lgShared, 'workspaces'), { recursive: true })
      await mkdir(path.join(lgShared, 'personas'), { recursive: true })

      // Write a SillyTavern V2 preset for group workspace override testing
      await writeFile(
        path.join(lgShared, 'personas', 'arkham-kp.json'),
        JSON.stringify({
          spec: 'chara_card_v2',
          data: {
            name: '阿卡姆守秘人',
            description: '在{{group}}里主持跑团的老练守秘人',
            personality: '沉稳克制、略带神秘感',
            system_prompt: '绝不打破第四面墙',
            post_history_instructions: '保持简短悬疑收尾',
            mes_example: '<START>\n{{user}}: 门后面有什么？\n{{char}}: 只有潮湿的海风与缓慢滴落的水声。',
          },
        }),
        'utf8',
      )

      // Write instance plugins.json mimicking real LuckyGemini config
      await writeFile(
        path.join(tmpInstance, 'plugins.json'),
        JSON.stringify({
          version: 1,
          entries: [
            {
              id: 'lg-1',
              name: 'luckylillia-plugin-lucky-gemini',
              config: {
                persona: {
                  name: '白鸟奈久留',
                  aliases: ['奈久留', 'Nakuru'],
                  description: '{{char}}是活跃在{{group}}里的银白长发独立歌姬，喜欢甜品、水母和跑 TRPG。',
                  personality: '软萌松弛又细心温柔',
                  scenario: '正端着海盐拿铁陪大家看骰子',
                  systemPrompt: '直接以{{char}}本人身份自然打字发言，禁止使用【心理旁白】。',
                  postHistoryInstructions: '自然点缀口癖（的说、desu~），不要每句堆砌。',
                  exampleDialogues: [
                    {
                      user: '今天好累啊',
                      assistant: '唔……辛苦啦的说~||先吃块提拉米苏回回血 desu~',
                    },
                  ],
                },
                style: {
                  name: '软糯松弛风',
                  tone: '轻快软糯、松弛自然',
                  verbosity: 'balanced',
                  maxCharsHint: 130,
                  catchphrases: ['唔……', '的说', 'desu~'],
                  avoidPhrases: ['作为一名AI'],
                  formattingRules: '短句为主，不要 Markdown 标题。',
                  antiAiCliché: true,
                  multiBubbleDelimiter: '||',
                },
                lorebook: {
                  caseSensitive: false,
                  inlineEntries: [
                    {
                      comment: 'KarlAurora',
                      keys: ['Karl Aurora', '叶月歌'],
                      content: '叶月歌是群里常驻的老熟人 KP。',
                      order: 100,
                      enabled: true,
                    },
                  ],
                },
              },
            },
          ],
        }),
        'utf8',
      )

      // Write persisted per-group workspace override for group:99999
      await writeFile(
        path.join(lgShared, 'workspaces', 'groups.json'),
        JSON.stringify({
          version: 1,
          groups: {
            'group:99999': {
              scopeId: 'group:99999',
              presetId: 'arkham-kp',
              stylePresetId: 'witty',
            },
          },
        }),
        'utf8',
      )

      const bridge = new LuckyGeminiPersonaBridge()
      bridge.configurePaths({ sealdiceStorageDir: sealdiceShared })

      const cfg = plugin.Config({}).aiNarration
      cfg.enabled = true
      cfg.personaSource = 'auto'

      // 1. Default group resolves 白鸟奈久留 + lorebook match + normalized examples (no raw ||)
      const resolvedDefault = await bridge.resolve(
        {
          targetType: 'group',
          groupId: '595858270',
          groupName: '羟基鸽子2号养殖场',
          userId: '1872581107',
          userName: '叶月歌',
          scanMessages: ['叶月歌', '.ra 幸运50'],
        },
        cfg,
      )
      expect(resolvedDefault).not.toBeNull()
      expect(resolvedDefault?.source).toBe('lucky-gemini-files')
      expect(resolvedDefault?.personaName).toBe('白鸟奈久留')
      expect(resolvedDefault?.styleName).toBe('软糯松弛风')
      expect(resolvedDefault?.systemPrompt).toContain('# 角色设定 (白鸟奈久留)')
      expect(resolvedDefault?.systemPrompt).toContain('羟基鸽子2号养殖场')
      expect(resolvedDefault?.systemPrompt).toContain('叶月歌是群里常驻的老熟人 KP')
      expect(resolvedDefault?.systemPrompt).not.toContain('||')
      expect(resolvedDefault?.postHistoryInstructions).toContain('自然点缀口癖')
      expect(resolvedDefault?.hasGroupOverride).toBe(false)

      // 2. Per-group workspace override resolves SillyTavern V2 preset `arkham-kp` + `witty` style
      const resolvedOverride = await bridge.resolve(
        {
          targetType: 'group',
          groupId: '99999',
          groupName: '克苏鲁秘密团',
          userId: '42',
          userName: '调查员',
          scanMessages: ['.ra 侦察'],
        },
        cfg,
      )
      expect(resolvedOverride?.personaName).toBe('阿卡姆守秘人')
      expect(resolvedOverride?.styleName).toBe('毒舌吐槽风')
      expect(resolvedOverride?.hasGroupOverride).toBe(true)
      expect(resolvedOverride?.systemPrompt).toContain('克苏鲁秘密团')

      // 3. Narration engine injects LuckyGemini persona without overriding identity and strips || / name prefix
      let sentMessages: LLBotAiChatMessage[] = []
      const engine = new RollNarrationEngine(fetch, bridge)
      engine.attachAiProvider({
        defaultName: () => 'agy-cli',
        list: () => [{ name: 'agy-cli', models: ['gemini-4-neon-high'], model: 'gemini-4-neon-high' }],
        get: () => ({ name: 'agy-cli', models: ['gemini-4-neon-high'], model: 'gemini-4-neon-high' }),
        async chat(input) {
          sentMessages = Array.isArray(input) ? input : [{ role: 'user', content: input }]
          return {
            text: '白鸟奈久留：唔哇，6/50 极难成功也太欧了的说~||今天运气这么好，不来块提拉米苏庆祝一下吗 desu~',
            ai: 'agy-cli',
            model: 'gemini-4-neon-high',
          }
        },
      })

      const outcome = await engine.narrate(
        {
          botSid: 'ntqq:1',
          platform: 'ntqq',
          targetType: 'group',
          targetId: '595858270',
          groupId: '595858270',
          groupName: '羟基鸽子2号养殖场',
          userId: '1872581107',
          playerName: '叶月歌',
          triggerCommand: '.ra 幸运50',
          originalText: '<叶月歌>的"幸运50"检定结果为: D100=6/50 极难成功',
          mode: 'append',
          commandKind: 'check',
          isHiddenRoll: false,
          recentMessages: [],
        },
        cfg,
      )

      expect(outcome.personaName).toBe('白鸟奈久留')
      expect(outcome.personaSource).toBe('lucky-gemini-files')
      expect(sentMessages[0].content).toContain('# 角色设定 (白鸟奈久留)')
      expect(sentMessages[0].content).not.toContain('TRPG 跑团骰娘与旁白助手')
      expect(sentMessages[1].content).toContain('角色补充注意：自然点缀口癖')
      expect(outcome.finalText).toContain('<叶月歌>的"幸运50"检定结果为: D100=6/50 极难成功')
      expect(outcome.finalText).not.toContain('||')
      expect(outcome.finalText).not.toContain('白鸟奈久留：')
      expect(outcome.finalText).toContain('唔哇，6/50 极难成功也太欧了的说~')

      // 4. Runtime `ctx.ai.resolvePersonaContext` takes priority over disk files
      bridge.attachAiProvider({
        list: () => [],
        get: () => undefined,
        chat: async () => ({ text: '', ai: 'agy-cli', model: 'm' }),
        resolvePersonaContext: async () => ({
          source: 'lucky-gemini-runtime',
          personaName: '实时热更人设',
          styleName: '实时风格',
          systemPrompt: '# 角色设定 (实时热更人设)',
        }),
      })
      const runtimeResolved = await bridge.resolve(
        {
          targetType: 'group',
          groupId: '595858270',
          groupName: '测试群',
          userId: '1',
          userName: 'A',
        },
        cfg,
      )
      expect(runtimeResolved?.source).toBe('lucky-gemini-runtime')
      expect(runtimeResolved?.personaName).toBe('实时热更人设')

      // 5. `personaSource = 'custom'` disables LuckyGemini persona sync cleanly
      cfg.personaSource = 'custom'
      const skipped = await bridge.resolve(
        {
          targetType: 'group',
          groupId: '595858270',
          groupName: '测试群',
          userId: '1',
          userName: 'A',
        },
        cfg,
      )
      expect(skipped).toBeNull()
      expect(cleanModelOutput('角色：第一句||第二句', { multiBubbleDelimiter: '||', personaName: '角色' })).toBe(
        '第一句\n第二句',
      )
    } finally {
      await rm(tmpInstance, { recursive: true, force: true })
    }
  })

  it('guards against macro $ replacement patterns, empty separators, chara_card_v3, and corrupt state files', async () => {
    // 1. `$&` / `$$` inside char/user/group names must be substituted literally
    const expanded = expandLuckyGeminiMacros('{{char}} 对 {{user}} 在 {{group}} 说', {
      charName: 'A$&B',
      userName: 'C$$D',
      groupName: '$1群',
    })
    expect(expanded).toBe('A$&B 对 C$$D 在 $1群 说')

    // 2. Empty separator `""` must be honored instead of falling back to `\n`
    const composed = composeFinalRollText('1d100=42', '（不错）', 'append', '', false)
    expect(composed.finalText).toBe('1d100=42（不错）')

    // 3. SillyTavern chara_card_v3 with multi-line mes_example
    const v3 = normalizeLuckyGeminiPreset(
      {
        spec: 'chara_card_v3',
        data: {
          name: '星界骰娘',
          mes_example: '<START>\n{{user}}: 掷骰\n第一行补充\n{{char}}: 好呀\n第二行补充',
        },
      },
      'star-dice',
    )
    expect(v3?.persona.name).toBe('星界骰娘')
    expect(v3?.persona.exampleDialogues).toEqual([
      { user: '掷骰\n第一行补充', assistant: '好呀\n第二行补充' },
    ])

    // 4. Corrupt state file enters read-only mode instead of overwriting user data
    const tmpDir = await mkdtemp(path.join(os.tmpdir(), 'lsd-corrupt-state-'))
    try {
      const statePath = path.join(tmpDir, 'ai-narration-state.json')
      await writeFile(statePath, '{corrupted json', 'utf8')
      const store = new AiNarrationStateStore()
      await store.init(tmpDir)
      expect(store.isReadOnlyMode).toBe(true)
      await store.setGroupOverride('12345', { isEnabled: true })
      expect(await readFile(statePath, 'utf8')).toBe('{corrupted json')
    } finally {
      await rm(tmpDir, { recursive: true, force: true })
    }
  })
})
