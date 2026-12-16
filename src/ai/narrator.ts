import type { AiNarrationConfig } from '../config.js'
import type {
  AiNarrationRuntimeStatus,
  LLBotAiInfo,
  LLBotAiProvider,
  NarrationOutcome,
  ResolvedPersonaContext,
  RollNarrationContext,
  RollNarrationPreviewInput,
  RollNarrationResult,
  RollNarratorHandler,
} from '../types.js'
import { formatErrorMessage } from '../utils/error.js'
import { buildNarrationMessages } from './narration-prompt.js'
import {
  fetchOpenAIChatCompletion,
  isLoopbackUrl,
  resolveChatCompletionsUrl,
  runWithAbortTimeout,
} from './openai-client.js'
import {
  cleanModelOutput,
  composeFinalRollText,
  extractResultNumericAnchors,
  type CleanOutputOptions,
} from './output-guard.js'
import { LuckyGeminiPersonaBridge } from './persona-compat.js'
import { classifyCommandInfoCmd, classifyTriggerCommand } from './roll-detector.js'
import type { AiNarrationStateStore } from './state-store.js'

export {
  buildNarrationMessages,
  cleanModelOutput,
  composeFinalRollText,
  extractResultNumericAnchors,
  isLoopbackUrl,
  resolveChatCompletionsUrl,
}

const DEFAULT_CUSTOM_NARRATOR_NAME = 'custom-plugin'
const DEFAULT_AI_PROVIDER_LABEL = 'ctx.ai'
const DEFAULT_MODEL_LABEL = '默认模型'
const NARRATOR_ID_NONE = 'none'
const NARRATOR_ID_LLBOT_UNAVAILABLE = 'llbot-ai:unavailable'

const PREVIEW_DEFAULTS = {
  botSid: 'webui:preview',
  platform: 'webui',
  targetId: 'preview',
  groupId: 'preview',
  groupName: '预览跑团群',
  userId: 'preview-user',
  playerName: '测试调查员',
  triggerCommand: '.r 1d100',
} as const

/** Minimal logger surface accepted by `RollNarrationEngine.narrate` and `preview`. */
export interface NarrationLogger {
  debug?(message: string): void
  warn(message: string): void
}

interface PersonaMeta {
  personaName: string | null
  personaSource: 'lucky-gemini-runtime' | 'lucky-gemini-files' | 'custom'
}

interface NarratorAttemptResult {
  outcome?: NarrationOutcome
  usedNarrator?: string
  errorReason?: string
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

  /** Registers an external roll narrator hook and returns its unregister disposer. */
  registerNarrator(name: string, handler: RollNarratorHandler): () => void {
    const entry = { name: name.trim() || DEFAULT_CUSTOM_NARRATOR_NAME, handler }
    this.customNarrator = entry
    return () => {
      if (this.customNarrator === entry) {
        this.customNarrator = null
      }
    }
  }

  /** Attaches a LuckyLilliaBot `ctx.ai` provider and returns its detach disposer. */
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

  /** Lists models exposed by the attached `ctx.ai` provider, if any. */
  listLlbotAiServices(): LLBotAiInfo[] {
    if (!this.aiProvider) return []
    try {
      const services = this.aiProvider.list()
      return Array.isArray(services) ? services : []
    } catch {
      return []
    }
  }

  /** Reports whether the built-in OpenAI-compatible HTTP endpoint is configured and usable. */
  isBuiltinConfigured(config: AiNarrationConfig): boolean {
    const baseUrl = config.apiBaseUrl.trim()
    if (!baseUrl) return false
    // Local bridges (e.g. LuckyGemini OpenAIBridgeServer, Ollama) do not require an API key or model.
    if (isLoopbackUrl(baseUrl)) return true
    return Boolean(config.model.trim() && config.apiKey.trim())
  }

  /** Reports whether at least one narration backend is ready under `config.providerSource`. */
  hasAnyConfiguredBackend(config: AiNarrationConfig): boolean {
    if (this.hasCustomNarrator) return true
    if (config.providerSource === 'llbot-ai') return this.hasLlbotAiProvider
    if (config.providerSource === 'openai') return this.isBuiltinConfigured(config)
    return this.hasLlbotAiProvider || this.isBuiltinConfigured(config)
  }

