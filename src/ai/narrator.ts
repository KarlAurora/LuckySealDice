import type { AiNarrationConfig } from '../config.js'
import { DEFAULT_AI_NARRATION_SYSTEM_PROMPT } from '../config.js'
import type {
  AiNarrationMode,
  AiNarrationRuntimeStatus,
  LLBotAiInfo,
  LLBotAiProvider,
  NarrationOutcome,
  ResolvedPersonaContext,
  RollCommandKind,
  RollNarrationContext,
  RollNarrationPreviewInput,
  RollNarrationPreviewOutput,
  RollNarrationResult,
  RollNarratorHandler,
  SealDiceCommandInfo,
} from '../types.js'
import { formatErrorMessage } from '../utils/error.js'
import { LuckyGeminiPersonaBridge } from './persona-compat.js'
import { classifyTriggerCommand } from './roll-detector.js'
import type { AiNarrationStateStore } from './state-store.js'

const DEFAULT_OPENAI_CHAT_COMPLETIONS_URL = 'https://api.openai.com/v1/chat/completions'
const LLBOT_AI_TIMEOUT_GRACE_MS = 500
const MAX_RESULT_ANCHORS = 6
const MAX_ERROR_BODY_PREVIEW_CHARS = 200

const CHAT_COMPLETIONS_SUFFIX_RE = /\/chat\/completions$/i
const TRAILING_SLASHES_RE = /\/+$/
const THINK_TAG_RE = /<think>[\s\S]*?<\/think>/gi
const FENCE_OPEN_RE = /^```(?:\w+)?\s*\n?/
const FENCE_CLOSE_RE = /\n?```\s*$/
const REGEXP_SPECIAL_CHARS_RE = /[.*+?^${}()|[\]\\]/g
const FALLBACK_ANCHOR_RE = /=\s*(-?\d+)(?:\s*\/\s*(\d+))?/g
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])
const COMMAND_INFO_ANCHOR_KEYS = ['outcome', 'value', 'attrValue', 'sanNew'] as const

const COMMAND_KIND_LABELS: Record<RollCommandKind, string> = {
  roll: '掷骰',
  check: '技能/属性检定',
  san: '理智检定 (SAN Check)',
  growth: '技能成长检定',
  madness: '疯狂症状判定',
  other: '骰点事件',
}

export type { NarrationOutcome }

export interface NarrationLogger {
  debug?(message: string): void
  warn(message: string): void
}

interface CleanOutputOptions {
  multiBubbleDelimiter?: string
  personaName?: string
}

interface PersonaMeta {
  personaName: string | null
  personaSource: 'lucky-gemini-runtime' | 'lucky-gemini-files' | 'custom'
}

function escapeRegExp(value: string): string {
  return value.replace(REGEXP_SPECIAL_CHARS_RE, '\\$&')
}

/**
 * Resolve an OpenAI-compatible base URL into its full `/chat/completions` endpoint URL.
 */
export function resolveChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(TRAILING_SLASHES_RE, '')
  if (!trimmed) return DEFAULT_OPENAI_CHAT_COMPLETIONS_URL
  if (CHAT_COMPLETIONS_SUFFIX_RE.test(trimmed)) return trimmed
  return `${trimmed}/chat/completions`
}

/**
 * Report whether `rawUrl` points to a loopback interface (`localhost`, `127.0.0.1`, `::1`).
 */
export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim())
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  } catch {
    return false
  }
}

/**
 * Strip thinking tags, Markdown code fences, multi-bubble delimiters, and accidental
 * speaker name prefixes from raw LLM output.
 */
export function cleanModelOutput(rawOutput: string, options: CleanOutputOptions = {}): string {
  let text = rawOutput
    .replace(THINK_TAG_RE, '')
    .replace(FENCE_OPEN_RE, '')
    .replace(FENCE_CLOSE_RE, '')
    .trim()

  const delimiter = options.multiBubbleDelimiter?.trim()
  if (delimiter && text.includes(delimiter)) {
    text = text
      .split(delimiter)
      .map((part) => part.trim())
      .filter(Boolean)
      .join('\n')
  }

  const personaName = options.personaName?.trim()
  if (personaName) {
    text = text.replace(new RegExp(`^${escapeRegExp(personaName)}\\s*[:：]\\s*`), '').trim()
  }

  return text
}

