import { type Bot, type Context, type Session } from '@luckylillia-dev/plugin-sdk'
import { Status } from '@satorijs/protocol'
import type { ChatContextStore } from '../ai/context-store.js'
import { tryHandleAiDiceCommand } from '../ai/group-command.js'
import type { RollNarrationEngine } from '../ai/narrator.js'
import type { AiNarrationStateStore } from '../ai/state-store.js'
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
import { MS_PER_SECOND } from '../utils/constants.js'
import { formatErrorMessage } from '../utils/error.js'
import {
  resolveGroupName,
  resolveGroupRole,
  resolveInboundTargetId,
  resolveSenderNickname,
  resolveSessionTarget,
} from './session-utils.js'

const RPC_METHOD_BOT_SYNC = 'bot.sync'
const RPC_METHOD_EVENT_MESSAGE = 'event.message'
const RPC_METHOD_EVENT_NOTICE = 'event.notice'
// Only command-like messages should overwrite `triggerByTarget` so ordinary group chat arriving
// while SealDice prepares an async reply does not clobber the pending roll trigger.
const COMMAND_LIKE_MESSAGE_REGEX = /^\s*(?:\[CQ:[^\]]+\]\s*)*[.。．/]/

/** AI narration collaborators attached to the bot message bridge. */
export interface BotBridgeAiOptions {
  contextStore: ChatContextStore
  stateStore: AiNarrationStateStore
  engine: RollNarrationEngine
}

/** Captures a lightweight serializable snapshot of an LLBot `Bot` for SealDice endpoint sync. */
export function snapshotBot(bot: Bot): BotSnapshot {
  return {
    sid: bot.sid,
    platform: bot.platform,
    selfId: bot.selfId,
    nickname: bot.user?.name || bot.selfId,
    isOnline: bot.status === Status.ONLINE,
  }
}

/** Collects snapshots of all bots currently registered on `ctx.bots`. */
export function collectBotSnapshots(ctx: Context): BotSnapshot[] {
  const snapshots: BotSnapshot[] = []
  for (const bot of ctx.bots) {
    snapshots.push(snapshotBot(bot))
  }
  return snapshots
}

/** Converts an incoming LLBot Satori `Session` into the `event.message` IPC payload. */
export function sessionToInboundMessage(
  session: Session,
  referrerKey?: string,
): InboundMessageParams {
  const elements = satoriToWireElements(session.elements)
  const rawText = elements.length > 0 ? wireElementsToSealText(elements) : session.content || ''
  const { isPrivate, groupId } = resolveSessionTarget(session)

  return {
    botSid: session.bot.sid,
    platform: session.platform,
    selfId: session.selfId,
    messageId: session.messageId ?? '',
    messageType: isPrivate ? 'private' : 'group',
    groupId,
    guildId: session.guildId ?? '',
    channelId: session.channelId ?? '',
    groupName: resolveGroupName(session),
    sender: {
      userId: session.userId ?? '',
      nickname: resolveSenderNickname(session),
      groupRole: resolveGroupRole(session),
      isRobot: Boolean(session.event.user?.is_bot),
    },
    timestamp: Math.floor((session.timestamp || Date.now()) / MS_PER_SECOND),
    rawText,
    strippedText: session.stripped?.content ?? rawText,
    elements,
    ...(referrerKey ? { referrerKey } : {}),
  }
}

function isCommandLikeMessage(params: InboundMessageParams): boolean {
  return COMMAND_LIKE_MESSAGE_REGEX.test(params.strippedText || params.rawText)
}

async function forwardMessageToSealDice(
  session: Session,
  config: Config,
  rpc: LoopbackRpcServer,
  referrers: ReferrerStore,
  narrationDeps: BotBridgeAiOptions | undefined,
  log: ReturnType<Context['logger']>,
): Promise<boolean> {
  const referrerKey = referrers.save(session.bot.sid, session.event.referrer)
  const inboundParams = sessionToInboundMessage(session, referrerKey)

  if (narrationDeps && isCommandLikeMessage(inboundParams)) {
    narrationDeps.contextStore.recordInboundTrigger(inboundParams, config.aiNarration.contextMessages)
  }

  try {
    const verdict = await rpc.call<InboundMessageResult>(
      RPC_METHOD_EVENT_MESSAGE,
      inboundParams,
      config.messageTimeoutMs,
    )
    if (verdict?.isHandled) {
      return config.consumeMatchedMessages
    }
    if (narrationDeps && config.aiNarration.contextMessages > 0 && !inboundParams.sender.isRobot) {
      narrationDeps.contextStore.recordChatMessage(
        inboundParams.botSid,
        inboundParams.messageType,
        resolveInboundTargetId(inboundParams),
        {
          userId: inboundParams.sender.userId,
          nickname: inboundParams.sender.nickname,
          text: inboundParams.strippedText || inboundParams.rawText,
          timestamp: inboundParams.timestamp,
        },
      )
    }
  } catch (err) {
    log.warn(
      `event.message IPC failed, falling through to next middleware: ${formatErrorMessage(err)}`,
    )
  }

  return false
}

/**
 * Attaches LLBot `bot/status`, `bot/message`, and `bot/event` listeners to forward
 * bot lifecycle and messages into the connected sealdice-core sidecar.
 */
export function attachBotBridge(
  ctx: Context,
  getConfig: () => Config,
  rpc: LoopbackRpcServer,
  referrers: ReferrerStore,
  narrationDeps?: BotBridgeAiOptions,
): void {
  const log = ctx.logger('sealdice:bridge')

  ctx.on('bot/status', () => {
    if (!rpc.isConnected) return
    rpc.notify(RPC_METHOD_BOT_SYNC, { bots: collectBotSnapshots(ctx) })
  })

  ctx.on('bot/message', async (session, next) => {
    const config = getConfig()
    if (narrationDeps) {
      try {
        const isHandledLocally = await tryHandleAiDiceCommand(
          session,
          config.aiNarration,
          narrationDeps.stateStore,
          narrationDeps.engine,
        )
        if (isHandledLocally) return
      } catch (err) {
        log.warn(`Failed to handle .aidice command: ${formatErrorMessage(err)}`)
      }
    }

    if (!rpc.isConnected) {
      return next()
    }

    const shouldConsume = await forwardMessageToSealDice(
      session,
      config,
      rpc,
      referrers,
      narrationDeps,
      log,
    )
    if (shouldConsume) return
    return next()
  })

  ctx.on('bot/event', (session) => {
    // Ignore message-created here; normal messages go through bot/message middleware.
    if (!rpc.isConnected || session.type === 'message-created') return

    const notice: InboundNoticeParams = {
      botSid: session.bot.sid,
      type: session.type,
      groupId: session.guildId ?? '',
      userId: session.userId ?? '',
      operatorId: session.event.operator?.id ?? '',
      timestamp: Math.floor((session.timestamp || Date.now()) / MS_PER_SECOND),
    }
    rpc.notify(RPC_METHOD_EVENT_NOTICE, notice)
  })
}
