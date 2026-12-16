import { escapeRegExp } from '../../utils/regex.js'
import type {
  LuckyGeminiPersonaConfig,
  LuckyGeminiPluginRawConfig,
  LuckyGeminiStyleConfig,
} from './presets.js'

const MAX_EXAMPLE_DIALOGUES = 4
const MAX_MATCHED_LORE_ENTRIES = 4
const DEFAULT_LORE_ORDER = 100
const DEFAULT_LORE_PROBABILITY = 100
const LORE_PROBABILITY_MAX = 100
const DEFAULT_MACRO_USER = '群友'
const DEFAULT_MACRO_GROUP = '当前群聊'
const DEFAULT_LOCALE = 'zh-CN'

const MACRO_CHAR_REGEX = /\{\{char\}\}/gi
const MACRO_USER_REGEX = /\{\{user\}\}/gi
const MACRO_GROUP_REGEX = /\{\{group\}\}/gi
const MACRO_TIME_REGEX = /\{\{time\}\}/gi
const REGEX_LITERAL_REGEX = /^\/(.+)\/([gimsuy]*)$/
const ASCII_WORD_REGEX = /^[A-Za-z0-9_]+$/

const VERBOSITY_HINTS: Record<LuckyGeminiStyleConfig['verbosity'], string> = {
  concise: '简短精炼，通常 1~3 句即可，像真实的即时聊天回复。',
  balanced: '长短适中，视话题深度自然展开，不刻意敷衍也不啰嗦。',
  detailed: '可以展开细节与解释，保持逻辑清晰但避免机械八股。',
}

interface LuckyGeminiLoreEntry {
  comment?: string
  keys: string[]
  secondaryKeys: string[]
  content: string
  isConstant: boolean
  order: number
  probability: number
  shouldUseRegex: boolean
}

/** Macro substitution values expanded across persona, style, and lorebook templates. */
export interface PersonaMacroContext {
  charName: string
  userName?: string
  groupName?: string
  currentTime?: string
}

/**
 * Expands SillyTavern/LuckyGemini template macros (`{{char}}`, `{{user}}`, `{{group}}`, `{{time}}`).
 * Uses function replacers so `$` sequences in player/group names are never interpreted as regex patterns.
 */
export function expandLuckyGeminiMacros(text: string, macroContext: PersonaMacroContext): string {
  if (!text) return ''
  const charName = macroContext.charName
  const userName = macroContext.userName ?? DEFAULT_MACRO_USER
  const groupName = macroContext.groupName ?? DEFAULT_MACRO_GROUP
  let formattedTime = macroContext.currentTime

  return text
    .replace(MACRO_CHAR_REGEX, () => charName)
    .replace(MACRO_USER_REGEX, () => userName)
    .replace(MACRO_GROUP_REGEX, () => groupName)
    .replace(MACRO_TIME_REGEX, () => {
      formattedTime ??= new Date().toLocaleString(DEFAULT_LOCALE)
      return formattedTime
    })
}

function compilePersonaSection(
  persona: LuckyGeminiPersonaConfig,
  macroContext: PersonaMacroContext,
): string {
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
  return personaLines.join('\n')
}

function compileStyleSection(
  style: LuckyGeminiStyleConfig,
  macroContext: PersonaMacroContext,
): string {
  const styleLines: string[] = [`# 语言风格 (${style.name})`]
  if (style.tone.trim()) {
    styleLines.push(`- 语气基调：${expandLuckyGeminiMacros(style.tone.trim(), macroContext)}`)
  }
  styleLines.push(`- 篇幅控制：${VERBOSITY_HINTS[style.verbosity]}`)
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
  return styleLines.join('\n')
}