/**
 * Extract up to 6 key numeric roll/check results from structured `commandInfo` (or the
 * raw SealDice text as fallback) to guard rewrite-mode replies against hallucinated numbers.
 */
export function extractResultNumericAnchors(
  originalText: string,
  commandInfo?: SealDiceCommandInfo,
): string[] {
  const anchors = new Set<string>()

  if (commandInfo && Array.isArray(commandInfo.items)) {
    for (const item of commandInfo.items) {
      if (!item || typeof item !== 'object') continue
      for (const key of COMMAND_INFO_ANCHOR_KEYS) {
        const value = item[key]
        if (typeof value === 'number' && Number.isFinite(value)) {
          anchors.add(String(value))
        }
      }
    }
  }

  if (anchors.size === 0) {
    for (const match of originalText.matchAll(FALLBACK_ANCHOR_RE)) {
      if (match[1]) anchors.add(match[1])
      if (match[2]) anchors.add(match[2])
    }
  }

  return Array.from(anchors).slice(0, MAX_RESULT_ANCHORS)
}

/**
 * Check whether `token` appears as a standalone number in `text`.
 * Uses `(?<![\d-])...(?!\d)` instead of `\b` because Chinese characters adjacent to digits
 * have no ASCII word boundary, and blocking a leading `-` prevents `"5"` from matching `"-5"`.
 */
function containsNumericToken(text: string, token: string): boolean {
  const escaped = escapeRegExp(token)
  const leadingGuard = token.startsWith('-') ? '(?<!\\d)' : '(?<![\\d-])'
  return new RegExp(`${leadingGuard}${escaped}(?!\\d)`).test(text)
}

/**
 * Combine SealDice's original roll output with AI narration according to `mode`, enforcing
 * the numeric anchor preservation guard when rewriting.
 */
export function composeFinalRollText(
  originalText: string,
  aiOutput: string | RollNarrationResult,
  mode: AiNarrationMode,
  separator: string,
  preserveResultGuard: boolean,
  commandInfo?: SealDiceCommandInfo,
  cleanOptions?: CleanOutputOptions,
): { finalText: string; aiText: string; hasPreservedGuardTriggered: boolean } {
  const normalized: RollNarrationResult =
    typeof aiOutput === 'string' ? { text: aiOutput } : aiOutput
  const aiText = cleanModelOutput(normalized.text, cleanOptions)

  if (!aiText) {
    return { finalText: originalText, aiText: '', hasPreservedGuardTriggered: false }
  }

  const effectiveMode: AiNarrationMode = normalized.replaceFull ? 'rewrite' : mode

  if (effectiveMode === 'append') {
    const effectiveSeparator = separator || '\n'
    return {
      finalText: `${originalText}${effectiveSeparator}${aiText}`,
      aiText,
      hasPreservedGuardTriggered: false,
    }
  }

  if (preserveResultGuard) {
    const anchors = extractResultNumericAnchors(originalText, commandInfo)
    const hasMissingAnchor = anchors.some((token) => !containsNumericToken(aiText, token))
    if (hasMissingAnchor) {
      return {
        finalText: `${aiText}\n（原结果：${originalText}）`,
        aiText,
        hasPreservedGuardTriggered: true,
      }
    }
  }

  return {
    finalText: aiText,
    aiText,
    hasPreservedGuardTriggered: false,
  }
}

