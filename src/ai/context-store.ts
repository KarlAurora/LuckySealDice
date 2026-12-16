import { resolveInboundTargetId } from '../bridge/session-utils.js'
import type { ChatContextEntry, InboundMessageParams } from '../types.js'
import { CQ_TAG_STRIP_REGEX } from '../utils/regex.js'
import { BoundedTtlMap } from '../utils/ttl-map.js'

/** Short-lived snapshot of an inbound command trigger correlated with outbound SealDice replies. */
export interface PendingTriggerContext {
  botSid: string
  platform: string
  messageType: 'group' | 'private'
  groupId: string
  groupName: string
  userId: string
  nickname: string
  rawText: string
  strippedText: string
  recentMessages: ChatContextEntry[]
}

const DEFAULT_MAX_CHANNELS = 500
const DEFAULT_MAX_MESSAGES_PER_CHANNEL = 20
const DEFAULT_TRIGGER_TTL_MS = 30_000
const MAX_PENDING_TRIGGERS = 1_000
const MAX_ENTRY_TEXT_LEN = 300
const WHITESPACE_COLLAPSE_REGEX = /\s+/g

function sanitizeContextText(text: string): string {
  const cleaned = text
    .replace(CQ_TAG_STRIP_REGEX, '')
    .replace(WHITESPACE_COLLAPSE_REGEX, ' ')
    .trim()
  if (cleaned.length <= MAX_ENTRY_TEXT_LEN) return cleaned
  return `${cleaned.slice(0, MAX_ENTRY_TEXT_LEN)}…`
}

/**
 * In-memory ring buffer storing recent group/DM chat messages and short-lived
 * inbound command triggers so outbound SealDice replies can be enriched with RP context.
 */
export class ChatContextStore {
  private readonly historyByChannel = new Map<string, ChatContextEntry[]>()
  private readonly triggerByReferrer: BoundedTtlMap<string, PendingTriggerContext>
  private readonly triggerByTarget: BoundedTtlMap<string, PendingTriggerContext>

  constructor(
    private maxMessagesPerChannel = DEFAULT_MAX_MESSAGES_PER_CHANNEL,
    triggerTtlMs = DEFAULT_TRIGGER_TTL_MS,
  ) {
    this.triggerByReferrer = new BoundedTtlMap(triggerTtlMs, MAX_PENDING_TRIGGERS)
    this.triggerByTarget = new BoundedTtlMap(triggerTtlMs, MAX_PENDING_TRIGGERS)
  }

  /** Builds a unique channel bucket key scoped by bot SID, target type, and target ID. */
  static buildChannelKey(botSid: string, targetType: 'group' | 'private', targetId: string): string {
    return `${botSid}::${targetType}:${targetId}`
  }

  /** Updates the rolling history cap per channel (applied on hot config updates). */
  setMaxMessagesPerChannel(nextLimit: number): void {
    this.maxMessagesPerChannel = Math.max(1, nextLimit)
    for (const messages of this.historyByChannel.values()) {
      if (messages.length > this.maxMessagesPerChannel) {
        messages.splice(0, messages.length - this.maxMessagesPerChannel)
      }
    }
  }

  /** Appends a non-command chat message into the channel's rolling RP context window. */
  recordChatMessage(
    botSid: string,
    targetType: 'group' | 'private',
    targetId: string,
    entry: ChatContextEntry,
  ): void {
    if (!targetId) return
    const text = sanitizeContextText(entry.text)
    if (!text) return

    const channelKey = ChatContextStore.buildChannelKey(botSid, targetType, targetId)
    let messages = this.historyByChannel.get(channelKey)
    if (!messages) {
      if (this.historyByChannel.size >= DEFAULT_MAX_CHANNELS) {
        const oldestKey = this.historyByChannel.keys().next().value
        if (oldestKey) this.historyByChannel.delete(oldestKey)
      }
      messages = []
      this.historyByChannel.set(channelKey, messages)
    }

    messages.push({
      userId: entry.userId,
      nickname: entry.nickname || entry.userId,
      text,
      timestamp: entry.timestamp,
    })

    if (messages.length > this.maxMessagesPerChannel) {
      messages.splice(0, messages.length - this.maxMessagesPerChannel)
    }
  }

  /** Returns cloned copies of the most recent `limit` messages recorded for a channel. */
  getRecentMessages(
    botSid: string,
    targetType: 'group' | 'private',
    targetId: string,
    limit: number,
  ): ChatContextEntry[] {
    if (limit <= 0 || !targetId) return []
    const channelKey = ChatContextStore.buildChannelKey(botSid, targetType, targetId)
    const messages = this.historyByChannel.get(channelKey)
    if (!messages || messages.length === 0) return []
    return messages.slice(-limit).map((entry) => ({ ...entry }))
  }

  /** Caches an inbound command trigger so the matching outbound SealDice reply can inspect it. */
  recordInboundTrigger(params: InboundMessageParams, contextLimit: number): void {
    const targetType = params.messageType
    const targetId = resolveInboundTargetId(params)
    if (!targetId) return

    const recentMessages = this.getRecentMessages(params.botSid, targetType, targetId, contextLimit)
    const trigger: PendingTriggerContext = {
      botSid: params.botSid,
      platform: params.platform,
      messageType: targetType,
      groupId: params.groupId,
      groupName: params.groupName,
      userId: params.sender.userId,
      nickname: params.sender.nickname,
      rawText: params.rawText,
      strippedText: params.strippedText,
      recentMessages,
    }

    const nowMs = Date.now()
    if (params.referrerKey) {
      this.triggerByReferrer.set(params.referrerKey, trigger, nowMs)
    }

    // Index by group target AND sender DM target so hidden rolls (`.rh`) replying in DM can match.
    const primaryKey = ChatContextStore.buildChannelKey(params.botSid, targetType, targetId)
    this.triggerByTarget.set(primaryKey, trigger, nowMs)
    if (targetType === 'group' && params.sender.userId) {
      const dmKey = ChatContextStore.buildChannelKey(params.botSid, 'private', params.sender.userId)
      this.triggerByTarget.set(dmKey, trigger, nowMs)
    }
  }

  /** Looks up the latest unexpired trigger context by referrer key or target channel. */
  peekTrigger(
    botSid: string,
    targetType: 'group' | 'private',
    targetId: string,
    referrerKey?: string,
  ): PendingTriggerContext | null {
    const nowMs = Date.now()
    if (referrerKey) {
      const byRef = this.triggerByReferrer.get(referrerKey, nowMs)
      if (byRef && byRef.botSid === botSid) {
        return byRef
      }
    }

    const channelKey = ChatContextStore.buildChannelKey(botSid, targetType, targetId)
    return this.triggerByTarget.get(channelKey, nowMs) ?? null
  }

  /** Clears all buffered chat history and pending trigger records. */
  clear(): void {
    this.historyByChannel.clear()
    this.triggerByReferrer.clear()
    this.triggerByTarget.clear()
  }
}
