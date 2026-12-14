import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { h, internalOf, type Bot, type Context, type SendOptions } from '@luckylillia-dev/plugin-sdk'
import type { ChatContextStore } from '../ai/context-store.js'
import type { RollNarrationEngine } from '../ai/narrator.js'
import { applyNarratedTextToWireElements, detectRollReply } from '../ai/roll-detector.js'
import type { AiNarrationStateStore } from '../ai/state-store.js'
import type { Config } from '../config.js'
import { parseSealTextToWireElements, wireElementsToSatori } from '../protocol/elements.js'
import type { ReferrerStore } from '../protocol/referrer-store.js'
import { RPC_ERROR_CODE, RpcError, type LoopbackRpcServer } from '../protocol/rpc-server.js'
import type {
  EditMessageActionParams,
  GroupActionParams,
  GroupInfoResult,
  MemberBanActionParams,
  MemberKickActionParams,
  RecallMessageActionParams,
  RollNarrationContext,
  SendFileActionParams,
  SendForwardActionParams,
  SendMessageActionParams,
  SetGroupCardActionParams,
  WireElement,
} from '../types.js'
import { formatErrorMessage } from '../utils/error.js'

const MS_PER_SECOND = 1_000
// Allow standard http(s)://, file://, and RFC 2397 data:<mime>;base64,... URIs directly.
const FILE_URI_RE = /^(?:https?|file):\/\/|^data:/i

const RPC_ACTION = {
  SEND_MESSAGE: 'action.sendMessage',
  SEND_FORWARD: 'action.sendForward',
  SEND_FILE: 'action.sendFile',
  SET_GROUP_CARD: 'action.setGroupCard',
  QUIT_GROUP: 'action.quitGroup',
  MEMBER_BAN: 'action.memberBan',
  MEMBER_KICK: 'action.memberKick',
  RECALL_MESSAGE: 'action.recallMessage',
  EDIT_MESSAGE: 'action.editMessage',
  GET_GROUP_INFO: 'action.getGroupInfo',
} as const

export interface ActionHandlerAiOptions {
  getConfig: () => Config
  contextStore: ChatContextStore
  stateStore: AiNarrationStateStore
  engine: RollNarrationEngine
}

function resolveTargetChannelId(
  targetType: 'group' | 'private',
  targetId: string,
  explicitChannelId?: string,
): string {
  if (explicitChannelId) return explicitChannelId
  if (targetType === 'private') {
    return targetId.startsWith('private:') ? targetId : `private:${targetId}`
  }
  return targetId
}

function extractMessageIds(sentMessages: unknown): string[] {
  if (!Array.isArray(sentMessages)) return []
  return sentMessages.map((msg: any) => String(msg?.id ?? '')).filter(Boolean)
}

async function maybeApplyAiNarration(
  params: SendMessageActionParams,
  bot: Bot,
  wireElements: WireElement[],
  ai: ActionHandlerAiOptions | undefined,
  log: ReturnType<Context['logger']>,
): Promise<{ wireElements: WireElement[]; finalText?: string }> {
  if (!ai || wireElements.length === 0) {
    return { wireElements }
  }

  const aiConfig = ai.getConfig().aiNarration
  const trigger = ai.contextStore.peekTrigger(
    params.botSid,
    params.targetType,
    params.targetId,
    params.referrerKey,
  )
  const detected = detectRollReply(params, wireElements, trigger)
  if (!detected) {
    return { wireElements }
  }

  const policy = ai.stateStore.resolvePolicy(params.targetType, detected.groupId, aiConfig)
  if (!policy.isEnabled) {
    return { wireElements }
  }

  const startedAtMs = Date.now()
  const narrationContext: RollNarrationContext = {
    botSid: params.botSid,
    platform: bot.platform,
    targetType: params.targetType,
    targetId: params.targetId,
    groupId: detected.groupId,
    groupName: detected.groupName,
    userId: detected.userId,
    playerName: detected.playerName,
    triggerCommand: detected.triggerCommand,
    originalText: detected.originalText,
    mode: policy.mode,
    ...(policy.stylePrompt ? { stylePrompt: policy.stylePrompt } : {}),
    commandKind: detected.commandKind,
    ...(detected.commandInfo ? { commandInfo: detected.commandInfo } : {}),
    ...(detected.ruleSystem ? { ruleSystem: detected.ruleSystem } : {}),
    isHiddenRoll: detected.isHiddenRoll,
    recentMessages: detected.recentMessages,
  }

  const outcome = await ai.engine.narrate(narrationContext, aiConfig, log)
  const elapsedMs = Date.now() - startedAtMs
  if (outcome.finalText && outcome.finalText !== detected.originalText) {
    log.info(
      `AI roll narration applied via ${outcome.usedNarrator} (${policy.mode}, ${elapsedMs}ms${outcome.personaName ? `, persona=${outcome.personaName}` : ''}${outcome.hasPreservedGuardTriggered ? ', guard-fallback' : ''})`,
    )
    return {
      wireElements: applyNarratedTextToWireElements(wireElements, outcome.finalText),
      finalText: outcome.finalText,
    }
  }

  if (outcome.fallbackReason) {
    log.warn(
      `AI roll narration fell back to native SealDice reply (${outcome.usedNarrator}, ${elapsedMs}ms): ${outcome.fallbackReason}`,
    )
  }
  return { wireElements }
}

