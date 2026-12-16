import path from 'node:path'
import { h, internalOf, type Bot, type Context, type SendOptions } from '@luckylillia-dev/plugin-sdk'
import type { ChatContextStore } from '../ai/context-store.js'
import type { RollNarrationEngine } from '../ai/narrator.js'
import {
  applyNarratedTextToWireElements,
  detectRollReply,
  type DetectedRollReply,
} from '../ai/roll-detector.js'
import type { AiNarrationStateStore, EffectiveNarrationPolicy } from '../ai/state-store.js'
import type { Config } from '../config.js'
import {
  normalizeMediaSrc,
  parseSealTextToWireElements,
  wireElementsToSatori,
} from '../protocol/elements.js'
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
import { MS_PER_SECOND } from '../utils/constants.js'
import { formatErrorMessage } from '../utils/error.js'

const DEFAULT_FILE_MIME = 'application/octet-stream'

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

/** AI narration collaborators passed into outbound `action.sendMessage` handling. */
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

function buildSendOptions(
  referrers: ReferrerStore,
  botSid: string,
  referrerKey: string | undefined,
  quoteId?: string,
): SendOptions {
  const sendOptions: SendOptions = {}
  if (quoteId) sendOptions.quote = quoteId
  const referrer = referrers.get(referrerKey, botSid)
  if (referrer !== undefined) sendOptions.referrer = referrer
  return sendOptions
}

function extractMessageIds(sentMessages: unknown): string[] {
  if (!Array.isArray(sentMessages)) return []
  return sentMessages
    .map((sentMessage: { id?: unknown }) => String(sentMessage?.id ?? ''))
    .filter(Boolean)
}