  /** Returns a human-readable summary of the currently selected AI narration backend. */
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
        DEFAULT_AI_PROVIDER_LABEL
      const matchedService = services.find((service) => service.name === selectedAi) ?? services[0]
      const selectedModel =
        config.aiModel.model.trim() ||
        matchedService?.model ||
        matchedService?.models?.[0] ||
        DEFAULT_MODEL_LABEL
      return `LLBot AI 服务 (${selectedAi} / ${selectedModel})`
    }
    if ((source === 'auto' || source === 'openai') && this.isBuiltinConfigured(config)) {
      const modelLabel = config.model.trim() || DEFAULT_MODEL_LABEL
      return isLoopbackUrl(config.apiBaseUrl)
        ? `本地 OpenAI 桥 (${modelLabel})`
        : `内置模型 (${modelLabel})`
    }
    if (source === 'llbot-ai') {
      return '未检测到 LuckyGemini / LLBot AI 服务 (ctx.ai)'
    }
    return '未检测到可用 AI 服务（请启用 LuckyGemini 或配置 API Key）'
  }

  /** Returns synchronous narration runtime status using the cached persona summary. */
  getStatus(
    config: AiNarrationConfig,
    stateStore: AiNarrationStateStore,
  ): AiNarrationRuntimeStatus {
    return {
      isEnabled: config.enabled,
      mode: config.mode,
      providerSource: config.providerSource,
      activeBackendLabel: this.describeActiveBackend(config),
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

  /** Returns narration runtime status after refreshing persona sync metadata asynchronously. */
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

  /** Generates narrated roll copy for `context`, falling back safely to the original result on error. */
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
    let lastUsedNarrator: string = NARRATOR_ID_NONE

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

  /** Runs a synthetic narration preview for the WebUI panel without sending a chat message. */
  async preview(
    input: RollNarrationPreviewInput,
    config: AiNarrationConfig,
    log?: NarrationLogger,
  ): Promise<NarrationOutcome> {
    const mode = input.mode ?? config.mode
    const triggerCommand = input.triggerCommand ?? PREVIEW_DEFAULTS.triggerCommand
    const commandKind =
      classifyCommandInfoCmd(input.commandInfo?.cmd) ??
      classifyTriggerCommand(triggerCommand)?.kind ??
      'roll'

    const context: RollNarrationContext = {
      botSid: PREVIEW_DEFAULTS.botSid,
      platform: PREVIEW_DEFAULTS.platform,
      targetType: 'group',
      targetId: PREVIEW_DEFAULTS.targetId,
      groupId: PREVIEW_DEFAULTS.groupId,
      groupName: input.groupName ?? PREVIEW_DEFAULTS.groupName,
      userId: PREVIEW_DEFAULTS.userId,
      playerName: input.playerName ?? PREVIEW_DEFAULTS.playerName,
      triggerCommand,
      originalText: input.originalText,
      mode,
      ...(input.stylePrompt ? { stylePrompt: input.stylePrompt } : {}),
      commandKind,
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
      const syncedPersona = await this.personaBridge.resolve(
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
      if (syncedPersona) {
        resolvedPersona = syncedPersona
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
  ): Promise<NarratorAttemptResult> {
    if (!this.customNarrator) return {}
    const { name, handler } = this.customNarrator
    const usedNarrator = `external:${name}`
    try {
      const result = await runWithAbortTimeout(
        config.timeoutMs,
        `External roll narrator "${name}" timed out after ${config.timeoutMs}ms`,
        () => Promise.resolve(handler(context)),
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
      // Intermediate provider errors are logged at debug; caller emits a single warn if final outcome falls back.
      log?.debug?.(`External roll narrator "${name}" failed: ${errorReason}`)
      return { usedNarrator, errorReason }
    }
  }

  private async tryLlbotAiNarrator(
    context: RollNarrationContext,
    config: AiNarrationConfig,
    personaMeta: PersonaMeta,
    cleanOptions: CleanOutputOptions | undefined,
    log?: NarrationLogger,
  ): Promise<NarratorAttemptResult> {
    const provider = this.aiProvider
    if (!provider) {
      return {
        usedNarrator: NARRATOR_ID_LLBOT_UNAVAILABLE,
        errorReason: '未检测到 LuckyGemini / LLBot AI 服务 (ctx.ai)',
      }
    }

    const selectedAi = config.aiModel.ai.trim() || undefined
    const selectedModel = config.aiModel.model.trim() || undefined
    const fallbackId = `llbot-ai:${selectedAi || provider.defaultName?.() || 'default'}`

    try {
      const messages = buildNarrationMessages(context, config)
      const chatResult = await runWithAbortTimeout(
        config.timeoutMs,
        `LLBot ctx.ai timed out after ${config.timeoutMs}ms`,
        (signal) =>
          provider.chat(messages, {
            ...(selectedAi ? { ai: selectedAi } : {}),
            ...(selectedModel ? { model: selectedModel } : {}),
            temperature: config.temperature,
            maxTokens: config.maxTokens,
            timeout: config.timeoutMs,
            signal,
          }),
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
      log?.debug?.(`LLBot ctx.ai roll narration failed: ${errorReason}`)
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
      const messages = buildNarrationMessages(context, config)
      const rawText = await fetchOpenAIChatCompletion(this.fetchImpl, messages, config)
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
      log?.debug?.(`Built-in OpenAI roll narration failed: ${reason}`)
      return createFallbackOutcome(context, personaMeta, usedNarrator, reason)
    }
  }
}