async function invokeGroupAdminAction(
  bot: Bot,
  botSid: string,
  actionName: string,
  ntqqAction: (ntqqGroups: any) => Promise<void> | undefined,
  fallbackAction: (internal: any) => Promise<void> | undefined,
  log: ReturnType<Context['logger']>,
): Promise<{ isOk: boolean }> {
  const ntqq = internalOf(bot, 'ntqq') as any
  if (ntqq?.groups) {
    const promise = ntqqAction(ntqq.groups)
    if (promise) {
      await promise
      return { isOk: true }
    }
  }
  const botInternal = (bot as any).internal
  if (botInternal) {
    const promise = fallbackAction(botInternal)
    if (promise) {
      await promise
      return { isOk: true }
    }
  }
  log.debug(`${actionName} is not supported on ${botSid}`)
  return { isOk: false }
}

function createSendMessageHandler(
  requireBot: (botSid: string) => Bot,
  referrers: ReferrerStore,
  ai: ActionHandlerAiOptions | undefined,
  log: ReturnType<Context['logger']>,
) {
  return async (
    params: SendMessageActionParams,
  ): Promise<{ messageIds: string[]; finalText?: string }> => {
    const bot = requireBot(params.botSid)
    const initialElements =
      params.elements && params.elements.length > 0
        ? params.elements
        : parseSealTextToWireElements(params.text ?? '')

    const { wireElements, finalText } = await maybeApplyAiNarration(
      params,
      bot,
      initialElements,
      ai,
      log,
    )

    const { nodes, quoteId: inlineQuoteId } = wireElementsToSatori(wireElements)
    if (nodes.length === 0) {
      return { messageIds: [] }
    }

    const referrer = referrers.get(params.referrerKey, params.botSid)
    const sendOptions: SendOptions = {}
    const quoteId = params.quoteId || inlineQuoteId
    if (quoteId) sendOptions.quote = quoteId
    if (referrer !== undefined) sendOptions.referrer = referrer

    let sentMessages: unknown
    if (params.targetType === 'private' && !params.channelId && bot.sendPrivateMessage) {
      sentMessages = await bot.sendPrivateMessage(params.targetId, nodes, sendOptions)
    } else {
      const channelId = resolveTargetChannelId(
        params.targetType,
        params.targetId,
        params.channelId,
      )
      sentMessages = await bot.sendMessage(channelId, nodes, sendOptions)
    }

    return {
      messageIds: extractMessageIds(sentMessages),
      ...(finalText ? { finalText } : {}),
    }
  }
}

function createSendForwardHandler(
  requireBot: (botSid: string) => Bot,
  referrers: ReferrerStore,
  log: ReturnType<Context['logger']>,
) {
  return async (
    params: SendForwardActionParams,
  ): Promise<{ isOk: boolean; messageIds?: string[] }> => {
    const bot = requireBot(params.botSid)
    const channelId = resolveTargetChannelId(params.targetType, params.targetId)
    const referrer = referrers.get(params.referrerKey, params.botSid)
    const sendOptions: SendOptions = referrer !== undefined ? { referrer } : {}

    const nodeElements = params.nodes.map((node) => {
      const { nodes: bodyNodes } = wireElementsToSatori(parseSealTextToWireElements(node.content))
      return h('message', {}, [
        h('author', { id: node.uin, name: node.name }),
        ...(bodyNodes.length > 0 ? bodyNodes : [h.text(node.content)]),
      ])
    })

    try {
      const sentMessages = await bot.sendMessage(
        channelId,
        [h('message', { forward: true }, nodeElements)],
        sendOptions,
      )
      return { isOk: true, messageIds: extractMessageIds(sentMessages) }
    } catch (err) {
      log.warn(
        `sendForward failed on ${params.botSid}, falling back to plain text: ${formatErrorMessage(err)}`,
      )
      const mergedText = params.nodes.map((node) => `[${node.name}] ${node.content}`).join('\n')
      const sentMessages = await bot.sendMessage(channelId, [h.text(mergedText)], sendOptions)
      return { isOk: true, messageIds: extractMessageIds(sentMessages) }
    }
  }
}

