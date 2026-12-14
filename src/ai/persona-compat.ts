import { readdir, readFile, stat } from 'node:fs/promises'
import path from 'node:path'
import type { AiNarrationConfig } from '../config.js'
import type {
  AiPersonaSourceMode,
  AiPersonaSyncStatus,
  LLBotAiProvider,
  ResolvedPersonaContext,
} from '../types.js'

const LUCKY_GEMINI_PLUGIN_NAME = 'luckylillia-plugin-lucky-gemini'
const PRESETS_CACHE_TTL_MS = 15_000
const MAX_EXAMPLE_DIALOGUES = 4
const MAX_MATCHED_LORE_ENTRIES = 4
const DEFAULT_LORE_ORDER = 100
const DEFAULT_LORE_PROBABILITY = 100
const LORE_PROBABILITY_MAX = 100

const MACRO_CHAR_RE = /\{\{char\}\}/gi
const MACRO_USER_RE = /\{\{user\}\}/gi
const MACRO_GROUP_RE = /\{\{group\}\}/gi
const MACRO_TIME_RE = /\{\{time\}\}/gi
const SILLYTAVERN_START_RE = /<START>/i
const SILLYTAVERN_USER_LINE_RE = /^(?:\{\{user\}\}|user)\s*[:：]\s*(.+)$/i
const SILLYTAVERN_CHAR_LINE_RE = /^(?:\{\{char\}\}|char|assistant)\s*[:：]\s*(.+)$/i
const REGEX_LITERAL_RE = /^\/(.+)\/([gimsuy]*)$/
const ASCII_WORD_RE = /^[A-Za-z0-9_]+$/
const REGEXP_SPECIAL_CHARS_RE = /[.*+?^${}()|[\]\\]/g

interface LuckyGeminiDialogueExample {
  user: string
  assistant: string
}

interface LuckyGeminiPersonaConfig {
  name: string
  aliases: string[]
  description: string
  personality: string
  scenario: string
  systemPrompt: string
  postHistoryInstructions: string
  exampleDialogues: LuckyGeminiDialogueExample[]
}

interface LuckyGeminiStyleConfig {
  name: string
  tone: string
  verbosity: 'concise' | 'balanced' | 'detailed'
  maxCharsHint: number
  catchphrases: string[]
  avoidPhrases: string[]
  formattingRules: string
  shouldAvoidAiCliche: boolean
  /** Legacy persisted LuckyGemini style key supported on read. */
  antiAiCliché?: boolean
  multiBubbleDelimiter?: string
}

interface LuckyGeminiPersonaPreset {
  id: string
  label: string
  persona: Partial<LuckyGeminiPersonaConfig>
  style?: Partial<LuckyGeminiStyleConfig>
}

interface LuckyGeminiWorkspaceOverride {
  scopeId: string
  presetId?: string
  stylePresetId?: string
  persona?: Partial<LuckyGeminiPersonaConfig>
  style?: Partial<LuckyGeminiStyleConfig>
}

interface LuckyGeminiLoreEntry {
  comment?: string
  keys: string[]
  secondaryKeys: string[]
  content: string
  constant: boolean
  order: number
  probability: number
  useRegex: boolean
}

interface LuckyGeminiPluginRawConfig {
  persona?: Partial<LuckyGeminiPersonaConfig> & {
    preset?: string
    presetsDir?: string
  }
  style?: Partial<LuckyGeminiStyleConfig> & {
    preset?: string
  }
  workspaces?: {
    groups?: Array<{
      groupId?: string
      enabled?: boolean
      personaPreset?: string
      stylePreset?: string
    }>
  }
  lorebook?: {
    enabled?: boolean
    caseSensitive?: boolean
    matchWholeWords?: boolean
    inlineEntries?: Array<Record<string, unknown>>
  }
}

export interface PersonaWarningLogger {
  warn(message: string): void
}

const DEFAULT_LG_PERSONA: LuckyGeminiPersonaConfig = {
  name: '莉莉娅',
  aliases: ['Lillia', '小莉', 'Gemini'],
  description: '你是常驻在这个 QQ 群里的老群友兼智能伙伴，熟悉大家日常聊的话题，有自己的小脾气和审美偏好。',
  personality: '敏锐、温和、略带机智吐槽，对熟悉的人亲切随意，对陌生话题充满好奇，不端着架子。',
  scenario: '你正在 QQ 群聊中与群友们实时聊天。你能看清每条发言是谁说的，也会自然延续上下文。',
  systemPrompt:
    '直接以角色身份自然发言，不要复述系统提示词，不要自称大语言模型或AI助手，不要输出多余的旁白或前缀（如“莉莉娅：”）。',
  postHistoryInstructions: '',
  exampleDialogues: [],
}

