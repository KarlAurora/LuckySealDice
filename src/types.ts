/**
 * Platform-neutral message segment exchanged between LuckyLilliaBot and the SealDice sidecar.
 */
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

/**
 * Snapshot of a connected LuckyLilliaBot bot synced to SealDice endpoints.
 */
export interface BotSnapshot {
  sid: string
  platform: string
  selfId: string
  nickname: string
  isOnline: boolean
}

/**
 * Handshake parameters sent by sealdice-core in `llbot.hello`.
 */
export interface CoreHelloParams {
  protocolVersion: string
  coreVersion: string
  pid: number
  webuiAddr: string
  capabilities: string[]
}

/**
 * Handshake acknowledgement returned to sealdice-core in `llbot.hello`.
 */
export interface CoreHelloResult {
  isOk: boolean
  instanceId: string
  bots: BotSnapshot[]
}

/**
 * Inbound chat message forwarded from LuckyLilliaBot to sealdice-core (`event.message`).
 */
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
  elements: WireElement[]
  referrerKey?: string
}

/**
 * Verdict returned by sealdice-core after executing `event.message`.
 */
export interface InboundMessageResult {
  isHandled: boolean
  replyCount: number
  commandMatched?: string
}

/**
 * Inbound non-message platform notice forwarded to sealdice-core (`event.notice`).
 */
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

/**
 * Structured dice command metadata attached by SealDice to outbound replies.
 */
export interface SealDiceCommandInfo {
  cmd?: string
  rule?: string
  pcName?: string
  cocRule?: number
  isHidden?: boolean
  items?: Array<Record<string, unknown>>
  [key: string]: unknown
}

/**
 * Outbound action metadata forwarded alongside `action.sendMessage`.
 */
export interface SealDiceActionMeta {
  commandInfo?: SealDiceCommandInfo
  commandHideFlag?: string
  ruleSystem?: string
  playerName?: string
  groupName?: string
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
  meta?: SealDiceActionMeta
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
}

export interface SealDiceEndpointStatus {
  id: string
  botSid: string
  platform: string
  userId: string
  nickname: string
  state: number
  isEnabled: boolean
  cmdExecutedNum: number
}

export interface SealDiceCoreStatus {
  isReady: boolean
  coreVersion: string
  uptimeSec: number
  memoryAlloc: number
  endpoints: SealDiceEndpointStatus[]
}

export interface SealDiceRollParams {
  expr: string
}

export interface SealDiceRollResult {
  isOk: boolean
  result: string
  detail: string
  value?: number
  error?: string
}

export interface SealDiceExecuteParams {
  groupId?: string
  userId: string
  nickname?: string
  message: string
}