function compileExamplesSection(
  persona: LuckyGeminiPersonaConfig,
  multiBubbleDelimiter: string | undefined,
  macroContext: PersonaMacroContext,
): string | null {
  if (persona.exampleDialogues.length === 0) return null
  const delimiter = multiBubbleDelimiter?.trim()
  const exampleLines = ['# 对话示例（仅参考语气、口癖与节奏，不要照搬内容）']

  for (const pair of persona.exampleDialogues.slice(0, MAX_EXAMPLE_DIALOGUES)) {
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

  return exampleLines.length > 1 ? exampleLines.join('\n') : null
}

/**
 * Compiles persona, style, optional few-shot examples, and matched inline lorebook entries
 * into a unified Markdown system prompt block.
 */
export function compileLuckyGeminiPrompt(
  persona: LuckyGeminiPersonaConfig,
  style: LuckyGeminiStyleConfig,
  macroContext: PersonaMacroContext,
  options: { shouldIncludeExamples: boolean; lorebookText?: string },
): string {
  const sections: string[] = [
    compilePersonaSection(persona, macroContext),
    compileStyleSection(style, macroContext),
  ]

  if (options.shouldIncludeExamples) {
    const examplesBlock = compileExamplesSection(persona, style.multiBubbleDelimiter, macroContext)
    if (examplesBlock) sections.push(examplesBlock)
  }

  if (options.lorebookText?.trim()) {
    sections.push(`# 世界知识\n${expandLuckyGeminiMacros(options.lorebookText.trim(), macroContext)}`)
  }

  return sections.join('\n\n')
}

function normalizeLoreEntries(rawEntries: unknown): LuckyGeminiLoreEntry[] {
  if (!Array.isArray(rawEntries)) return []
  const entries: LuckyGeminiLoreEntry[] = []

  for (const rawItem of rawEntries) {
    if (!rawItem || typeof rawItem !== 'object') continue
    const record = rawItem as Record<string, unknown>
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
      isConstant: Boolean(record.constant),
      order: typeof record.order === 'number' ? record.order : DEFAULT_LORE_ORDER,
      probability:
        typeof record.probability === 'number' ? record.probability : DEFAULT_LORE_PROBABILITY,
      shouldUseRegex: Boolean(record.useRegex),
    })
  }
  return entries
}

function matchLoreKey(
  haystack: string,
  key: string,
  keyMatchOptions: {
    isCaseSensitive: boolean
    shouldMatchWholeWords: boolean
    shouldUseRegex: boolean
  },
): boolean {
  if (!key) return false
  const regexLiteral = REGEX_LITERAL_REGEX.exec(key)
  if (regexLiteral || keyMatchOptions.shouldUseRegex) {
    try {
      const pattern = regexLiteral ? regexLiteral[1] : key
      const flags = regexLiteral
        ? regexLiteral[2].replace(/g/g, '')
        : keyMatchOptions.isCaseSensitive
          ? ''
          : 'i'
      return new RegExp(pattern, flags).test(haystack)
    } catch {
      return false
    }
  }
  if (keyMatchOptions.shouldMatchWholeWords && ASCII_WORD_REGEX.test(key)) {
    const flags = keyMatchOptions.isCaseSensitive ? '' : 'i'
    return new RegExp(`\\b${escapeRegExp(key)}\\b`, flags).test(haystack)
  }
  if (keyMatchOptions.isCaseSensitive) return haystack.includes(key)
  return haystack.toLowerCase().includes(key.toLowerCase())
}

/**
 * Scans inline LuckyGemini lorebook entries from disk config against recent chat lines.
 */
export function scanInlineLorebook(
  loreConfig: LuckyGeminiPluginRawConfig['lorebook'],
  scanMessages: string[],
): string {
  if (loreConfig?.enabled === false) return ''
  const entries = normalizeLoreEntries(loreConfig?.inlineEntries)
  if (entries.length === 0) return ''

  const haystack = scanMessages.filter(Boolean).join('\n')
  const isCaseSensitive = Boolean(loreConfig?.caseSensitive)
  const shouldMatchWholeWords = Boolean(loreConfig?.matchWholeWords)
  const matchedEntries: LuckyGeminiLoreEntry[] = []

  for (const entry of entries) {
    if (entry.probability <= 0) continue
    if (
      entry.probability < LORE_PROBABILITY_MAX &&
      Math.random() * LORE_PROBABILITY_MAX >= entry.probability
    ) {
      continue
    }
    if (entry.isConstant) {
      matchedEntries.push(entry)
      continue
    }
    if (!haystack || entry.keys.length === 0) continue

    const keyMatchOptions = {
      isCaseSensitive,
      shouldMatchWholeWords,
      shouldUseRegex: entry.shouldUseRegex,
    }
    const hasPrimaryMatch = entry.keys.some((key) => matchLoreKey(haystack, key, keyMatchOptions))
    if (!hasPrimaryMatch) continue
    if (
      entry.secondaryKeys.length > 0 &&
      !entry.secondaryKeys.some((key) => matchLoreKey(haystack, key, keyMatchOptions))
    ) {
      continue
    }
    matchedEntries.push(entry)
  }

  matchedEntries.sort((a, b) => b.order - a.order)
  return matchedEntries
    .slice(0, MAX_MATCHED_LORE_ENTRIES)
    .map((entry) => entry.content)
    .join('\n\n')
}