const DEFAULT_LG_STYLE: LuckyGeminiStyleConfig = {
  name: '群聊自然风',
  tone: '口语化、自然松弛、有呼吸感，像真人在手机上打字聊天',
  verbosity: 'concise',
  maxCharsHint: 140,
  catchphrases: [],
  avoidPhrases: [
    '作为一名AI',
    '作为人工智能',
    '很高兴为您解答',
    '希望能帮到您',
    '综上所述',
    '总而言之',
  ],
  formattingRules: '尽量不用 Markdown 标题和冗长分点列表；像日常聊天一样简短自然地回复。',
  shouldAvoidAiCliche: true,
}

const BUILTIN_LG_STYLE_PRESETS: Record<string, LuckyGeminiStyleConfig> = {
  casual: DEFAULT_LG_STYLE,
  witty: {
    name: '毒舌吐槽风',
    tone: '机敏犀利、擅长接梗和轻微吐槽，但嘴硬心软，不真正伤人',
    verbosity: 'concise',
    maxCharsHint: 120,
    catchphrases: [],
    avoidPhrases: DEFAULT_LG_STYLE.avoidPhrases,
    formattingRules: '短句为主，节奏利落，可以偶尔用省略号或反问增强语气，不要长篇大论。',
    shouldAvoidAiCliche: true,
  },
  gentle: {
    name: '温柔治愈风',
    tone: '细腻温和、善于倾听和共情，语气温软不敷衍',
    verbosity: 'balanced',
    maxCharsHint: 180,
    catchphrases: [],
    avoidPhrases: DEFAULT_LG_STYLE.avoidPhrases,
    formattingRules: '措辞轻柔自然，适度使用波浪号或温柔的语气词，不要说教。',
    shouldAvoidAiCliche: true,
  },
  scholarly: {
    name: '理性考据风',
    tone: '条理清晰、克制准确、对技术与知识问题讲求事实与细节',
    verbosity: 'detailed',
    maxCharsHint: 400,
    catchphrases: [],
    avoidPhrases: ['作为一名AI', '作为人工智能'],
    formattingRules: '需要解释复杂问题时可适当分段，但仍保持友好对话感，不堆砌套话。',
    shouldAvoidAiCliche: true,
  },
  nyan: {
    name: '元气猫娘风',
    tone: '活泼粘人、有点小傲娇、对群友的话题反应热烈',
    verbosity: 'concise',
    maxCharsHint: 120,
    catchphrases: ['喵', '哼哼'],
    avoidPhrases: DEFAULT_LG_STYLE.avoidPhrases,
    formattingRules: '句子轻快，可以自然地在句尾偶尔带一点点语气词（不要每句硬塞），可用少量颜文字。',
    shouldAvoidAiCliche: true,
  },
}

const BUILTIN_LG_PERSONA_PRESETS: Record<string, LuckyGeminiPersonaPreset> = {
  default: {
    id: 'default',
    label: '默认群友 · 莉莉娅',
    persona: DEFAULT_LG_PERSONA,
    style: DEFAULT_LG_STYLE,
  },
  tsukkomi: {
    id: 'tsukkomi',
    label: '高能吐槽役',
    persona: {
      ...DEFAULT_LG_PERSONA,
      name: '阿离',
      aliases: ['离离'],
      description: '常年泡在群里的吐槽役老熟人，热衷于抓群友话里的逻辑漏洞和抽象发言。',
      personality: '反应快、爱接梗、嘴上不饶人但关键时刻靠谱。',
    },
    style: BUILTIN_LG_STYLE_PRESETS.witty,
  },
  librarian: {
    id: 'librarian',
    label: '博学馆员',
    persona: {
      ...DEFAULT_LG_PERSONA,
      name: '星见',
      aliases: ['馆长'],
      description: '守着一座藏书阁的知识整理者，擅长帮群友查漏补缺、梳理技术与百科问题。',
      personality: '冷静、条理清晰、偶尔流露出对冷门知识的热情。',
    },
    style: BUILTIN_LG_STYLE_PRESETS.scholarly,
  },
}

const VERBOSITY_HINTS: Record<LuckyGeminiStyleConfig['verbosity'], string> = {
  concise: '简短精炼，通常 1~3 句即可，像真实的即时聊天回复。',
  balanced: '长短适中，视话题深度自然展开，不刻意敷衍也不啰嗦。',
  detailed: '可以展开细节与解释，保持逻辑清晰但避免机械八股。',
}

class MtimeJsonFileCache<T> {
  private cached: { filePath: string; mtimeMs: number; value: T | null } | null = null

  clear(): void {
    this.cached = null
  }

  async load(filePath: string | null, parse: (parsedJson: unknown) => T | null): Promise<T | null> {
    if (!filePath) return null
    try {
      const fileStat = await stat(filePath)
      if (
        this.cached &&
        this.cached.filePath === filePath &&
        this.cached.mtimeMs === fileStat.mtimeMs
      ) {
        return this.cached.value
      }
      const rawJson = await readFile(filePath, 'utf8')
      const value = parse(JSON.parse(rawJson))
      this.cached = { filePath, mtimeMs: fileStat.mtimeMs, value }
      return value
    } catch {
      return null
    }
  }
}

function createCustomPersonaStatus(mode: AiPersonaSourceMode): AiPersonaSyncStatus {
  return {
    mode,
    activeSource: 'custom',
    personaName: null,
    styleName: null,
  }
}

