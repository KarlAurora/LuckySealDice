/**
 * Platform-neutral message segment exchanged between LuckyLilliaBot and the SealDice sidecar.
 */
export type WireElement =
  | { type: 'text'; text: string }
  | { type: 'at'; id: string; name?: string; isAll?: boolean }
  | { type: 'quote'; id: string; senderId?: string }
  | { type: 'image'; url?: string; file?: string; base64?: string; mime?: string }
  | { type: 'audio'; url?: string; file?: string }
  | { type: 'file'; url?: string; file?: string; filename?: string }
  | { type: 'face'; id: string; name?: string }
  | { type: 'poke'; target: string }
  | { type: 'tts'; text: string }

/** Snapshot of a connected LuckyLilliaBot bot synced to SealDice endpoints. */
export interface BotSnapshot {
  sid: string
  platform: string
  selfId: string
  nickname: string
  isOnline: boolean
}

/** Handshake parameters sent by sealdice-core in `llbot.hello`. */
export interface CoreHelloParams {
  protocolVersion: string
  coreVersion: string
  pid: number
  webuiAddr: string
  capabilities: string[]
}

/** Handshake acknowledgement returned to sealdice-core in `llbot.hello`. */
export interface CoreHelloResult {
  isOk: boolean
  bots: BotSnapshot[]
}

/** Inbound chat message forwarded from LuckyLilliaBot to sealdice-core (`event.message`). */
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

/** Verdict returned by sealdice-core after executing `event.message`. */
export interface InboundMessageResult {
  isHandled: boolean
  replyCount: number
}

/** Inbound non-message platform notice forwarded to sealdice-core (`event.notice`). */
export interface InboundNoticeParams {
  botSid: string
  type: string
  groupId?: string
  userId?: string
  operatorId?: string
  timestamp: number
}

/** Structured dice command metadata attached by SealDice to outbound replies. */
export interface SealDiceCommandInfo {
  cmd?: string
  rule?: string
  pcName?: string
  isHidden?: boolean
  items?: Array<Record<string, unknown>>
  [key: string]: unknown
}

/** Outbound action metadata forwarded alongside `action.sendMessage`. */
export interface SealDiceActionMeta {
  commandInfo?: SealDiceCommandInfo
  commandHideFlag?: string
  ruleSystem?: string
  playerName?: string
  groupName?: string
}

/** Parameters for the `action.sendMessage` Core -> Host RPC action. */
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

/** Parameters for the `action.sendForward` Core -> Host RPC action. */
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

/** Parameters for the `action.sendFile` Core -> Host RPC action. */
export interface SendFileActionParams {
  botSid: string
  targetType: 'group' | 'private'
  targetId: string
  path: string
  filename?: string
  referrerKey?: string
}

/** Parameters for the `action.setGroupCard` Core -> Host RPC action. */
export interface SetGroupCardActionParams {
  botSid: string
  groupId: string
  userId: string
  cardName: string
}

/** Parameters for group-scoped Core -> Host RPC actions (`quitGroup`, `getGroupInfo`). */
export interface GroupActionParams {
  botSid: string
  groupId: string
}

/** Parameters for the `action.memberBan` Core -> Host RPC action. */
export interface MemberBanActionParams {
  botSid: string
  groupId: string
  userId: string
  durationSec: number
}

/** Parameters for the `action.memberKick` Core -> Host RPC action. */
export interface MemberKickActionParams {
  botSid: string
  groupId: string
  userId: string
}

/** Parameters for the `action.recallMessage` Core -> Host RPC action. */
export interface RecallMessageActionParams {
  botSid: string
  channelId: string
  messageId: string
}

/** Parameters for the `action.editMessage` Core -> Host RPC action. */
export interface EditMessageActionParams {
  botSid: string
  channelId: string
  messageId: string
  text: string
}

/** Group metadata returned by `action.getGroupInfo`. */
export interface GroupInfoResult {
  groupId: string
  groupName: string
}

/** Live status of one synced LLBot endpoint inside sealdice-core. */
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

/** Live sidecar core status returned by `dice.status`. */
export interface SealDiceCoreStatus {
  isReady: boolean
  coreVersion: string
  uptimeSec: number
  memoryAlloc: number
  endpoints: SealDiceEndpointStatus[]
}