function createSendFileHandler(requireBot: (botSid: string) => Bot, referrers: ReferrerStore) {
  return async (params: SendFileActionParams): Promise<{ isOk: boolean }> => {
    const bot = requireBot(params.botSid)
    const channelId = resolveTargetChannelId(params.targetType, params.targetId)
    const referrer = referrers.get(params.referrerKey, params.botSid)
    const fileSrc = FILE_URI_RE.test(params.path) ? params.path : pathToFileURL(params.path).href
    const title = params.filename || path.basename(params.path)
    await bot.sendMessage(
      channelId,
      [h.file(fileSrc, { title })],
      referrer !== undefined ? { referrer } : undefined,
    )
    return { isOk: true }
  }
}

function registerGroupAdminHandlers(
  rpc: LoopbackRpcServer,
  requireBot: (botSid: string) => Bot,
  log: ReturnType<Context['logger']>,
): Array<() => void> {
  return [
    rpc.handle<SetGroupCardActionParams, { isOk: boolean }>(
      RPC_ACTION.SET_GROUP_CARD,
      async (params) => {
        const bot = requireBot(params.botSid)
        return invokeGroupAdminAction(
          bot,
          params.botSid,
          'setGroupCard',
          (groups) =>
            groups.setMemberCard?.(params.groupId, params.userId, params.cardName),
          (internal) =>
            typeof internal.setGroupCard === 'function'
              ? internal.setGroupCard(params.groupId, params.userId, params.cardName)
              : undefined,
          log,
        )
      },
    ),

    rpc.handle<GroupActionParams, { isOk: boolean }>(RPC_ACTION.QUIT_GROUP, async (params) => {
      const bot = requireBot(params.botSid)
      return invokeGroupAdminAction(
        bot,
        params.botSid,
        'quitGroup',
        (groups) => groups.quit?.(params.groupId),
        (internal) =>
          typeof internal.quitGroup === 'function' ? internal.quitGroup(params.groupId) : undefined,
        log,
      )
    }),

    rpc.handle<MemberBanActionParams, { isOk: boolean }>(RPC_ACTION.MEMBER_BAN, async (params) => {
      const bot = requireBot(params.botSid)
      if (!bot.muteGuildMember) return { isOk: false }
      await bot.muteGuildMember(
        params.groupId,
        params.userId,
        Math.max(0, params.durationSec) * MS_PER_SECOND,
      )
      return { isOk: true }
    }),

    rpc.handle<MemberKickActionParams, { isOk: boolean }>(
      RPC_ACTION.MEMBER_KICK,
      async (params) => {
        const bot = requireBot(params.botSid)
        if (!bot.kickGuildMember) return { isOk: false }
        await bot.kickGuildMember(params.groupId, params.userId)
        return { isOk: true }
      },
    ),

    rpc.handle<RecallMessageActionParams, { isOk: boolean }>(
      RPC_ACTION.RECALL_MESSAGE,
      async (params) => {
        const bot = requireBot(params.botSid)
        if (!bot.deleteMessage) return { isOk: false }
        await bot.deleteMessage(params.channelId, params.messageId)
        return { isOk: true }
      },
    ),

    rpc.handle<EditMessageActionParams, { isOk: boolean }>(
      RPC_ACTION.EDIT_MESSAGE,
      async (params) => {
        const bot = requireBot(params.botSid)
        const editFn = (bot as any).editMessage
        if (typeof editFn !== 'function') return { isOk: false }
        await editFn.call(bot, params.channelId, params.messageId, [h.text(params.text)])
        return { isOk: true }
      },
    ),

    rpc.handle<GroupActionParams, GroupInfoResult>(RPC_ACTION.GET_GROUP_INFO, async (params) => {
      const bot = requireBot(params.botSid)
      if (bot.getGuild) {
        try {
          const guild = await bot.getGuild(params.groupId)
          return {
            groupId: params.groupId,
            groupName: guild?.name ?? '',
          }
        } catch (err) {
          log.debug(`getGuild(${params.groupId}) failed: ${formatErrorMessage(err)}`)
        }
      }
      return { groupId: params.groupId, groupName: '' }
    }),
  ]
}

/**
 * Register all outbound Core -> Host JSON-RPC `action.*` handlers on the loopback RPC server.
 */
export function registerActionHandlers(
  ctx: Context,
  rpc: LoopbackRpcServer,
  referrers: ReferrerStore,
  ai?: ActionHandlerAiOptions,
): Array<() => void> {
  const log = ctx.logger('sealdice:action')

  const requireBot = (botSid: string): Bot => {
    const bot = ctx.bots.get(botSid)
    if (!bot) {
      throw new RpcError(RPC_ERROR_CODE.BOT_NOT_FOUND, `Bot not found: ${botSid}`)
    }
    return bot
  }

  return [
    rpc.handle(RPC_ACTION.SEND_MESSAGE, createSendMessageHandler(requireBot, referrers, ai, log)),
    rpc.handle(RPC_ACTION.SEND_FORWARD, createSendForwardHandler(requireBot, referrers, log)),
    rpc.handle(RPC_ACTION.SEND_FILE, createSendFileHandler(requireBot, referrers)),
    ...registerGroupAdminHandlers(rpc, requireBot, log),
  ]
}