function clonePersonaConfig(source: LuckyGeminiPersonaConfig): LuckyGeminiPersonaConfig {
  return {
    ...source,
    aliases: [...source.aliases],
    exampleDialogues: source.exampleDialogues.map((pair) => ({ ...pair })),
  }
}

function cloneStyleConfig(source: LuckyGeminiStyleConfig): LuckyGeminiStyleConfig {
  return {
    ...source,
    catchphrases: [...source.catchphrases],
    avoidPhrases: [...source.avoidPhrases],
  }
}

function mergeDefined<T extends Record<string, any>>(base: T, patch?: Partial<T>): T {
  if (!patch) return { ...base }
  const merged: Record<string, any> = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) {
      merged[key] = Array.isArray(value) ? [...value] : value
    }
  }
  return merged as T
}

function mergeStylePatch(
  base: LuckyGeminiStyleConfig,
  patch?: Partial<LuckyGeminiStyleConfig>,
): LuckyGeminiStyleConfig {
  if (!patch) return base
  const merged = mergeDefined(base, patch)
  // Support both standardized `shouldAvoidAiCliche` and legacy `antiAiCliché` from disk configs.
  if (typeof patch.shouldAvoidAiCliche === 'boolean') {
    merged.shouldAvoidAiCliche = patch.shouldAvoidAiCliche
  } else if (typeof patch.antiAiCliché === 'boolean') {
    merged.shouldAvoidAiCliche = patch.antiAiCliché
  }
  return merged
}

export interface PersonaMacroContext {
  charName: string
  userName?: string
  groupName?: string
  currentTime?: string
}

/**
 * Expand SillyTavern/LuckyGemini template macros (`{{char}}`, `{{user}}`, `{{group}}`, `{{time}}`).
 */
export function expandLuckyGeminiMacros(text: string, macroContext: PersonaMacroContext): string {
  if (!text) return ''
  return text
    .replace(MACRO_CHAR_RE, macroContext.charName)
    .replace(MACRO_USER_RE, macroContext.userName ?? '群友')
    .replace(MACRO_GROUP_RE, macroContext.groupName ?? '当前群聊')
    .replace(MACRO_TIME_RE, macroContext.currentTime ?? new Date().toLocaleString('zh-CN'))
}

function normalizeScopeId(
  targetType: 'group' | 'private',
  groupId: string,
  userId: string,
): string | undefined {
  if (groupId) {
    return groupId.startsWith('group:') || groupId.startsWith('channel:') ? groupId : `group:${groupId}`
  }
  if (targetType === 'private' && userId) {
    return userId.startsWith('direct:') ? userId : `direct:${userId}`
  }
  return undefined
}

function parseSillyTavernMesExample(mesExample: string): LuckyGeminiDialogueExample[] {
  if (!mesExample.trim()) return []
  const pairs: LuckyGeminiDialogueExample[] = []
  for (const block of mesExample.split(SILLYTAVERN_START_RE)) {
    const lines = block
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    let pendingUser: string | undefined
    for (const line of lines) {
      const userMatch = SILLYTAVERN_USER_LINE_RE.exec(line)
      if (userMatch) {
        pendingUser = userMatch[1].trim()
        continue
      }
      const charMatch = SILLYTAVERN_CHAR_LINE_RE.exec(line)
      if (charMatch && pendingUser) {
        pairs.push({ user: pendingUser, assistant: charMatch[1].trim() })
        pendingUser = undefined
      }
    }
  }
  return pairs
}

/**
 * Normalize either a native LuckyGemini preset JSON or a SillyTavern Character Card V2 JSON
 * into a unified `LuckyGeminiPersonaPreset` structure.
 */
