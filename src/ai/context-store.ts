import type { ChatContextEntry, InboundMessageParams } from '../types.js'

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
  expiresAt: number
}

const DEFAULT_MAX_CHANNELS = 500
const DEFAULT_MAX_MESSAGES_PER_CHANNEL = 20
const DEFAULT_TRIGGER_TTL_MS = 30_000
const MAX_ENTRY_TEXT_LEN = 300
const CQ_TAG_STRIP_RE = /\[CQ:[^\]]+\]/g
const WHITESPACE_COLLAPSE_RE = /\s+/g

function sanitizeContextText(text: string): string {
  const cleaned = text
    .replace(CQ_TAG_STRIP_RE, '')
    .replace(WHITESPACE_COLLAPSE_RE, ' ')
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
  private readonly triggerByReferrer = new Map<string, PendingTriggerContext>()
  private readonly triggerByTarget = new Map<string, PendingTriggerContext>()

  constructor(
    private readonly maxMessagesPerChannel = DEFAULT_MAX_MESSAGES_PER_CHANNEL,
    private readonly triggerTtlMs = DEFAULT_TRIGGER_TTL_MS,
  ) {}

  static makeChannelKey(botSid: string, targetType: 'group' | 'private', targetId: string): string {
    return `${botSid}::${targetType}:${targetId}`
  }

  /** Append a non-command chat message into the channel's rolling RP context window. */
  recordChatMessage(
    botSid: string,
    targetType: 'group' | 'private',
    targetId: string,
    entry: ChatContextEntry,
  ): void {
    if (!targetId) return
    const text = sanitizeContextText(entry.text)
    if (!text) return

    const channelKey = ChatContextStore.makeChannelKey(botSid, targetType, targetId)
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

  /** Return cloned copies of the most recent `limit` messages recorded for a channel. */
  getRecentMessages(
    botSid: string,
    targetType: 'group' | 'private',
    targetId: string,
    limit: number,
  ): ChatContextEntry[] {
    if (limit <= 0 || !targetId) return []
    const channelKey = ChatContextStore.makeChannelKey(botSid, targetType, targetId)
    const messages = this.historyByChannel.get(channelKey)
    if (!messages || messages.length === 0) return []
    return messages.slice(-limit).map((entry) => ({ ...entry }))
  }

  /** Cache an inbound command trigger so the matching outbound SealDice reply can inspect it. */
  recordInboundTrigger(params: InboundMessageParams, contextLimit: number): void {
    this.pruneExpiredTriggers()
    const targetType = params.messageType
    const targetId = targetType === 'group' ? params.groupId || params.channelId : params.sender.userId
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
      expiresAt: Date.now() + this.triggerTtlMs,
    }

    if (params.referrerKey) {
      this.triggerByReferrer.set(params.referrerKey, trigger)
    }

    // Index by group target AND by sender private target so hidden rolls (`.rh`) replying in DM can match.
    const primaryKey = ChatContextStore.makeChannelKey(params.botSid, targetType, targetId)
    this.triggerByTarget.set(primaryKey, trigger)
    if (targetType === 'group' && params.sender.userId) {
      const dmKey = ChatContextStore.makeChannelKey(params.botSid, 'private', params.sender.userId)
      this.triggerByTarget.set(dmKey, trigger)
    }
  }

  /** Look up the latest unexpired trigger context by referrer key or target channel. */
  peekTrigger(
    botSid: string,
    targetType: 'group' | 'private',
    targetId: string,
    referrerKey?: string,
  ): PendingTriggerContext | null {
    const nowMs = Date.now()
    if (referrerKey) {
      const byRef = this.triggerByReferrer.get(referrerKey)
      if (byRef && byRef.expiresAt >= nowMs && byRef.botSid === botSid) {
        return byRef
      }
    }

    const channelKey = ChatContextStore.makeChannelKey(botSid, targetType, targetId)
    const byTarget = this.triggerByTarget.get(channelKey)
    if (byTarget && byTarget.expiresAt >= nowMs) {
      return byTarget
    }

    return null
  }

  /** Clear all buffered chat history and pending trigger records. */
  clear(): void {
    this.historyByChannel.clear()
    this.triggerByReferrer.clear()
    this.triggerByTarget.clear()
  }

  private pruneExpiredTriggers(): void {
    const nowMs = Date.now()
    for (const [key, trigger] of this.triggerByReferrer.entries()) {
      if (trigger.expiresAt < nowMs) this.triggerByReferrer.delete(key)
    }
    for (const [key, trigger] of this.triggerByTarget.entries()) {
      if (trigger.expiresAt < nowMs) this.triggerByTarget.delete(key)
    }
  }
}
