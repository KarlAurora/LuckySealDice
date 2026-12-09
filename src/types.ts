export type WireElement =
  | { type: 'text'; text: string }
  | { type: 'at'; id: string; name?: string; all?: boolean }
  | { type: 'quote'; id: string; senderId?: string }
  | { type: 'image'; url?: string; file?: string; base64?: string; mime?: string }
  | { type: 'audio'; url?: string; file?: string }
  | { type: 'file'; url?: string; file?: string; filename?: string }
  | { type: 'face'; id: string; name?: string }
  | { type: 'poke'; target: string }
  | { type: 'tts'; text: string }

export interface BotSnapshot {
  sid: string
  platform: string
  selfId: string
  nickname: string
  online: boolean
  features: string[]
}

export interface CoreHelloParams {
  protocolVersion: string
  coreVersion: string
  pid: number
  webuiAddr: string
  capabilities: string[]
}

export interface CoreHelloResult {
  ok: boolean
  instanceId: string
  bots: BotSnapshot[]
}

export interface InboundMessageParams {
  botSid: string
  platform: string
  selfId: string
  messageId: string
  messageType: 'group' | 'private'
  groupId: string
  guildId: string
  channelId: string
  groupName: string
  sender: {
    userId: string
    nickname: string
    groupRole: 'owner' | 'admin' | 'member'
    isRobot: boolean
  }
  timestamp: number
  rawText: string
  strippedText: string
  atSelf: boolean
  elements: WireElement[]
  referrerKey?: string
}

export interface InboundMessageResult {
  handled: boolean
  replyCount: number
  commandMatched?: string
}

export interface InboundNoticeParams {
  botSid: string
  type: string
  groupId?: string
  guildId?: string
  channelId?: string
  userId?: string
  operatorId?: string
  messageId?: string
  timestamp: number
  extra?: Record<string, unknown>
}

export interface SendMessageActionParams {
  botSid: string
  targetType: 'group' | 'private'
  targetId: string
  channelId?: string
  text?: string
  elements?: WireElement[]
  quoteId?: string
  referrerKey?: string
  flag?: string
}

export interface SendForwardActionParams {
  botSid: string
  targetType: 'group' | 'private'
  targetId: string
  nodes: Array<{
    name: string
    uin: string
    content: string
  }>
  referrerKey?: string
}

export interface SendFileActionParams {
  botSid: string
  targetType: 'group' | 'private'
  targetId: string
  path: string
  filename?: string
  referrerKey?: string
}

export interface SetGroupCardActionParams {
  botSid: string
  groupId: string
  userId: string
  cardName: string
}

export interface GroupActionParams {
  botSid: string
  groupId: string
}

export interface MemberBanActionParams {
  botSid: string
  groupId: string
  userId: string
  durationSec: number
}

export interface MemberKickActionParams {
  botSid: string
  groupId: string
  userId: string
}

export interface RecallMessageActionParams {
  botSid: string
  channelId: string
  messageId: string
}

export interface EditMessageActionParams {
  botSid: string
  channelId: string
  messageId: string
  text: string
}

export interface GroupInfoResult {
  groupId: string
  groupName: string
  memberCount?: number
}

export interface SealDiceEndpointStatus {
  id: string
  botSid: string
  platform: string
  userId: string
  nickname: string
  state: number
  cmdExecutedNum: number
}

export interface SealDiceCoreStatus {
  ready: boolean
  coreVersion: string
  uptimeSec: number
  memoryAlloc: number
  endpoints: SealDiceEndpointStatus[]
}

export interface SealDiceRollParams {
  expr: string
  context?: {
    botSid?: string
    groupId?: string
    userId?: string
  }
}

export interface SealDiceRollResult {
  ok: boolean
  result: string
  detail: string
  value?: number
  error?: string
}

export interface SealDiceExecuteParams {
  botSid?: string
  groupId?: string
  userId: string
  nickname?: string
  message: string
}

export interface SealDiceExecuteResult {
  handled: boolean
  replies: string[]
}

export type SidecarState =
  | 'stopped'
  | 'resolving-binary'
  | 'starting'
  | 'running'
  | 'restarting'
  | 'error'

export interface SealDiceRuntimeSnapshot {
  state: SidecarState
  pid: number | null
  ipcPort: number | null
  webuiAddr: string | null
  binaryPath: string | null
  dataDir: string | null
  coreVersion: string | null
  capabilities: string[]
  connectedBots: number
  lastError: string | null
  startedAt: number | null
  restartCount: number
}