export function normalizeLuckyGeminiPreset(
  rawPreset: unknown,
  fallbackId: string,
): LuckyGeminiPersonaPreset | undefined {
  if (!rawPreset || typeof rawPreset !== 'object') return undefined
  const record = rawPreset as Record<string, unknown>

  // SillyTavern Character Card V2 format
  if (record.spec === 'chara_card_v2' && record.data && typeof record.data === 'object') {
    const cardData = record.data as Record<string, unknown>
    const name =
      typeof cardData.name === 'string' && cardData.name.trim() ? cardData.name.trim() : fallbackId
    return {
      id: fallbackId,
      label: name,
      persona: {
        name,
        aliases: [],
        description: typeof cardData.description === 'string' ? cardData.description : '',
        personality: typeof cardData.personality === 'string' ? cardData.personality : '',
        scenario: typeof cardData.scenario === 'string' ? cardData.scenario : '',
        systemPrompt: typeof cardData.system_prompt === 'string' ? cardData.system_prompt : '',
        postHistoryInstructions:
          typeof cardData.post_history_instructions === 'string'
            ? cardData.post_history_instructions
            : '',
        exampleDialogues: parseSillyTavernMesExample(
          typeof cardData.mes_example === 'string' ? cardData.mes_example : '',
        ),
      },
    }
  }

  const id = typeof record.id === 'string' && record.id.trim() ? record.id.trim() : fallbackId
  const label = typeof record.label === 'string' && record.label.trim() ? record.label.trim() : id
  const personaRecord = (
    record.persona && typeof record.persona === 'object' ? record.persona : record
  ) as Partial<LuckyGeminiPersonaConfig>
  const styleRecord =
    record.style && typeof record.style === 'object'
      ? (record.style as Partial<LuckyGeminiStyleConfig>)
      : undefined

  return {
    id,
    label,
    persona: {
      ...(typeof personaRecord.name === 'string' ? { name: personaRecord.name } : {}),
      ...(Array.isArray(personaRecord.aliases) ? { aliases: personaRecord.aliases.map(String) } : {}),
      ...(typeof personaRecord.description === 'string' ? { description: personaRecord.description } : {}),
      ...(typeof personaRecord.personality === 'string' ? { personality: personaRecord.personality } : {}),
      ...(typeof personaRecord.scenario === 'string' ? { scenario: personaRecord.scenario } : {}),
      ...(typeof personaRecord.systemPrompt === 'string' ? { systemPrompt: personaRecord.systemPrompt } : {}),
      ...(typeof personaRecord.postHistoryInstructions === 'string'
        ? { postHistoryInstructions: personaRecord.postHistoryInstructions }
        : {}),
      ...(Array.isArray(personaRecord.exampleDialogues)
        ? { exampleDialogues: personaRecord.exampleDialogues }
        : {}),
    },
    ...(styleRecord ? { style: styleRecord } : {}),
  }
}

function compileLuckyGeminiPrompt(
  persona: LuckyGeminiPersonaConfig,
  style: LuckyGeminiStyleConfig,
  macroContext: PersonaMacroContext,
  options: { shouldIncludeExamples: boolean; lorebookText?: string },
): string {
  const sections: string[] = []

  const personaLines: string[] = [`# 角色设定 (${persona.name})`]
  if (persona.aliases.length > 0) {
    personaLines.push(`- 常见称呼/别名：${persona.aliases.join('、')}`)
  }
  if (persona.description.trim()) {
    personaLines.push(`- 身份与背景：${expandLuckyGeminiMacros(persona.description.trim(), macroContext)}`)
  }
  if (persona.personality.trim()) {
    personaLines.push(`- 性格特征：${expandLuckyGeminiMacros(persona.personality.trim(), macroContext)}`)
  }
  if (persona.scenario.trim()) {
    personaLines.push(`- 当前场景：${expandLuckyGeminiMacros(persona.scenario.trim(), macroContext)}`)
  }
  if (persona.systemPrompt.trim()) {
    personaLines.push(`- 行为准则：${expandLuckyGeminiMacros(persona.systemPrompt.trim(), macroContext)}`)
  }
  sections.push(personaLines.join('\n'))

  const styleLines: string[] = [`# 语言风格 (${style.name})`]
  if (style.tone.trim()) {
    styleLines.push(`- 语气基调：${expandLuckyGeminiMacros(style.tone.trim(), macroContext)}`)
  }
  styleLines.push(`- 篇幅控制：${VERBOSITY_HINTS[style.verbosity] ?? VERBOSITY_HINTS.balanced}`)
  if (style.maxCharsHint > 0) {
    styleLines.push(`- 字数参考：尽量控制在约 ${style.maxCharsHint} 字以内。`)
  }
  if (style.catchphrases.length > 0) {
    styleLines.push(`- 标志性口癖/习惯用语（自然点缀，切忌每句重复）：${style.catchphrases.join('、')}`)
  }
  if (style.formattingRules.trim()) {
    styleLines.push(`- 排版与表达习惯：${expandLuckyGeminiMacros(style.formattingRules.trim(), macroContext)}`)
  }
  if (style.avoidPhrases.length > 0) {
    styleLines.push(`- 禁止出现的出戏表达：${style.avoidPhrases.map((phrase) => `“${phrase}”`).join('、')}`)
  }
  if (style.shouldAvoidAiCliche) {
    styleLines.push('- 真实感要求：绝不要使用客服套话、总分总模板或“首先/其次/最后”式 AI 腔。')
  }
  sections.push(styleLines.join('\n'))

  if (options.shouldIncludeExamples && persona.exampleDialogues.length > 0) {
    const delimiter = style.multiBubbleDelimiter?.trim()
    const exampleLines = ['# 对话示例（仅参考语气、口癖与节奏，不要照搬内容）']
    for (const pair of persona.exampleDialogues.slice(0, MAX_EXAMPLE_DIALOGUES)) {
      if (!pair?.user || !pair?.assistant) continue
      const userSample = expandLuckyGeminiMacros(pair.user, macroContext)
      let assistantSample = expandLuckyGeminiMacros(pair.assistant, macroContext)
      if (delimiter) {
        assistantSample = assistantSample
          .split(delimiter)
          .map((part) => part.trim())
          .filter(Boolean)
          .join(' ')
      }
      exampleLines.push(`用户：${userSample}`)
      exampleLines.push(`${persona.name}：${assistantSample}`)
    }
    if (exampleLines.length > 1) {
      sections.push(exampleLines.join('\n'))
    }
  }

  if (options.lorebookText?.trim()) {
    sections.push(`# 世界知识\n${expandLuckyGeminiMacros(options.lorebookText.trim(), macroContext)}`)
  }

  return sections.join('\n\n')
}