function buildSystemPrompt(
  context: RollNarrationContext,
  config: AiNarrationConfig,
  syncedPersona: ResolvedPersonaContext | null,
): string {
  const systemParts: string[] = []

  if (syncedPersona) {
    systemParts.push(syncedPersona.systemPrompt.trim())
    const diceTaskRule =
      context.mode === 'append'
        ? [
            '# 当前任务：对本次掷骰/检定结果作出角色回应（附带文案模式）',
            '你正在群里/私聊中陪大家跑团或掷骰。请完全保持上述角色设定、说话语气、口癖与排版禁忌，以本人身份对这次真实掷骰/检定结果给出自然简短的反应或点评（1~3句）。',
            '系统会在你的回复上方原样展示海豹骰的原始掷骰/检定结果，请【不要】重复抄写原始公式行，不要输出 `||` 分条分隔符，不要使用 Markdown 代码块，也绝不要编造与原始结果矛盾的点数或成功/失败判定。',
          ].join('\n')
        : [
            '# 当前任务：以角色身份播报并回应本次掷骰/检定结果（融合改写模式）',
            '你正在群里/私聊中陪大家跑团或掷骰。请完全保持上述角色设定、说话语气、口癖与排版禁忌，把本次真实的掷骰/检定结果自然融入你的发言中（1~4句）。',
            '必须准确保留原始结果中的所有关键骰点数值、目标值/属性值和判定等级（如大成功/极难成功/困难成功/成功/失败/大失败/理智变化等），绝不允许篡改或遗漏数字，也不要输出 `||` 分条分隔符或 Markdown 代码块。',
          ].join('\n')
    systemParts.push(diceTaskRule)

    const customExtra = config.systemPrompt.trim()
    if (customExtra && customExtra !== DEFAULT_AI_NARRATION_SYSTEM_PROMPT) {
      systemParts.push(`附加场景要求：${customExtra}`)
    }
  } else {
    const basePersona = config.systemPrompt.trim() || DEFAULT_AI_NARRATION_SYSTEM_PROMPT
    const modeRules =
      context.mode === 'append'
        ? [
            '输出模式：附带文案模式。',
            '系统会在你的回复上方原样展示海豹骰的原始掷骰/检定结果，因此请【不要】重复抄写完整的原始公式行，只需直接输出根据本次结果生成的个性化点评、剧情旁白或骰娘吐槽（1~3句，简短有画面感）。',
            '严禁编造与原始结果矛盾的成功/失败判定或点数。',
          ].join('\n')
        : [
            '输出模式：融合改写模式。',
            '请你把本次掷骰/检定结果自然融入自定义文案中输出完整一条回复（1~4句，适合群聊阅读）。',
            '必须准确保留原始结果中的所有关键骰点数值、目标值/属性值和判定结果（如大成功/困难成功/成功/失败/大失败/理智变化等），绝不允许篡改或遗漏数字。',
          ].join('\n')
    systemParts.push(basePersona, modeRules)
  }

  if (context.stylePrompt?.trim()) {
    systemParts.push(`本群额外风格要求：${context.stylePrompt.trim()}`)
  }

  return systemParts.join('\n\n')
}

function buildUserPrompt(
  context: RollNarrationContext,
  syncedPersona: ResolvedPersonaContext | null,
): string {
  const userLines: string[] = [
    `事件类型：${COMMAND_KIND_LABELS[context.commandKind]}`,
    `角色/玩家：${context.playerName}`,
  ]
  if (context.groupName) {
    userLines.push(`所在群聊：${context.groupName}`)
  }
  if (context.ruleSystem) {
    userLines.push(`规则体系：${context.ruleSystem}`)
  }
  if (context.triggerCommand) {
    userLines.push(`触发指令：${context.triggerCommand}`)
  }
  if (context.isHiddenRoll) {
    userLines.push('备注：这是一次暗骰（仅向掷骰者私聊展示结果）。')
  }
  userLines.push(`海豹原始结果：\n${context.originalText}`)

  if (context.commandInfo) {
    try {
      userLines.push(`结构化检定数据：${JSON.stringify(context.commandInfo)}`)
    } catch {
      // Skip non-serializable metadata fields.
    }
  }

  if (context.recentMessages.length > 0) {
    const formattedHistory = context.recentMessages
      .map((entry) => `- ${entry.nickname}: ${entry.text}`)
      .join('\n')
    userLines.push(`掷骰前最近群聊上下文（供贴合剧情参考）：\n${formattedHistory}`)
  }

  if (syncedPersona?.postHistoryInstructions?.trim()) {
    userLines.push(`角色补充注意：${syncedPersona.postHistoryInstructions.trim()}`)
  }

  userLines.push('请直接输出最终发言，不要包含解释性说明、角色名前缀或引号包裹。')
  return userLines.join('\n')
}

