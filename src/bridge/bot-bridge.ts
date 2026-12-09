import { type Bot, type Context, type Session } from '@luckylillia-dev/plugin-sdk'
import { Status } from '@satorijs/protocol'
import type { Config } from '../config.js'
import { satoriToWireElements, wireElementsToSealText } from '../protocol/elements.js'
import type { ReferrerStore } from '../protocol/referrer-store.js'
import type { LoopbackRpcServer } from '../protocol/rpc-server.js'
import type {
  BotSnapshot,
  InboundMessageParams,
  InboundMessageResult,
  InboundNoticeParams,
} from '../types.js'

export function snapshotBot(bot: Bot): BotSnapshot {
  return {
    sid: bot.sid,
    platform: bot.platform,
    selfId: bot.selfId,
    nickname: bot.user?.name || bot.selfId,
    online: bot.status === Status.ONLINE,
    features: Array.from(bot.features ?? []),
  }
}

export function collectBotSnapshots(ctx: Context): BotSnapshot[] {
  const snapshots: BotSnapshot[] = []
  for (const bot of ctx.bots) {
    snapshots.push(snapshotBot(bot))
  }
  return snapshots
}

function resolveGroupRole(session: Session): 'owner' | 'admin' | 'member' {
  const roles = session.event.member?.roles ?? []
  for (const role of roles) {
    const id = String(role?.id ?? role?.name ?? '').toLowerCase()
    if (id === 'owner' || id === 'group_owner') return 'owner'
    if (id === 'admin' || id === 'administrator' || id === 'group_admin') return 'admin'
  }
  return 'member'
}

export function sessionToInboundMessage(
  session: Session,
  referrerKey?: string,
): InboundMessageParams {
  const elements = satoriToWireElements(session.elements)
  const rawText = elements.length > 0 ? wireElementsToSealText(elements) : session.content || ''
  const isPrivate = Boolean(session.isDirect || !session.guildId)

  return {
    botSid: session.bot.sid,
    platform: session.platform,
    selfId: session.selfId,
    messageId: session.messageId ?? '',
    messageType: isPrivate ? 'private' : 'group',
    groupId: isPrivate ? '' : session.guildId ?? session.channelId ?? '',
    guildId: session.guildId ?? '',
    channelId: session.channelId ?? '',
    groupName: session.event.guild?.name ?? session.event.channel?.name ?? '',
    sender: {
      userId: session.userId ?? '',
      nickname:
        session.event.member?.nick ||
        session.event.user?.nick ||
        session.event.user?.name ||
        session.userId ||
        '',
      groupRole: resolveGroupRole(session),
      isRobot: Boolean(session.event.user?.is_bot),
    },
    timestamp: Math.floor((session.timestamp || Date.now()) / 1000),
    rawText,
    strippedText: session.stripped?.content ?? rawText,
    atSelf: Boolean(session.stripped?.atSelf),
    elements,
    ...(referrerKey ? { referrerKey } : {}),
  }
}

export function attachBotBridge(
  ctx: Context,
  config: Config,
  rpc: LoopbackRpcServer,
  referrers: ReferrerStore,
): { syncBots: () => void } {
  const log = ctx.logger('sealdice:bridge')

  const syncBots = () => {
    if (!rpc.isConnected) return
    const bots = collectBotSnapshots(ctx)
    rpc.notify('bot.sync', { bots })
  }

  ctx.on('bot/status', () => {
    syncBots()
  })

  ctx.on('bot/message', async (session, next) => {
    if (!rpc.isConnected) {
      return next()
    }

    const channelId = session.channelId ?? session.guildId ?? `private:${session.userId ?? ''}`
    const referrerKey = referrers.save(session.bot.sid, channelId, session.event.referrer)
    const params = sessionToInboundMessage(session, referrerKey)

    try {
      const verdict = await rpc.call<InboundMessageResult>(
        'event.message',
        params,
        config.messageTimeoutMs,
      )
      if (verdict?.handled && config.consumeMatchedMessages) {
        return
      }
    } catch (err) {
      log.warn(`event.message IPC failed, falling through to next middleware: ${String(err)}`)
    }

    return next()
  })

  ctx.on('bot/event', (session) => {
    if (!rpc.isConnected) return
    // Ignore message-created here; normal messages go through bot/message middleware.
    if (session.type === 'message-created') return

    const notice: InboundNoticeParams = {
      botSid: session.bot.sid,
      type: session.type,
      groupId: session.guildId ?? '',
      guildId: session.guildId ?? '',
      channelId: session.channelId ?? '',
      userId: session.userId ?? '',
      operatorId: session.event.operator?.id ?? '',
      messageId: session.messageId ?? '',
      timestamp: Math.floor((session.timestamp || Date.now()) / 1000),
      extra: {
        userName: session.event.user?.name,
        guildName: session.event.guild?.name,
      },
    }
    rpc.notify('event.notice', notice)
  })

  return { syncBots }
}