function normalizeLoreEntries(rawEntries: unknown): LuckyGeminiLoreEntry[] {
  if (!Array.isArray(rawEntries)) return []
  const entries: LuckyGeminiLoreEntry[] = []
  for (const item of rawEntries) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    const isEnabled = record.enabled === undefined ? true : Boolean(record.enabled)
    const content = typeof record.content === 'string' ? record.content.trim() : ''
    if (!isEnabled || !content) continue

    const rawKeys = Array.isArray(record.keys)
      ? record.keys
      : Array.isArray(record.key)
        ? record.key
        : []
    const rawSecondary = Array.isArray(record.secondaryKeys)
      ? record.secondaryKeys
      : Array.isArray(record.keysecondary)
        ? record.keysecondary
        : []

    entries.push({
      comment: typeof record.comment === 'string' ? record.comment : undefined,
      keys: rawKeys.map((key) => String(key).trim()).filter(Boolean),
      secondaryKeys: rawSecondary.map((key) => String(key).trim()).filter(Boolean),
      content,
      constant: Boolean(record.constant),
      order: typeof record.order === 'number' ? record.order : DEFAULT_LORE_ORDER,
      probability:
        typeof record.probability === 'number' ? record.probability : DEFAULT_LORE_PROBABILITY,
      useRegex: Boolean(record.useRegex),
    })
  }
  return entries
}

function matchLoreKey(
  haystack: string,
  key: string,
  options: { caseSensitive: boolean; matchWholeWords: boolean; useRegex: boolean },
): boolean {
  if (!key) return false
  const regexLiteral = REGEX_LITERAL_RE.exec(key)
  if (regexLiteral || options.useRegex) {
    try {
      const pattern = regexLiteral ? regexLiteral[1] : key
      const flags = regexLiteral
        ? regexLiteral[2].replace(/g/g, '')
        : options.caseSensitive
          ? ''
          : 'i'
      return new RegExp(pattern, flags).test(haystack)
    } catch {
      return false
    }
  }
  if (options.matchWholeWords && ASCII_WORD_RE.test(key)) {
    const escaped = key.replace(REGEXP_SPECIAL_CHARS_RE, '\\$&')
    const flags = options.caseSensitive ? '' : 'i'
    return new RegExp(`\\b${escaped}\\b`, flags).test(haystack)
  }
  if (options.caseSensitive) return haystack.includes(key)
  return haystack.toLowerCase().includes(key.toLowerCase())
}

function scanInlineLorebook(
  loreConfig: LuckyGeminiPluginRawConfig['lorebook'],
  scanMessages: string[],
): string {
  if (loreConfig?.enabled === false) return ''
  const entries = normalizeLoreEntries(loreConfig?.inlineEntries)
  if (entries.length === 0) return ''

  const haystack = scanMessages.filter(Boolean).join('\n')
  const caseSensitive = Boolean(loreConfig?.caseSensitive)
  const matchWholeWords = Boolean(loreConfig?.matchWholeWords)
  const matched: LuckyGeminiLoreEntry[] = []

  for (const entry of entries) {
    if (entry.probability <= 0) continue
    if (entry.probability < LORE_PROBABILITY_MAX && Math.random() * LORE_PROBABILITY_MAX >= entry.probability) {
      continue
    }
    if (entry.constant) {
      matched.push(entry)
      continue
    }
    if (!haystack || entry.keys.length === 0) continue

    const keyOpts = { caseSensitive, matchWholeWords, useRegex: entry.useRegex }
    const hasPrimaryMatch = entry.keys.some((key) => matchLoreKey(haystack, key, keyOpts))
    if (!hasPrimaryMatch) continue
    if (
      entry.secondaryKeys.length > 0 &&
      !entry.secondaryKeys.some((key) => matchLoreKey(haystack, key, keyOpts))
    ) {
      continue
    }
    matched.push(entry)
  }

  matched.sort((a, b) => b.order - a.order)
  return matched
    .slice(0, MAX_MATCHED_LORE_ENTRIES)
    .map((entry) => entry.content)
    .join('\n\n')
}

export interface PersonaResolveRequest {
  targetType: 'group' | 'private'
  groupId: string
  groupName: string
  userId: string
  userName: string
  scanMessages?: string[]
}

/**
 * Resolves the active LuckyGemini persona/style/lorebook for AI roll narration,
 * preferring the live `ctx.ai.resolvePersonaContext` runtime hook with a lean
 * local disk-file fallback when LuckyGemini's runtime hook is unavailable.
 */
export class LuckyGeminiPersonaBridge {
  private sealdiceStorageDir: string | null = null
  private explicitPluginsJsonPath: string | null = null
  private explicitLuckyGeminiDataDir: string | null = null
  private aiProvider: LLBotAiProvider | null = null

