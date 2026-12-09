import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { h, internalOf, type Bot, type Context, type SendOptions } from '@luckylillia-dev/plugin-sdk'
import { parseSealTextToWireElements, wireElementsToSatori } from '../protocol/elements.js'
import type { ReferrerStore } from '../protocol/referrer-store.js'
import { RpcError, type LoopbackRpcServer } from '../protocol/rpc-server.js'
import type {
  EditMessageActionParams,
  GroupActionParams,
  GroupInfoResult,
  MemberBanActionParams,
  MemberKickActionParams,
  RecallMessageActionParams,
  SendFileActionParams,
  SendForwardActionParams,
  SendMessageActionParams,
  SetGroupCardActionParams,
} from '../types.js'

function resolveTargetChannelId(
  bot: Bot,
  targetType: 'group' | 'private',
  targetId: string,
  explicitChannelId?: string,
): string {
  if (explicitChannelId) return explicitChannelId
  if (targetType === 'private') {
    if (targetId.startsWith('private:')) return targetId
    return `private:${targetId}`
  }
  return targetId
}

export function registerActionHandlers(
  ctx: Context,
  rpc: LoopbackRpcServer,
  referrers: ReferrerStore,
): Array<() => void> {
  const log = ctx.logger('sealdice:action')

  const requireBot = (botSid: string): Bot => {
    const bot = ctx.bots.get(botSid)
    if (!bot) {
      throw new RpcError(-32004, `Bot not found: ${botSid}`)
    }
    return bot
  }

  const disposers: Array<() => void> = []

  disposers.push(
    rpc.handle<SendMessageActionParams, { messageIds: string[] }>(
      'action.sendMessage',
      async (params) => {
        const bot = requireBot(params.botSid)
        const wireElements =
          params.elements && params.elements.length > 0
            ? params.elements
            : parseSealTextToWireElements(params.text ?? '')
        const { nodes, quoteId: inlineQuoteId } = wireElementsToSatori(wireElements)

        if (nodes.length === 0) {
          return { messageIds: [] }
        }

        const referrer = referrers.get(params.referrerKey, params.botSid)
        const sendOpts: SendOptions = {}
        const quote = params.quoteId || inlineQuoteId
        if (quote) sendOpts.quote = quote
        if (referrer !== undefined) sendOpts.referrer = referrer

        let sent
        if (params.targetType === 'private' && !params.channelId && bot.sendPrivateMessage) {
          sent = await bot.sendPrivateMessage(params.targetId, nodes, sendOpts)
        } else {
          const channelId = resolveTargetChannelId(
            bot,
            params.targetType,
            params.targetId,
            params.channelId,
          )
          sent = await bot.sendMessage(channelId, nodes, sendOpts)
        }

        const messageIds = Array.isArray(sent)
          ? sent.map((m: any) => String(m?.id ?? '')).filter(Boolean)
          : []
        return { messageIds }
      },
    ),
  )

  disposers.push(
    rpc.handle<SendForwardActionParams, { ok: boolean; messageIds?: string[] }>(
      'action.sendForward',
      async (params) => {
        const bot = requireBot(params.botSid)
        const channelId = resolveTargetChannelId(bot, params.targetType, params.targetId)
        const referrer = referrers.get(params.referrerKey, params.botSid)
        const sendOpts: SendOptions = referrer !== undefined ? { referrer } : {}

        const nodeElements = params.nodes.map((node) => {
          const { nodes: bodyNodes } = wireElementsToSatori(
            parseSealTextToWireElements(node.content),
          )
          return h(
            'message',
            {},
            [
              h('author', { id: node.uin, name: node.name }),
              ...(bodyNodes.length > 0 ? bodyNodes : [h.text(node.content)]),
            ],
          )
        })

        try {
          const sent = await bot.sendMessage(channelId, [h('message', { forward: true }, nodeElements)], sendOpts)
          const messageIds = Array.isArray(sent)
            ? sent.map((m: any) => String(m?.id ?? '')).filter(Boolean)
            : []
          return { ok: true, messageIds }
        } catch (err) {
          log.warn(`sendForward failed on ${params.botSid}, falling back to plain text: ${String(err)}`)
          const merged = params.nodes.map((n) => `[${n.name}] ${n.content}`).join('\n')
          const sent = await bot.sendMessage(channelId, [h.text(merged)], sendOpts)
          const messageIds = Array.isArray(sent)
            ? sent.map((m: any) => String(m?.id ?? '')).filter(Boolean)
            : []
          return { ok: true, messageIds }
        }
      },
    ),
  )

  disposers.push(
    rpc.handle<SendFileActionParams, { ok: boolean }>('action.sendFile', async (params) => {
      const bot = requireBot(params.botSid)
      const channelId = resolveTargetChannelId(bot, params.targetType, params.targetId)
      const referrer = referrers.get(params.referrerKey, params.botSid)
      const src = /^(https?|file|data):\/\//i.test(params.path)
        ? params.path
        : pathToFileURL(params.path).href
      const title = params.filename || path.basename(params.path)
      await bot.sendMessage(
        channelId,
        [h.file(src, { title })],
        referrer !== undefined ? { referrer } : undefined,
      )
      return { ok: true }
    }),
  )

  disposers.push(
    rpc.handle<SetGroupCardActionParams, { ok: boolean }>('action.setGroupCard', async (params) => {
      const bot = requireBot(params.botSid)
      const ntqq = internalOf(bot, 'ntqq') as any
      if (ntqq?.groups?.setMemberCard) {
        await ntqq.groups.setMemberCard(params.groupId, params.userId, params.cardName)
        return { ok: true }
      }
      if (typeof (bot as any).internal?.setGroupCard === 'function') {
        await (bot as any).internal.setGroupCard(params.groupId, params.userId, params.cardName)
        return { ok: true }
      }
      log.debug(`setGroupCard is not supported on ${params.botSid}`)
      return { ok: false }
    }),
  )

  disposers.push(
    rpc.handle<GroupActionParams, { ok: boolean }>('action.quitGroup', async (params) => {
      const bot = requireBot(params.botSid)
      const ntqq = internalOf(bot, 'ntqq') as any
      if (ntqq?.groups?.quit) {
        await ntqq.groups.quit(params.groupId)
        return { ok: true }
      }
      if (typeof (bot as any).internal?.quitGroup === 'function') {
        await (bot as any).internal.quitGroup(params.groupId)
        return { ok: true }
      }
      log.debug(`quitGroup is not supported on ${params.botSid}`)
      return { ok: false }
    }),
  )

  disposers.push(
    rpc.handle<MemberBanActionParams, { ok: boolean }>('action.memberBan', async (params) => {
      const bot = requireBot(params.botSid)
      if (!bot.muteGuildMember) return { ok: false }
      await bot.muteGuildMember(params.groupId, params.userId, Math.max(0, params.durationSec) * 1000)
      return { ok: true }
    }),
  )

  disposers.push(
    rpc.handle<MemberKickActionParams, { ok: boolean }>('action.memberKick', async (params) => {
      const bot = requireBot(params.botSid)
      if (!bot.kickGuildMember) return { ok: false }
      await bot.kickGuildMember(params.groupId, params.userId)
      return { ok: true }
    }),
  )

  disposers.push(
    rpc.handle<RecallMessageActionParams, { ok: boolean }>('action.recallMessage', async (params) => {
      const bot = requireBot(params.botSid)
      if (!bot.deleteMessage) return { ok: false }
      await bot.deleteMessage(params.channelId, params.messageId)
      return { ok: true }
    }),
  )

  disposers.push(
    rpc.handle<EditMessageActionParams, { ok: boolean }>('action.editMessage', async (params) => {
      const bot = requireBot(params.botSid)
      const editFn = (bot as any).editMessage
      if (typeof editFn !== 'function') return { ok: false }
      await editFn.call(bot, params.channelId, params.messageId, [h.text(params.text)])
      return { ok: true }
    }),
  )

  disposers.push(
    rpc.handle<GroupActionParams, GroupInfoResult>('action.getGroupInfo', async (params) => {
      const bot = requireBot(params.botSid)
      if (bot.getGuild) {
        try {
          const guild = await bot.getGuild(params.groupId)
          return {
            groupId: params.groupId,
            groupName: guild?.name ?? '',
          }
        } catch (err) {
          log.debug(`getGuild(${params.groupId}) failed: ${String(err)}`)
        }
      }
      return { groupId: params.groupId, groupName: '' }
    }),
  )

  return disposers
}