/**
 * Construct the `[system, user]` chat messages submitted to `ctx.ai` or OpenAI endpoints.
 */
export function buildNarrationMessages(
  context: RollNarrationContext,
  config: AiNarrationConfig,
): Array<{ role: 'system' | 'user'; content: string }> {
  const syncedPersona =
    context.resolvedPersona && context.resolvedPersona.source !== 'custom'
      ? context.resolvedPersona
      : null

  return [
    { role: 'system', content: buildSystemPrompt(context, config, syncedPersona) },
    { role: 'user', content: buildUserPrompt(context, syncedPersona) },
  ]
}

function extractMessageContent(payloadData: unknown): string {
  const payload = payloadData as {
    choices?: Array<{
      message?: {
        content?: string | Array<{ type?: string; text?: string }>
      }
      text?: string
    }>
  }

  const choice = payload?.choices?.[0]
  if (!choice) return ''

  const content = choice.message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
      .join('')
  }
  if (typeof choice.text === 'string') return choice.text
  return ''
}

function resolvePreviewCommandKind(input: RollNarrationPreviewInput, triggerCommand: string): RollCommandKind {
  const cmd = input.commandInfo?.cmd?.trim().toLowerCase()
  if (cmd === 'sc') return 'san'
  if (cmd === 'ra' || cmd === 'rc' || cmd === 'rah' || cmd === 'rch' || cmd === 'rb' || cmd === 'rp') {
    return 'check'
  }
  if (cmd === 'en') return 'growth'
  if (cmd === 'ti' || cmd === 'li') return 'madness'
  if (cmd === 'r' || cmd === 'rd' || cmd === 'rh' || cmd === 'roll') return 'roll'
  return classifyTriggerCommand(triggerCommand)?.kind ?? 'roll'
}

function createFallbackOutcome(
  context: RollNarrationContext,
  personaMeta: PersonaMeta,
  usedNarrator: string,
  fallbackReason: string,
): NarrationOutcome {
  return {
    finalText: context.originalText,
    aiText: null,
    ...personaMeta,
    mode: context.mode,
    usedNarrator,
    hasPreservedGuardTriggered: false,
    fallbackReason,
  }
}

function tryComposeOutcome(
  context: RollNarrationContext,
  config: AiNarrationConfig,
  rawOutput: string | RollNarrationResult,
  usedNarrator: string,
  personaMeta: PersonaMeta,
  cleanOptions: CleanOutputOptions | undefined,
): NarrationOutcome | null {
  const composed = composeFinalRollText(
    context.originalText,
    rawOutput,
    context.mode,
    config.separator,
    config.preserveResultGuard,
    context.commandInfo,
    cleanOptions,
  )
  if (!composed.aiText) return null
  return {
    ...composed,
    ...personaMeta,
    mode: context.mode,
    usedNarrator,
  }
}