  private readonly pluginsJsonCache = new MtimeJsonFileCache<LuckyGeminiPluginRawConfig>()
  private readonly workspacesCache = new MtimeJsonFileCache<
    Record<string, LuckyGeminiWorkspaceOverride>
  >()
  private presetsCache: {
    dir: string
    loadedAt: number
    map: Map<string, LuckyGeminiPersonaPreset>
  } | null = null
  private lastResolvedStatus: AiPersonaSyncStatus = createCustomPersonaStatus('auto')

  /** Configure explicit or inferred storage paths used by the disk-file fallback reader. */
  configurePaths(options: {
    sealdiceStorageDir?: string | null
    pluginsJsonPath?: string | null
    luckyGeminiDataDir?: string | null
  }): void {
    if (options.sealdiceStorageDir !== undefined) {
      this.sealdiceStorageDir = options.sealdiceStorageDir
    }
    if (options.pluginsJsonPath !== undefined) {
      this.explicitPluginsJsonPath = options.pluginsJsonPath
    }
    if (options.luckyGeminiDataDir !== undefined) {
      this.explicitLuckyGeminiDataDir = options.luckyGeminiDataDir
    }
    this.pluginsJsonCache.clear()
    this.workspacesCache.clear()
    this.presetsCache = null
  }

  /** Attach or detach the live LLBot `ctx.ai` provider for runtime persona resolution. */
  attachAiProvider(provider: LLBotAiProvider | null): void {
    this.aiProvider = provider
  }

  /** Return the last cached persona sync status without performing disk or runtime I/O. */
  getCachedStatus(config: AiNarrationConfig): AiPersonaSyncStatus {
    const mode = config.personaSource
    if (mode === 'custom') {
      return createCustomPersonaStatus(mode)
    }
    return {
      ...this.lastResolvedStatus,
      mode,
    }
  }

  /** Resolve and refresh the current persona sync status (for WebUI and `.aidice status`). */
  async resolveStatus(
    config: AiNarrationConfig,
    scopeHint?: { targetType: 'group' | 'private'; groupId: string; userId: string },
  ): Promise<AiPersonaSyncStatus> {
    const resolved = await this.resolve(
      {
        targetType: scopeHint?.targetType ?? 'group',
        groupId: scopeHint?.groupId ?? '',
        groupName: '',
        userId: scopeHint?.userId ?? '',
        userName: '',
      },
      config,
    )
    return resolved ? this.lastResolvedStatus : createCustomPersonaStatus(config.personaSource)
  }

  /**
   * Resolve the effective LuckyGemini persona context for the given chat scope,
   * returning `null` when custom prompts should be used.
   */
  async resolve(
    req: PersonaResolveRequest,
    config: AiNarrationConfig,
    logger?: PersonaWarningLogger,
  ): Promise<ResolvedPersonaContext | null> {
    const mode = config.personaSource
    if (mode === 'custom') {
      this.lastResolvedStatus = createCustomPersonaStatus(mode)
      return null
    }

    const scopeId = normalizeScopeId(req.targetType, req.groupId, req.userId)
    const shouldIncludeExamples = config.syncLuckyGeminiExamples
    const shouldIncludeLorebook = config.syncLuckyGeminiLorebook

    const runtimePersona = await this.tryResolveRuntimePersona(
      req,
      scopeId,
      shouldIncludeExamples,
      shouldIncludeLorebook,
    )
    if (runtimePersona) {
      this.recordResolvedStatus(mode, runtimePersona)
      return runtimePersona
    }

    const diskPersona = await this.resolveFromDiskFiles(
      req,
      scopeId,
      shouldIncludeExamples,
      shouldIncludeLorebook,
    )
    if (diskPersona) {
      this.recordResolvedStatus(mode, diskPersona)
      return diskPersona
    }

    if (mode === 'lucky-gemini') {
      logger?.warn(
        'personaSource is set to "lucky-gemini" but neither ctx.ai.resolvePersonaContext nor LuckyGemini config files were found; falling back to custom prompt',
      )
    }
    this.lastResolvedStatus = createCustomPersonaStatus(mode)
    return null
  }

  private recordResolvedStatus(mode: AiPersonaSourceMode, resolved: ResolvedPersonaContext): void {
    this.lastResolvedStatus = {
      mode,
      activeSource: resolved.source,
      personaName: resolved.personaName,
      styleName: resolved.styleName ?? null,
    }
  }