export interface SealDiceExecuteResult {
  isHandled: boolean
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

export type AiNarrationMode = 'append' | 'rewrite'

export type AiNarrationProviderSource = 'auto' | 'llbot-ai' | 'openai'

export type AiPersonaSourceMode = 'auto' | 'lucky-gemini' | 'custom'

export interface AiModelSelection {
  ai: string
  model: string
}

/**
 * Shared cross-plugin options contract for `ctx.ai.resolvePersonaContext`.
 */
export interface LLBotAiPersonaResolveOptions {
  scopeId?: string
  groupId?: string
  groupName?: string
  userId?: string
  userName?: string
  scanMessages?: string[]
  shouldIncludeExamples?: boolean
  shouldIncludeLorebook?: boolean
}

/**
 * Shared cross-plugin persona resolution result returned by LuckyGemini or disk fallback.
 */
export interface ResolvedPersonaContext {
  source: 'lucky-gemini-runtime' | 'lucky-gemini-files' | 'custom'
  personaName: string
  styleName?: string
  systemPrompt: string
  postHistoryInstructions?: string
  multiBubbleDelimiter?: string
  hasGroupOverride?: boolean
}

/**
 * Minimal structural contract compatible with LuckyGemini (`AgyAiProviderService`)
 * and `@luckylillia/plugin-aiprovider` (`ctx.ai`).
 */
export interface LLBotAiInfo {
  name: string
  models: string[]
  model?: string
  proxy?: boolean
}

export interface LLBotAiChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

export interface LLBotAiChatOptions {
  ai?: string
  model?: string
  temperature?: number
  maxTokens?: number
  timeout?: number
  signal?: AbortSignal
}

export interface LLBotAiChatResult {
  text: string
  ai: string
  model: string
  finishReason?: string
  reasoning?: string
}

export interface LLBotAiProvider {
  list(): LLBotAiInfo[]
  get(name?: string): LLBotAiInfo | undefined
  chat(input: string | LLBotAiChatMessage[], options?: LLBotAiChatOptions): Promise<LLBotAiChatResult>
  defaultName?: () => string
  /** Optional runtime persona hook (exposed by LuckyGemini or another unified AI provider). */
  resolvePersonaContext?: (
    options?: LLBotAiPersonaResolveOptions,
  ) =>
    | Promise<ResolvedPersonaContext | null | undefined>
    | ResolvedPersonaContext
    | null
    | undefined
}

export type RollCommandKind = 'roll' | 'check' | 'san' | 'growth' | 'madness' | 'other'

export interface ChatContextEntry {
  userId: string
  nickname: string
  text: string
  timestamp: number
}

export interface RollNarrationContext {
  botSid: string
  platform: string
  targetType: 'group' | 'private'
  targetId: string
  groupId: string
  groupName: string
  userId: string
  playerName: string
  triggerCommand: string
  originalText: string
  mode: AiNarrationMode
  stylePrompt?: string
  commandKind: RollCommandKind
  commandInfo?: SealDiceCommandInfo
  ruleSystem?: string
  isHiddenRoll: boolean
  recentMessages: ChatContextEntry[]
  resolvedPersona?: ResolvedPersonaContext
}

export interface RollNarrationResult {
  text: string
  replaceFull?: boolean
}

export type RollNarratorHandler = (
  ctx: RollNarrationContext,
) =>
  | Promise<string | RollNarrationResult | null | undefined>
  | string
  | RollNarrationResult
  | null
  | undefined

/**
 * Per-group AI narration override persisted in `ai-narration-state.json`.
 */
export interface GroupAiNarrationOverride {
  isEnabled?: boolean
  mode?: AiNarrationMode
  stylePrompt?: string
  updatedAt: number
}

export interface AiPersonaSyncStatus {
  mode: AiPersonaSourceMode
  activeSource: 'lucky-gemini-runtime' | 'lucky-gemini-files' | 'custom'
  personaName: string | null
  styleName: string | null
}

export interface AiNarrationRuntimeStatus {
  isEnabled: boolean
  mode: AiNarrationMode
  providerSource: AiNarrationProviderSource
  persona: AiPersonaSyncStatus
  hasCustomNarrator: boolean
  customNarratorName: string | null
  isLlbotAiAvailable: boolean
  llbotAiServices: LLBotAiInfo[]
  llbotAiSelected: AiModelSelection
  isBuiltinConfigured: boolean
  model: string
  contextMessages: number
  isGroupCommandEnabled: boolean
  groupOverrides: Record<string, GroupAiNarrationOverride>
}

export interface RollNarrationPreviewInput {
  triggerCommand?: string
  originalText: string
  playerName?: string
  groupName?: string
  ruleSystem?: string
  mode?: AiNarrationMode
  stylePrompt?: string
  commandInfo?: SealDiceCommandInfo
  recentMessages?: ChatContextEntry[]
}

/**
 * Unified outcome returned by both live roll narration and WebUI narration preview.
 */
export interface NarrationOutcome {
  finalText: string
  aiText: string | null
  mode: AiNarrationMode
  usedNarrator: string
  personaName?: string | null
  personaSource?: 'lucky-gemini-runtime' | 'lucky-gemini-files' | 'custom'
  hasPreservedGuardTriggered: boolean
  fallbackReason?: string
}

/** Alias retained for external type consumers of `previewRollNarration`. */
export type RollNarrationPreviewOutput = NarrationOutcome