/** Input payload for direct dicescript evaluation via `dice.roll`. */
export interface SealDiceRollParams {
  expr: string
}

/** Result returned by direct dicescript evaluation via `dice.roll`. */
export interface SealDiceRollResult {
  isOk: boolean
  result: string
  detail: string
  value?: number
  error?: string
}

/** Input payload for headless command execution via `dice.execute`. */
export interface SealDiceExecuteParams {
  groupId?: string
  userId: string
  nickname?: string
  message: string
}

/** Captured replies returned by headless command execution via `dice.execute`. */
export interface SealDiceExecuteResult {
  isHandled: boolean
  replies: string[]
}

/** Managed lifecycle state of the embedded `sealdice-core` process. */
export type SidecarState =
  | 'stopped'
  | 'resolving-binary'
  | 'starting'
  | 'running'
  | 'restarting'
  | 'error'

/** Snapshot of host-side sidecar runtime state surfaced to WebUI and callers. */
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

/** AI roll narration output mode (`append` keeps raw roll line; `rewrite` merges it). */
export type AiNarrationMode = 'append' | 'rewrite'

/** Preferred AI backend source (`auto` tries `ctx.ai` first then built-in OpenAI HTTP). */
export type AiNarrationProviderSource = 'auto' | 'llbot-ai' | 'openai'

/** Preferred persona prompt source for AI roll narration. */
export type AiPersonaSourceMode = 'auto' | 'lucky-gemini' | 'custom'

/** Selected service + model pair from LLBot's `.role('ai-model')` picker. */
export interface AiModelSelection {
  ai: string
  model: string
}

/** Shared cross-plugin options contract for `ctx.ai.resolvePersonaContext`. */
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

/** Shared cross-plugin persona resolution result returned by LuckyGemini or disk fallback. */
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

/** Chat message entry accepted by LLBot `ctx.ai.chat`. */
export interface LLBotAiChatMessage {
  role: 'system' | 'user' | 'assistant'
  content: string
}

/** Optional invocation settings passed to LLBot `ctx.ai.chat`. */
export interface LLBotAiChatOptions {
  ai?: string
  model?: string
  temperature?: number
  maxTokens?: number
  timeout?: number
  signal?: AbortSignal
}

/** Structured completion result returned by LLBot `ctx.ai.chat`. */
export interface LLBotAiChatResult {
  text: string
  ai: string
  model: string
  finishReason?: string
  reasoning?: string
}

/** Structural interface for an attached LLBot `ctx.ai` provider service. */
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

/** Semantic category of a SealDice roll/check trigger command. */
export type RollCommandKind = 'roll' | 'check' | 'san' | 'growth' | 'madness' | 'other'

/** Single buffered chat message kept for RP narration context. */
export interface ChatContextEntry {
  userId: string
  nickname: string
  text: string
  timestamp: number
}

/** Full context passed to external narrators and built-in LLM prompts for one roll reply. */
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

/** Structured reply returned by an external `registerRollNarrator` callback. */
export interface RollNarrationResult {
  text: string
}

/** External plugin hook signature accepted by `ctx.sealdice.registerRollNarrator`. */
export type RollNarratorHandler = (
  ctx: RollNarrationContext,
) =>
  | Promise<string | RollNarrationResult | null | undefined>
  | string
  | RollNarrationResult
  | null
  | undefined

/** Per-group AI narration override persisted in `ai-narration-state.json`. */
export interface GroupAiNarrationOverride {
  isEnabled?: boolean
  mode?: AiNarrationMode
  stylePrompt?: string
  updatedAt: number
}

/** Summary of active LuckyGemini persona sync status surfaced in WebUI and `.aidice status`. */
export interface AiPersonaSyncStatus {
  mode: AiPersonaSourceMode
  activeSource: 'lucky-gemini-runtime' | 'lucky-gemini-files' | 'custom'
  personaName: string | null
  styleName: string | null
}

/** Runtime status snapshot of the AI roll narration subsystem. */
export interface AiNarrationRuntimeStatus {
  isEnabled: boolean
  mode: AiNarrationMode
  providerSource: AiNarrationProviderSource
  activeBackendLabel: string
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

/** Synthetic roll preview payload submitted by the WebUI preview panel. */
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

/** Unified outcome returned by both live roll narration and WebUI narration preview. */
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