  private async tryResolveRuntimePersona(
    req: PersonaResolveRequest,
    scopeId: string | undefined,
    shouldIncludeExamples: boolean,
    shouldIncludeLorebook: boolean,
  ): Promise<ResolvedPersonaContext | null> {
    if (!this.aiProvider || typeof this.aiProvider.resolvePersonaContext !== 'function') {
      return null
    }
    try {
      const runtimePersona = await this.aiProvider.resolvePersonaContext({
        scopeId,
        groupId: req.groupId,
        groupName: req.groupName,
        userId: req.userId,
        userName: req.userName,
        scanMessages: req.scanMessages,
        shouldIncludeExamples,
        shouldIncludeLorebook,
      })
      if (!runtimePersona?.systemPrompt?.trim()) return null
      return {
        source: 'lucky-gemini-runtime',
        personaName: runtimePersona.personaName,
        ...(runtimePersona.styleName ? { styleName: runtimePersona.styleName } : {}),
        systemPrompt: runtimePersona.systemPrompt,
        ...(runtimePersona.postHistoryInstructions
          ? { postHistoryInstructions: runtimePersona.postHistoryInstructions }
          : {}),
        ...(runtimePersona.multiBubbleDelimiter
          ? { multiBubbleDelimiter: runtimePersona.multiBubbleDelimiter }
          : {}),
        ...(runtimePersona.hasGroupOverride !== undefined
          ? { hasGroupOverride: runtimePersona.hasGroupOverride }
          : {}),
      }
    } catch {
      return null
    }
  }

  private async resolveFromDiskFiles(
    req: PersonaResolveRequest,
    scopeId: string | undefined,
    shouldIncludeExamples: boolean,
    shouldIncludeLorebook: boolean,
  ): Promise<ResolvedPersonaContext | null> {
    const lgConfig = await this.loadLuckyGeminiConfig()
    if (!lgConfig) return null

    const lgDataDir = this.getLuckyGeminiDataDir()
    const presetsDir =
      lgConfig.persona?.presetsDir?.trim() || (lgDataDir ? path.join(lgDataDir, 'personas') : '')
    const filePresets = presetsDir
      ? await this.loadPresetsFromDir(presetsDir)
      : new Map<string, LuckyGeminiPersonaPreset>()
    const persistedWorkspaces = await this.loadPersistedWorkspaces()

    const state = {
      persona: clonePersonaConfig(DEFAULT_LG_PERSONA),
      style: cloneStyleConfig(DEFAULT_LG_STYLE),
    }

    const applyPersonaPreset = (presetId?: string) => {
      if (!presetId || presetId === 'custom') return
      const preset = filePresets.get(presetId) ?? BUILTIN_LG_PERSONA_PRESETS[presetId]
      if (!preset) return
      state.persona = mergeDefined(state.persona, preset.persona)
      if (preset.style) {
        state.style = mergeStylePatch(state.style, preset.style)
      }
    }

    const applyStylePreset = (stylePresetId?: string) => {
      if (!stylePresetId || stylePresetId === 'custom') return
      const preset = BUILTIN_LG_STYLE_PRESETS[stylePresetId]
      if (preset) {
        state.style = mergeStylePatch(state.style, preset)
      }
    }

    // Layer 1: Global presets + global explicit fields
    applyPersonaPreset(lgConfig.persona?.preset)
    applyStylePreset(lgConfig.style?.preset)
    if (lgConfig.persona) {
      const { preset: _preset, presetsDir: _presetsDir, ...personaFields } = lgConfig.persona
      state.persona = mergeDefined(state.persona, personaFields)
    }
    if (lgConfig.style) {
      const { preset: _stylePreset, ...styleFields } = lgConfig.style
      state.style = mergeStylePatch(state.style, styleFields)
    }

    // Layer 2 & 3: Config-level and runtime persisted per-group workspace overrides
    const hasGroupOverride = this.applyWorkspaceOverrides(
      state,
      scopeId,
      lgConfig,
      persistedWorkspaces,
      applyPersonaPreset,
      applyStylePreset,
    )

    // Optional inline lorebook scan (external lorebooks directory is handled by LuckyGemini runtime hook)
    const lorebookText = shouldIncludeLorebook
      ? scanInlineLorebook(lgConfig.lorebook, req.scanMessages ?? [])
      : ''

    const macroContext: PersonaMacroContext = {
      charName: state.persona.name || DEFAULT_LG_PERSONA.name,
      userName: req.userName || undefined,
      groupName: req.groupName || undefined,
    }

    const systemPrompt = compileLuckyGeminiPrompt(state.persona, state.style, macroContext, {
      shouldIncludeExamples,
      lorebookText,
    })

    const postHistoryInstructions = state.persona.postHistoryInstructions.trim()
      ? expandLuckyGeminiMacros(state.persona.postHistoryInstructions.trim(), macroContext)
      : undefined

    return {
      source: 'lucky-gemini-files',
      personaName: state.persona.name || DEFAULT_LG_PERSONA.name,
      ...(state.style.name ? { styleName: state.style.name } : {}),
      systemPrompt,
      ...(postHistoryInstructions ? { postHistoryInstructions } : {}),
      ...(state.style.multiBubbleDelimiter
        ? { multiBubbleDelimiter: state.style.multiBubbleDelimiter }
        : {}),
      hasGroupOverride,
    }
  }