async function withAbortTimeout<T>(
  timeoutMs: number,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  try {
    return await run(controller.signal)
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Orchestrates AI roll/check narration across external hooks, LLBot `ctx.ai` providers,
 * and built-in OpenAI-compatible endpoints with persona sync and safe fallbacks.
 */
export class RollNarrationEngine {
  private customNarrator: { name: string; handler: RollNarratorHandler } | null = null
  private aiProvider: LLBotAiProvider | null = null
  readonly personaBridge: LuckyGeminiPersonaBridge

  constructor(
    private readonly fetchImpl: typeof fetch = fetch,
    personaBridge = new LuckyGeminiPersonaBridge(),
  ) {
    this.personaBridge = personaBridge
  }

  /** Register an external roll narrator hook and return its unregister disposer. */
  registerNarrator(name: string, handler: RollNarratorHandler): () => void {
    const entry = { name: name.trim() || 'custom-plugin', handler }
    this.customNarrator = entry
    return () => {
      if (this.customNarrator === entry) {
        this.customNarrator = null
      }
    }
  }

  /** Attach a LuckyLilliaBot `ctx.ai` provider and return its detach disposer. */
  attachAiProvider(provider: LLBotAiProvider | null): () => void {
    this.aiProvider = provider
    this.personaBridge.attachAiProvider(provider)
    return () => {
      if (this.aiProvider === provider) {
        this.aiProvider = null
        this.personaBridge.attachAiProvider(null)
      }
    }
  }

  get hasCustomNarrator(): boolean {
    return this.customNarrator !== null
  }

  get customNarratorName(): string | null {
    return this.customNarrator?.name ?? null
  }

  get hasLlbotAiProvider(): boolean {
    return this.aiProvider !== null
  }

  /** List models exposed by the attached `ctx.ai` provider, if any. */
  listLlbotAiServices(): LLBotAiInfo[] {
    if (!this.aiProvider) return []
    try {
      const services = this.aiProvider.list()
      return Array.isArray(services) ? services : []
    } catch {
      return []
    }
  }

  /** Report whether the built-in OpenAI-compatible HTTP endpoint is configured and usable. */
  isBuiltinConfigured(config: AiNarrationConfig): boolean {
    const baseUrl = config.apiBaseUrl.trim()
    if (!baseUrl) return false
    // Local bridges (e.g. LuckyGemini OpenAIBridgeServer, Ollama) do not require an API key or model.
    if (isLoopbackUrl(baseUrl)) {
      return true
    }
    return Boolean(config.model.trim() && config.apiKey.trim())
  }

  /** Report whether at least one narration backend is ready under `config.providerSource`. */
  hasAnyConfiguredBackend(config: AiNarrationConfig): boolean {
    if (this.hasCustomNarrator) return true
    if (config.providerSource === 'llbot-ai') return this.hasLlbotAiProvider
    if (config.providerSource === 'openai') return this.isBuiltinConfigured(config)
    return this.hasLlbotAiProvider || this.isBuiltinConfigured(config)
  }

  /** Return a human-readable summary of the currently selected AI narration backend. */
  describeActiveBackend(config: AiNarrationConfig): string {
    if (this.hasCustomNarrator) {
      return `外部插件 (${this.customNarratorName})`
    }
    const source = config.providerSource
    if ((source === 'auto' || source === 'llbot-ai') && this.hasLlbotAiProvider) {
      const services = this.listLlbotAiServices()
      const selectedAi =
        config.aiModel.ai.trim() ||
        this.aiProvider?.defaultName?.() ||
        services[0]?.name ||
        'ctx.ai'
      const matched = services.find((service) => service.name === selectedAi) ?? services[0]
      const selectedModel =
        config.aiModel.model.trim() || matched?.model || matched?.models?.[0] || '默认模型'
      return `LLBot AI 服务 (${selectedAi} / ${selectedModel})`
    }
    if ((source === 'auto' || source === 'openai') && this.isBuiltinConfigured(config)) {
      const modelLabel = config.model.trim() || '默认模型'
      return isLoopbackUrl(config.apiBaseUrl)
        ? `本地 OpenAI 桥 (${modelLabel})`
        : `内置模型 (${modelLabel})`
    }
    if (source === 'llbot-ai') {
      return '未检测到 LuckyGemini / LLBot AI 服务 (ctx.ai)'
    }
    return '未检测到可用 AI 服务（请启用 LuckyGemini 或配置 API Key）'
  }

  /** Return synchronous narration runtime status using the cached persona summary. */
  getStatus(
    config: AiNarrationConfig,
    stateStore: AiNarrationStateStore,
  ): AiNarrationRuntimeStatus {
    return {
      isEnabled: config.enabled,
      mode: config.mode,
      providerSource: config.providerSource,
      persona: this.personaBridge.getCachedStatus(config),
      hasCustomNarrator: this.hasCustomNarrator,
      customNarratorName: this.customNarratorName,
      isLlbotAiAvailable: this.hasLlbotAiProvider,
      llbotAiServices: this.listLlbotAiServices(),
      llbotAiSelected: {
        ai: config.aiModel.ai,
        model: config.aiModel.model,
      },
      isBuiltinConfigured: this.isBuiltinConfigured(config),
      model: config.model,
      contextMessages: config.contextMessages,
      isGroupCommandEnabled: config.enableGroupCommand,
      groupOverrides: stateStore.getAllOverrides(),
    }
  }

  /** Return narration runtime status after refreshing persona sync metadata asynchronously. */
  async getStatusAsync(
    config: AiNarrationConfig,
    stateStore: AiNarrationStateStore,
  ): Promise<AiNarrationRuntimeStatus> {
    const persona = await this.personaBridge.resolveStatus(config)
    return {
      ...this.getStatus(config, stateStore),
      persona,
    }
  }

  /** Generate narrated roll copy for `context`, falling back safely to the original result on error. */
  async narrate(
    context: RollNarrationContext,
    config: AiNarrationConfig,
    log?: NarrationLogger,
  ): Promise<NarrationOutcome> {
    const { enrichedContext, personaMeta, cleanOptions } = await this.resolveEnrichedContext(
      context,
      config,
      log,
    )

    let lastErrorReason: string | undefined
    let lastUsedNarrator = 'none'

    // 1. Prefer registered external AI narrator hook (`ctx.sealdice.registerRollNarrator`)
    const externalAttempt = await this.tryExternalNarrator(
      enrichedContext,
      config,
      personaMeta,
      cleanOptions,
      log,
    )
    if (externalAttempt.outcome) return externalAttempt.outcome
    if (externalAttempt.usedNarrator) lastUsedNarrator = externalAttempt.usedNarrator
    if (externalAttempt.errorReason) lastErrorReason = externalAttempt.errorReason

    // 2. Native LuckyLilliaBot `ctx.ai` provider (LuckyGemini / plugin-aiprovider)
    if (config.providerSource === 'auto' || config.providerSource === 'llbot-ai') {
      const llbotAttempt = await this.tryLlbotAiNarrator(
        enrichedContext,
        config,
        personaMeta,
        cleanOptions,
        log,
      )
      if (llbotAttempt.outcome) return llbotAttempt.outcome
      if (llbotAttempt.usedNarrator) lastUsedNarrator = llbotAttempt.usedNarrator
      if (llbotAttempt.errorReason) lastErrorReason = llbotAttempt.errorReason

      if (config.providerSource === 'llbot-ai') {
        return createFallbackOutcome(
          enrichedContext,
          personaMeta,
          lastUsedNarrator,
          lastErrorReason ?? 'LLBot AI 服务未能生成文案',
        )
      }
    }

    // 3. Built-in OpenAI-compatible HTTP endpoint (including LuckyGemini local OpenAIBridgeServer)
    return this.tryOpenAINarrator(
      enrichedContext,
      config,
      personaMeta,
      cleanOptions,
      lastUsedNarrator,
      lastErrorReason,
      log,
    )
  }

  /** Run a synthetic narration preview for the WebUI panel without sending a chat message. */
  async preview(
    input: RollNarrationPreviewInput,
    config: AiNarrationConfig,
    log?: NarrationLogger,
  ): Promise<RollNarrationPreviewOutput> {
    const mode = input.mode ?? config.mode
    const triggerCommand = input.triggerCommand ?? '.r 1d100'
    const context: RollNarrationContext = {
      botSid: 'webui:preview',
      platform: 'webui',
      targetType: 'group',
      targetId: 'preview',
      groupId: 'preview',
      groupName: input.groupName ?? '预览跑团群',
      userId: 'preview-user',
      playerName: input.playerName ?? '测试调查员',
      triggerCommand,
      originalText: input.originalText,
      mode,
      ...(input.stylePrompt ? { stylePrompt: input.stylePrompt } : {}),
      commandKind: resolvePreviewCommandKind(input, triggerCommand),
      ...(input.commandInfo ? { commandInfo: input.commandInfo } : {}),
      ...(input.ruleSystem ? { ruleSystem: input.ruleSystem } : {}),
      isHiddenRoll: false,
      recentMessages: input.recentMessages ?? [],
    }

    return this.narrate(context, config, log)
  }

  private async resolveEnrichedContext(
    context: RollNarrationContext,
    config: AiNarrationConfig,
    log?: NarrationLogger,
  ): Promise<{
    enrichedContext: RollNarrationContext
    personaMeta: PersonaMeta
    cleanOptions: CleanOutputOptions | undefined
  }> {
    let resolvedPersona: ResolvedPersonaContext | undefined = context.resolvedPersona
    if (!resolvedPersona) {
      const scanMessages = [
        context.playerName,
        context.triggerCommand,
        context.originalText,
        ...context.recentMessages.map((entry) => `${entry.nickname}: ${entry.text}`),
      ]
      const synced = await this.personaBridge.resolve(
        {
          targetType: context.targetType,
          groupId: context.groupId,
          groupName: context.groupName,
          userId: context.userId,
          userName: context.playerName,
          scanMessages,
        },
        config,
        log,
      )
      if (synced) {
        resolvedPersona = synced
      }
    }

    const enrichedContext: RollNarrationContext = resolvedPersona
      ? { ...context, resolvedPersona }
      : context
    const personaMeta: PersonaMeta = {
      personaName: resolvedPersona?.personaName ?? null,
      personaSource: resolvedPersona?.source ?? 'custom',
    }
    const cleanOptions: CleanOutputOptions | undefined = resolvedPersona
      ? {
          multiBubbleDelimiter: resolvedPersona.multiBubbleDelimiter,
          personaName: resolvedPersona.personaName,
        }
      : undefined

    return { enrichedContext, personaMeta, cleanOptions }
  }

  private async tryExternalNarrator(
    context: RollNarrationContext,
    config: AiNarrationConfig,
    personaMeta: PersonaMeta,
    cleanOptions: CleanOutputOptions | undefined,
    log?: NarrationLogger,
  ): Promise<{ outcome?: NarrationOutcome; usedNarrator?: string; errorReason?: string }> {
    if (!this.customNarrator) return {}
    const { name, handler } = this.customNarrator
    const usedNarrator = `external:${name}`
    try {
      const result = await this.runWithTimeout(
        Promise.resolve(handler(context)),
        config.timeoutMs,
        `External roll narrator "${name}" timed out after ${config.timeoutMs}ms`,
      )
      if (result !== null && result !== undefined) {
        const outcome = tryComposeOutcome(
          context,
          config,
          result,
          usedNarrator,
          personaMeta,
          cleanOptions,
        )
        if (outcome) return { outcome }
      }
      return { usedNarrator }
    } catch (err) {
      const errorReason = formatErrorMessage(err)
      log?.warn(`External roll narrator "${name}" failed: ${errorReason}`)
      return { usedNarrator, errorReason }
    }
  }

  private async tryLlbotAiNarrator(
    context: RollNarrationContext,
    config: AiNarrationConfig,
    personaMeta: PersonaMeta,
    cleanOptions: CleanOutputOptions | undefined,
    log?: NarrationLogger,
  ): Promise<{ outcome?: NarrationOutcome; usedNarrator?: string; errorReason?: string }> {
    const provider = this.aiProvider
    if (!provider) {
      return {
        usedNarrator: 'llbot-ai:unavailable',
        errorReason: '未检测到 LuckyGemini / LLBot AI 服务 (ctx.ai)',
      }
    }

    const selectedAi = config.aiModel.ai.trim() || undefined
    const selectedModel = config.aiModel.model.trim() || undefined
    const fallbackId = `llbot-ai:${selectedAi || provider.defaultName?.() || 'default'}`

    try {
      const chatResult = await this.callLlbotAiProvider(
        provider,
        context,
        config,
        selectedAi,
        selectedModel,
      )
      const narratorId = `llbot-ai:${chatResult.ai || selectedAi || 'default'}${chatResult.model ? `/${chatResult.model}` : ''}`
      const outcome = tryComposeOutcome(
        context,
        config,
        chatResult.text,
        narratorId,
        personaMeta,
        cleanOptions,
      )
      if (outcome) return { outcome }
      return {
        usedNarrator: narratorId,
        errorReason: 'LLBot AI 服务返回空内容，已回退海豹原始结果',
      }
    } catch (err) {
      const errorReason = formatErrorMessage(err)
      log?.warn(`LLBot ctx.ai roll narration failed: ${errorReason}`)
      return { usedNarrator: fallbackId, errorReason }
    }
  }

  private async tryOpenAINarrator(
    context: RollNarrationContext,
    config: AiNarrationConfig,
    personaMeta: PersonaMeta,
    cleanOptions: CleanOutputOptions | undefined,
    lastUsedNarrator: string,
    lastErrorReason: string | undefined,
    log?: NarrationLogger,
  ): Promise<NarrationOutcome> {
    if (!this.isBuiltinConfigured(config)) {
      return createFallbackOutcome(
        context,
        personaMeta,
        lastUsedNarrator,
        lastErrorReason ?? '未检测到 LuckyGemini / LLBot AI 服务，且未配置内置 OpenAI API Key',
      )
    }

    const modelTag = config.model.trim() || 'default'
    const usedNarrator = `openai:${modelTag}`
    try {
      const rawText = await this.callOpenAICompatible(context, config)
      const outcome = tryComposeOutcome(
        context,
        config,
        rawText,
        usedNarrator,
        personaMeta,
        cleanOptions,
      )
      return (
        outcome ??
        createFallbackOutcome(
          context,
          personaMeta,
          usedNarrator,
          'AI 返回空内容，已回退海豹原始结果',
        )
      )
    } catch (err) {
      const reason = formatErrorMessage(err)
      log?.warn(`Built-in AI roll narration failed, falling back to original text: ${reason}`)
      return createFallbackOutcome(context, personaMeta, usedNarrator, reason)
    }
  }

  private callLlbotAiProvider(
    provider: LLBotAiProvider,
    context: RollNarrationContext,
    config: AiNarrationConfig,
    aiName: string | undefined,
    modelName: string | undefined,
  ) {
    const messages = buildNarrationMessages(context, config)
    return withAbortTimeout(config.timeoutMs, (signal) =>
      this.runWithTimeout(
        provider.chat(messages, {
          ...(aiName ? { ai: aiName } : {}),
          ...(modelName ? { model: modelName } : {}),
          temperature: config.temperature,
          maxTokens: config.maxTokens,
          timeout: config.timeoutMs,
          signal,
        }),
        config.timeoutMs + LLBOT_AI_TIMEOUT_GRACE_MS,
        `LLBot ctx.ai timed out after ${config.timeoutMs}ms`,
      ),
    )
  }

  private callOpenAICompatible(
    context: RollNarrationContext,
    config: AiNarrationConfig,
  ): Promise<string> {
    const url = resolveChatCompletionsUrl(config.apiBaseUrl)
    const messages = buildNarrationMessages(context, config)

    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    }
    const apiKey = config.apiKey.trim()
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`
    }

    const body: Record<string, unknown> = {
      messages,
      temperature: config.temperature,
      max_tokens: config.maxTokens,
      stream: false,
    }
    const model = config.model.trim()
    if (model) {
      body.model = model
    }

    return withAbortTimeout(config.timeoutMs, async (signal) => {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      })

      if (!response.ok) {
        const errBody = await response.text().catch(() => '')
        throw new Error(
          `HTTP ${response.status}${errBody ? `: ${errBody.slice(0, MAX_ERROR_BODY_PREVIEW_CHARS)}` : ''}`,
        )
      }

      return extractMessageContent(await response.json())
    })
  }

  private async runWithTimeout<T>(promise: Promise<T>, timeoutMs: number, message: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(message)), timeoutMs)
          timer.unref?.()
        }),
      ])
    } finally {
      if (timer) clearTimeout(timer)
    }
  }
}
