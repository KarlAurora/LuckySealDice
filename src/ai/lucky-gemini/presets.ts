const SILLYTAVERN_START_REGEX = /<START>/i
const LINE_SPLIT_REGEX = /\r?\n/
const SILLYTAVERN_USER_LINE_REGEX = /^(?:\{\{user\}\}|user)\s*[:：]\s*(.*)$/i
const SILLYTAVERN_CHAR_LINE_REGEX = /^(?:\{\{char\}\}|char|assistant)\s*[:：]\s*(.*)$/i
const CHARA_CARD_V2_SPEC = 'chara_card_v2'
const CHARA_CARD_V3_SPEC = 'chara_card_v3'

const VALID_VERBOSITIES = new Set<LuckyGeminiStyleConfig['verbosity']>([
  'concise',
  'balanced',
  'detailed',
])

/** Few-shot user/assistant dialogue sample in a LuckyGemini persona preset. */
export interface LuckyGeminiDialogueExample {
  user: string
  assistant: string
}

/** Persona configuration shape mirroring LuckyGemini's `PersonaConfig`. */
export interface LuckyGeminiPersonaConfig {
  name: string
  aliases: string[]
  description: string
  personality: string
  scenario: string
  systemPrompt: string
  postHistoryInstructions: string
  exampleDialogues: LuckyGeminiDialogueExample[]
}