function buildRollNarrationContext(
  params: SendMessageActionParams,
  platform: string,
  detected: DetectedRollReply,
  policy: EffectiveNarrationPolicy,
): RollNarrationContext {
  return {
    botSid: params.botSid,
    platform,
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
}

async function maybeApplyAiNarration(
  params: SendMessageActionParams,
  bot: Bot,
  wireElements: WireElement[],
  narrationDeps: ActionHandlerAiOptions | undefined,
  log: ReturnType<Context['logger']>,
): Promise<{ wireElements: WireElement[]; finalText?: string }> {
  if (!narrationDeps || wireElements.length === 0) {
    return { wireElements }
  }

  const aiConfig = narrationDeps.getConfig().aiNarration
  const trigger = narrationDeps.contextStore.peekTrigger(
    params.botSid,
    params.targetType,
    params.targetId,
    params.referrerKey,
  )
  const detected = detectRollReply(params, wireElements, trigger)
  if (!detected) return { wireElements }

  const policy = narrationDeps.stateStore.resolvePolicy(
    params.targetType,
    detected.groupId,
    aiConfig,
  )
  if (!policy.isEnabled) return { wireElements }

  const startedAtMs = Date.now()
  const narrationContext = buildRollNarrationContext(params, bot.platform, detected, policy)
  const outcome = await narrationDeps.engine.narrate(narrationContext, aiConfig, log)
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

function registerBotAction<P extends { botSid: string }, R>(
  rpc: LoopbackRpcServer,
  method: string,
  requireBot: (botSid: string) => Bot,
  handler: (bot: Bot, params: P) => Promise<R> | R,
): () => void {
  return rpc.handle<P, R>(method, (params) => handler(requireBot(params.botSid), params))
}

function createSendMessageHandler(
  referrers: ReferrerStore,
  narrationDeps: ActionHandlerAiOptions | undefined,
  log: ReturnType<Context['logger']>,
) {
  return async (
    bot: Bot,
    params: SendMessageActionParams,
  ): Promise<{ messageIds: string[]; finalText?: string }> => {
    const initialElements =
      params.elements && params.elements.length > 0
        ? params.elements
        : parseSealTextToWireElements(params.text ?? '')

    const { wireElements, finalText } = await maybeApplyAiNarration(
      params,
      bot,
      initialElements,
      narrationDeps,
      log,
    )

    const { nodes, quoteId: inlineQuoteId } = wireElementsToSatori(wireElements)
    if (nodes.length === 0) {
      return { messageIds: [] }
    }

    const sendOptions = buildSendOptions(
      referrers,
      params.botSid,
      params.referrerKey,
      params.quoteId || inlineQuoteId,
    )

    let sentMessages: unknown
    if (params.targetType === 'private' && !params.channelId && bot.sendPrivateMessage) {
      sentMessages = await bot.sendPrivateMessage(params.targetId, nodes, sendOptions)
    } else {
      const channelId = resolveTargetChannelId(params.targetType, params.targetId, params.channelId)
      sentMessages = await bot.sendMessage(channelId, nodes, sendOptions)
    }

    return {
      messageIds: extractMessageIds(sentMessages),
      ...(finalText ? { finalText } : {}),
    }
  }
}

function createSendForwardHandler(
  referrers: ReferrerStore,
  log: ReturnType<Context['logger']>,
) {
  return async (
    bot: Bot,
    params: SendForwardActionParams,
  ): Promise<{ isOk: boolean; messageIds?: string[] }> => {
    const channelId = resolveTargetChannelId(params.targetType, params.targetId)
    const sendOptions = buildSendOptions(referrers, params.botSid, params.referrerKey)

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

function createSendFileHandler(referrers: ReferrerStore) {
  return async (bot: Bot, params: SendFileActionParams): Promise<{ isOk: boolean }> => {
    const channelId = resolveTargetChannelId(params.targetType, params.targetId)
    const sendOptions = buildSendOptions(referrers, params.botSid, params.referrerKey)
    const fileSrc = normalizeMediaSrc({ file: params.path }, DEFAULT_FILE_MIME) ?? params.path
    const title = params.filename || path.basename(params.path)
    await bot.sendMessage(channelId, [h.file(fileSrc, { title })], sendOptions)
    return { isOk: true }
  }
}

function registerGroupManagementHandlers(
  rpc: LoopbackRpcServer,
  requireBot: (botSid: string) => Bot,
  log: ReturnType<Context['logger']>,
): Array<() => void> {
  return [
    registerBotAction<SetGroupCardActionParams, { isOk: boolean }>(
      rpc,
      RPC_ACTION.SET_GROUP_CARD,
      requireBot,
      (bot, params) =>
        invokeGroupAdminAction(
          bot,
          params.botSid,
          'setGroupCard',
          (groups) => groups.setMemberCard?.(params.groupId, params.userId, params.cardName),
          (internal) =>
            typeof internal.setGroupCard === 'function'
              ? internal.setGroupCard(params.groupId, params.userId, params.cardName)
              : undefined,
          log,
        ),
    ),

    registerBotAction<GroupActionParams, { isOk: boolean }>(
      rpc,
      RPC_ACTION.QUIT_GROUP,
      requireBot,
      (bot, params) =>
        invokeGroupAdminAction(
          bot,
          params.botSid,
          'quitGroup',
          (groups) => groups.quit?.(params.groupId),
          (internal) =>
            typeof internal.quitGroup === 'function'
              ? internal.quitGroup(params.groupId)
              : undefined,
          log,
        ),
    ),

    registerBotAction<MemberBanActionParams, { isOk: boolean }>(
      rpc,
      RPC_ACTION.MEMBER_BAN,
      requireBot,
      async (bot, params) => {
        if (!bot.muteGuildMember) return { isOk: false }
        await bot.muteGuildMember(
          params.groupId,
          params.userId,
          Math.max(0, params.durationSec) * MS_PER_SECOND,
        )
        return { isOk: true }
      },
    ),

    registerBotAction<MemberKickActionParams, { isOk: boolean }>(
      rpc,
      RPC_ACTION.MEMBER_KICK,
      requireBot,
      async (bot, params) => {
        if (!bot.kickGuildMember) return { isOk: false }
        await bot.kickGuildMember(params.groupId, params.userId)
        return { isOk: true }
      },
    ),

    registerBotAction<GroupActionParams, GroupInfoResult>(
      rpc,
      RPC_ACTION.GET_GROUP_INFO,
      requireBot,
      async (bot, params) => {
        if (bot.getGuild) {
          try {
            const guild = await bot.getGuild(params.groupId)
            return { groupId: params.groupId, groupName: guild?.name ?? '' }
          } catch (err) {
            log.debug(`getGuild(${params.groupId}) failed: ${formatErrorMessage(err)}`)
          }
        }
        return { groupId: params.groupId, groupName: '' }
      },
    ),
  ]
}

function registerMessageMutationHandlers(
  rpc: LoopbackRpcServer,
  requireBot: (botSid: string) => Bot,
): Array<() => void> {
  return [
    registerBotAction<RecallMessageActionParams, { isOk: boolean }>(
      rpc,
      RPC_ACTION.RECALL_MESSAGE,
      requireBot,
      async (bot, params) => {
        if (!bot.deleteMessage) return { isOk: false }
        await bot.deleteMessage(params.channelId, params.messageId)
        return { isOk: true }
      },
    ),

    registerBotAction<EditMessageActionParams, { isOk: boolean }>(
      rpc,
      RPC_ACTION.EDIT_MESSAGE,
      requireBot,
      async (bot, params) => {
        const editFn = (bot as any).editMessage
        if (typeof editFn !== 'function') return { isOk: false }
        await editFn.call(bot, params.channelId, params.messageId, [h.text(params.text)])
        return { isOk: true }
      },
    ),
  ]
}

/**
 * Registers all outbound Core -> Host JSON-RPC `action.*` handlers on the loopback RPC server.
 */
export function registerActionHandlers(
  ctx: Context,
  rpc: LoopbackRpcServer,
  referrers: ReferrerStore,
  narrationDeps?: ActionHandlerAiOptions,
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
    registerBotAction(
      rpc,
      RPC_ACTION.SEND_MESSAGE,
      requireBot,
      createSendMessageHandler(referrers, narrationDeps, log),
    ),
    registerBotAction(
      rpc,
      RPC_ACTION.SEND_FORWARD,
      requireBot,
      createSendForwardHandler(referrers, log),
    ),
    registerBotAction(rpc, RPC_ACTION.SEND_FILE, requireBot, createSendFileHandler(referrers)),
    ...registerGroupManagementHandlers(rpc, requireBot, log),
    ...registerMessageMutationHandlers(rpc, requireBot),
  ]
}