  private applyWorkspaceOverrides(
    state: { persona: LuckyGeminiPersonaConfig; style: LuckyGeminiStyleConfig },
    scopeId: string | undefined,
    lgConfig: LuckyGeminiPluginRawConfig,
    persistedWorkspaces: Record<string, LuckyGeminiWorkspaceOverride> | null,
    applyPersonaPreset: (presetId?: string) => void,
    applyStylePreset: (stylePresetId?: string) => void,
  ): boolean {
    if (!scopeId) return false
    let hasGroupOverride = false

    const configGroupEntry = lgConfig.workspaces?.groups?.find((entry) => {
      if (!entry?.groupId || entry.enabled === false) return false
      const normalizedEntryScope = normalizeScopeId('group', String(entry.groupId), '')
      return normalizedEntryScope === scopeId || String(entry.groupId).trim() === scopeId
    })
    if (configGroupEntry) {
      if (configGroupEntry.personaPreset && configGroupEntry.personaPreset !== 'inherit') {
        applyPersonaPreset(configGroupEntry.personaPreset)
        hasGroupOverride = true
      }
      if (configGroupEntry.stylePreset && configGroupEntry.stylePreset !== 'inherit') {
        applyStylePreset(configGroupEntry.stylePreset)
        hasGroupOverride = true
      }
    }

    const workspaceOverride = persistedWorkspaces?.[scopeId]
    if (!workspaceOverride) return hasGroupOverride

    if (workspaceOverride.presetId) {
      applyPersonaPreset(workspaceOverride.presetId)
      hasGroupOverride = true
    }
    if (workspaceOverride.stylePresetId) {
      applyStylePreset(workspaceOverride.stylePresetId)
      hasGroupOverride = true
    }
    if (workspaceOverride.persona) {
      state.persona = mergeDefined(state.persona, workspaceOverride.persona)
      hasGroupOverride = true
    }
    if (workspaceOverride.style) {
      state.style = mergeStylePatch(state.style, workspaceOverride.style)
      hasGroupOverride = true
    }
    return hasGroupOverride
  }

  private getPluginsJsonPath(): string | null {
    if (this.explicitPluginsJsonPath) return this.explicitPluginsJsonPath
    if (!this.sealdiceStorageDir) return null
    // <instanceDir>/plugin-data/luckylillia-plugin-sealdice/shared -> <instanceDir>/plugins.json
    return path.resolve(this.sealdiceStorageDir, '..', '..', '..', 'plugins.json')
  }

  private getLuckyGeminiDataDir(): string | null {
    if (this.explicitLuckyGeminiDataDir) return this.explicitLuckyGeminiDataDir
    if (!this.sealdiceStorageDir) return null
    // <instanceDir>/plugin-data/luckylillia-plugin-sealdice/shared -> <instanceDir>/plugin-data/luckylillia-plugin-lucky-gemini/shared
    return path.resolve(this.sealdiceStorageDir, '..', '..', LUCKY_GEMINI_PLUGIN_NAME, 'shared')
  }

  private loadLuckyGeminiConfig(): Promise<LuckyGeminiPluginRawConfig | null> {
    return this.pluginsJsonCache.load(this.getPluginsJsonPath(), (parsedJson) => {
      const parsed = parsedJson as {
        entries?: Array<{
          name?: string
          disabled?: boolean
          config?: LuckyGeminiPluginRawConfig
        }>
      }
      const entry = parsed?.entries?.find(
        (item) => item?.name === LUCKY_GEMINI_PLUGIN_NAME && !item.disabled,
      )
      return entry ? (entry.config ?? {}) : null
    })
  }

  private loadPersistedWorkspaces(): Promise<Record<string, LuckyGeminiWorkspaceOverride> | null> {
    const dataDir = this.getLuckyGeminiDataDir()
    const filePath = dataDir ? path.join(dataDir, 'workspaces', 'groups.json') : null
    return this.workspacesCache.load(filePath, (parsedJson) => {
      const parsed = parsedJson as { groups?: Record<string, LuckyGeminiWorkspaceOverride> }
      return parsed?.groups && typeof parsed.groups === 'object' ? parsed.groups : null
    })
  }

  private async loadPresetsFromDir(dir: string): Promise<Map<string, LuckyGeminiPersonaPreset>> {
    const nowMs = Date.now()
    if (
      this.presetsCache &&
      this.presetsCache.dir === dir &&
      nowMs - this.presetsCache.loadedAt < PRESETS_CACHE_TTL_MS
    ) {
      return this.presetsCache.map
    }

    const presets = new Map<string, LuckyGeminiPersonaPreset>()
    try {
      const files = await readdir(dir)
      for (const file of files) {
        if (path.extname(file).toLowerCase() !== '.json') continue
        try {
          const content = await readFile(path.join(dir, file), 'utf8')
          const preset = normalizeLuckyGeminiPreset(
            JSON.parse(content),
            path.basename(file, path.extname(file)),
          )
          if (preset) presets.set(preset.id, preset)
        } catch {
          // Skip malformed preset JSON files without failing the entire directory load.
        }
      }
    } catch {
      // Presets directory may not exist yet on fresh installations.
    }

    this.presetsCache = { dir, loadedAt: nowMs, map: presets }
    return presets
  }
}