/** Language style configuration shape mirroring LuckyGemini's `LanguageStyleConfig`. */
export interface LuckyGeminiStyleConfig {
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

/** Normalized LuckyGemini persona preset loaded from built-ins or disk JSON. */
export interface LuckyGeminiPersonaPreset {
  id: string
  label: string
  persona: Partial<LuckyGeminiPersonaConfig>
  style?: Partial<LuckyGeminiStyleConfig>
}

/** Per-scope workspace override stored in LuckyGemini's `workspaces/groups.json`. */
export interface LuckyGeminiWorkspaceOverride {
  scopeId: string
  presetId?: string
  stylePresetId?: string
  persona?: Partial<LuckyGeminiPersonaConfig>
  style?: Partial<LuckyGeminiStyleConfig>
}

/** Raw persisted LuckyGemini entry read from LLBot's `plugins.json`. */
export interface LuckyGeminiPluginRawConfig {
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

export const DEFAULT_LG_PERSONA: LuckyGeminiPersonaConfig = {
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

export const DEFAULT_LG_STYLE: LuckyGeminiStyleConfig = {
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

export const BUILTIN_LG_STYLE_PRESETS: Record<string, LuckyGeminiStyleConfig> = {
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

export const BUILTIN_LG_PERSONA_PRESETS: Record<string, LuckyGeminiPersonaPreset> = {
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

/** Creates a deep clone of a persona configuration object. */
export function clonePersonaConfig(source: LuckyGeminiPersonaConfig): LuckyGeminiPersonaConfig {
  return {
    ...source,
    aliases: [...source.aliases],
    exampleDialogues: source.exampleDialogues.map((pair) => ({ ...pair })),
  }
}

/** Creates a deep clone of a style configuration object. */
export function cloneStyleConfig(source: LuckyGeminiStyleConfig): LuckyGeminiStyleConfig {
  return {
    ...source,
    catchphrases: [...source.catchphrases],
    avoidPhrases: [...source.avoidPhrases],
  }
}

/** Merges defined properties from `patch` onto a shallow copy of `base`. */
export function mergeDefined<T extends Record<string, any>>(base: T, patch?: Partial<T>): T {
  if (!patch) return { ...base }
  const merged: Record<string, any> = { ...base }
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) {
      merged[key] = Array.isArray(value) ? [...value] : value
    }
  }
  return merged as T
}

/** Merges a partial style override, validating verbosity and migrating legacy `antiAiCliché`. */
export function mergeStylePatch(
  base: LuckyGeminiStyleConfig,
  patch?: Partial<LuckyGeminiStyleConfig>,
): LuckyGeminiStyleConfig {
  if (!patch) return base
  const merged = mergeDefined(base, patch)
  if (!VALID_VERBOSITIES.has(merged.verbosity)) {
    merged.verbosity = 'balanced'
  }
  if (typeof patch.shouldAvoidAiCliche === 'boolean') {
    merged.shouldAvoidAiCliche = patch.shouldAvoidAiCliche
  } else if (typeof patch.antiAiCliché === 'boolean') {
    merged.shouldAvoidAiCliche = patch.antiAiCliché
  }
  return merged
}

function parseSillyTavernExampleBlock(block: string): LuckyGeminiDialogueExample[] {
  const pairs: LuckyGeminiDialogueExample[] = []
  let activeSpeaker: 'user' | 'char' | undefined
  let userLines: string[] = []
  let charLines: string[] = []

  const flushPair = () => {
    const userText = userLines.join('\n').trim()
    const charText = charLines.join('\n').trim()
    if (userText && charText) {
      pairs.push({ user: userText, assistant: charText })
    }
    userLines = []
    charLines = []
  }

  for (const rawLine of block.split(LINE_SPLIT_REGEX)) {
    const line = rawLine.trim()
    if (!line) continue

    const userMatch = SILLYTAVERN_USER_LINE_REGEX.exec(line)
    if (userMatch) {
      if (charLines.length > 0) flushPair()
      else if (userLines.length > 0) userLines = []
      activeSpeaker = 'user'
      if (userMatch[1].trim()) userLines.push(userMatch[1].trim())
      continue
    }

    const charMatch = SILLYTAVERN_CHAR_LINE_REGEX.exec(line)
    if (charMatch) {
      activeSpeaker = 'char'
      if (charMatch[1].trim()) charLines.push(charMatch[1].trim())
      continue
    }

    if (activeSpeaker === 'user') userLines.push(line)
    else if (activeSpeaker === 'char') charLines.push(line)
  }

  if (userLines.length > 0 && charLines.length > 0) {
    flushPair()
  }
  return pairs
}

function parseSillyTavernMesExample(mesExample: string): LuckyGeminiDialogueExample[] {
  if (!mesExample.trim()) return []
  return mesExample.split(SILLYTAVERN_START_REGEX).flatMap(parseSillyTavernExampleBlock)
}

function sanitizeExampleDialogues(rawExamples: unknown): LuckyGeminiDialogueExample[] | undefined {
  if (!Array.isArray(rawExamples)) return undefined
  const validPairs: LuckyGeminiDialogueExample[] = []
  for (const entry of rawExamples) {
    if (!entry || typeof entry !== 'object') continue
    const pair = entry as { user?: unknown; assistant?: unknown }
    if (typeof pair.user === 'string' && typeof pair.assistant === 'string' && pair.user && pair.assistant) {
      validPairs.push({ user: pair.user, assistant: pair.assistant })
    }
  }
  return validPairs
}

function parseSillyTavernCardPreset(
  cardData: Record<string, unknown>,
  fallbackId: string,
): LuckyGeminiPersonaPreset {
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

/**
 * Normalizes either a native LuckyGemini preset JSON or a SillyTavern Character Card V2/V3 JSON
 * into a unified `LuckyGeminiPersonaPreset` structure.
 */
export function normalizeLuckyGeminiPreset(
  rawPreset: unknown,
  fallbackId: string,
): LuckyGeminiPersonaPreset | undefined {
  if (!rawPreset || typeof rawPreset !== 'object') return undefined
  const record = rawPreset as Record<string, unknown>

  if (
    (record.spec === CHARA_CARD_V2_SPEC || record.spec === CHARA_CARD_V3_SPEC) &&
    record.data &&
    typeof record.data === 'object'
  ) {
    return parseSillyTavernCardPreset(record.data as Record<string, unknown>, fallbackId)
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
  const exampleDialogues = sanitizeExampleDialogues(personaRecord.exampleDialogues)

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
      ...(exampleDialogues ? { exampleDialogues } : {}),
    },
    ...(styleRecord ? { style: styleRecord } : {}),
  }
}
