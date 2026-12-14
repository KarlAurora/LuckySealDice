import type {
  ChatContextEntry,
  RollCommandKind,
  SealDiceCommandInfo,
  SendMessageActionParams,
  WireElement,
} from '../types.js'
import type { PendingTriggerContext } from './context-store.js'

export interface DetectedRollReply {
  commandKind: RollCommandKind
  originalText: string
  commandInfo?: SealDiceCommandInfo
  ruleSystem?: string
  playerName: string
  groupId: string
  groupName: string
  userId: string
  triggerCommand: string
  isHiddenRoll: boolean
  recentMessages: ChatContextEntry[]
}

const MAX_NARRABLE_TEXT_LENGTH = 1200
const CQ_TAG_RE = /\[CQ:[^\]]+\]/g
const LEADING_CMD_PREFIX_RE = /^[。．/]/
const LEADING_WHITESPACE_RE = /^\s+/
const CMD_HELP_ARG_RE = /^\.[a-z0-9]+\s+(?:help|\?|帮助)(?:$|\s)/i

const COMMAND_CLASSIFIERS: ReadonlyArray<{
  pattern: RegExp
  kind: RollCommandKind
  isHidden: boolean
}> = [
  { pattern: /^\.(?:rxh|rhd|rh)(?:$|[\s\d#+\-*/(]|d\d)/i, kind: 'roll', isHidden: true },
  { pattern: /^\.(?:rah|rch)(?:$|[\s\d#+\-]|[^\x00-\x7f])/i, kind: 'check', isHidden: true },
  { pattern: /^\.(?:rd|rx|r)(?:$|[\s\d#+\-*/(]|d\d)/i, kind: 'roll', isHidden: false },
  { pattern: /^\.d\d+(?:$|[\s+\-*/#])/i, kind: 'roll', isHidden: false },
  { pattern: /^\.(?:rav|rcv|ra|rc|rb|rp)(?:$|[\s\d#+\-]|[^\x00-\x7f])/i, kind: 'check', isHidden: false },
  { pattern: /^\.sc(?:$|[\s\d]|[^\x00-\x7f])/i, kind: 'san', isHidden: false },
  { pattern: /^\.en(?:$|[\s]|[^\x00-\x7f])/i, kind: 'growth', isHidden: false },
  { pattern: /^\.(?:ti|li)(?:$|\s)/i, kind: 'madness', isHidden: false },
]

const ELIGIBLE_COMMAND_INFO_MAP: Record<string, RollCommandKind> = {
  roll: 'roll',
  r: 'roll',
  rd: 'roll',
  rh: 'roll',
  ra: 'check',
  rc: 'check',
  rah: 'check',
  rch: 'check',
  rb: 'check',
  rp: 'check',
  sc: 'san',
  en: 'growth',
  ti: 'madness',
  li: 'madness',
}

const HELP_OR_ERROR_REPLY_RE =
  /(?:指令帮助|用法[:：]|格式错误|无法解析|缺少属性|未找到属性|私聊不可用|尚不支持暗骰|请输入正确的|参数错误|请先使用)/

const HIDDEN_GROUP_NOTICE_RE = /(?:暗中.*(?:骰|检定)|进行了暗骰|掷出了暗骰)/

const ROLL_RESULT_HINT_RE =
  /(?:=|掷出|投掷|检定|理智|SAN|成功|失败|成长|疯狂|D\d+|d\d+|奖励骰|惩罚骰|优势|劣势)/i

function normalizeCommandText(rawCommand: string): string {
  return rawCommand
    .replace(CQ_TAG_RE, ' ')
    .trim()
    .replace(LEADING_CMD_PREFIX_RE, '.')
}

/**
 * Classify a raw user command into a SealDice roll/check category and hidden-roll flag,
 * returning `null` for non-roll or help commands.
 */
export function classifyTriggerCommand(rawCommand: string): {
  kind: RollCommandKind
  isHidden: boolean
} | null {
  const normalized = normalizeCommandText(rawCommand)
  if (!normalized.startsWith('.')) return null
  if (CMD_HELP_ARG_RE.test(normalized)) return null

  for (const classifier of COMMAND_CLASSIFIERS) {
    if (classifier.pattern.test(normalized)) {
      return { kind: classifier.kind, isHidden: classifier.isHidden }
    }
  }
  return null
}

/**
 * Concatenate and trim all plain-text segments from an array of WireElements.
 */
export function extractPlainTextFromWireElements(elements: WireElement[]): string {
  return elements
    .filter((element): element is Extract<WireElement, { type: 'text' }> => element.type === 'text')
    .map((element) => element.text)
    .join('')
    .trim()
}

/**
 * Replace the text payload of a WireElement list with `finalText` while preserving
 * non-text elements (such as `@` mentions, images, and faces) and leading spacing.
 */
export function applyNarratedTextToWireElements(
  elements: WireElement[],
  finalText: string,
): WireElement[] {
  const firstTextIdx = elements.findIndex((element) => element.type === 'text')
  if (firstTextIdx === -1) {
    return [...elements, { type: 'text', text: finalText }]
  }

  const firstText = (elements[firstTextIdx] as Extract<WireElement, { type: 'text' }>).text
  const leadingSpace = LEADING_WHITESPACE_RE.exec(firstText)?.[0] ?? ''

  const updated: WireElement[] = []
  let hasInserted = false
  for (const element of elements) {
    if (element.type === 'text') {
      if (!hasInserted) {
        updated.push({ type: 'text', text: `${leadingSpace}${finalText}` })
        hasInserted = true
      }
      continue
    }
    updated.push(element)
  }
  return updated
}

function extractRawGroupId(sealGroupId: string | undefined): string {
  if (!sealGroupId) return ''
  const colonIdx = sealGroupId.indexOf(':')
  return colonIdx >= 0 ? sealGroupId.slice(colonIdx + 1) : sealGroupId
}

/**
 * Determine whether an outbound SealDice message is an eligible dice roll/check reply
 * for AI narration, suppressing hidden-roll public group notices and syntax errors.
 */
export function detectRollReply(
  params: SendMessageActionParams,
  wireElements: WireElement[],
  trigger: PendingTriggerContext | null,
): DetectedRollReply | null {
  const originalText = extractPlainTextFromWireElements(wireElements)
  if (!originalText || originalText.length > MAX_NARRABLE_TEXT_LENGTH) {
    return null
  }

  const meta = params.meta
  const commandInfo = meta?.commandInfo
  const triggerCommand = trigger?.strippedText || trigger?.rawText || ''

  let commandKind: RollCommandKind | null = null
  let isHiddenRoll = Boolean(commandInfo?.isHidden || meta?.commandHideFlag)

  if (commandInfo && typeof commandInfo.cmd === 'string' && commandInfo.cmd.trim()) {
    const mapped = ELIGIBLE_COMMAND_INFO_MAP[commandInfo.cmd.trim().toLowerCase()]
    if (!mapped) {
      // Explicit non-roll command (e.g. `st`); skip narration.
      return null
    }
    commandKind = mapped
  } else if (triggerCommand) {
    const classified = classifyTriggerCommand(triggerCommand)
    if (!classified) return null
    commandKind = classified.kind
    if (classified.isHidden) isHiddenRoll = true
  } else {
    return null
  }

  // Never narrate the public group notice for hidden rolls (`.rh`/`.rah`) to prevent value leakage.
  const isHiddenGroupNotice =
    params.targetType === 'group' &&
    (isHiddenRoll || (HIDDEN_GROUP_NOTICE_RE.test(originalText) && !originalText.includes('=')))
  if (isHiddenGroupNotice) {
    return null
  }

  // Without structured commandInfo, reject help/error replies and non-result text.
  if (
    !commandInfo &&
    (HELP_OR_ERROR_REPLY_RE.test(originalText) || !ROLL_RESULT_HINT_RE.test(originalText))
  ) {
    return null
  }

  const groupId =
    params.targetType === 'group'
      ? params.targetId
      : extractRawGroupId(meta?.commandHideFlag) || trigger?.groupId || ''

  const playerName =
    (typeof commandInfo?.pcName === 'string' && commandInfo.pcName.trim()) ||
    meta?.playerName ||
    trigger?.nickname ||
    trigger?.userId ||
    '调查员'

  const groupName = meta?.groupName || trigger?.groupName || ''
  const ruleSystem =
    (typeof commandInfo?.rule === 'string' && commandInfo.rule.trim()) ||
    meta?.ruleSystem ||
    undefined

  return {
    commandKind,
    originalText,
    ...(commandInfo ? { commandInfo } : {}),
    ...(ruleSystem ? { ruleSystem } : {}),
    playerName,
    groupId,
    groupName,
    userId: trigger?.userId || (params.targetType === 'private' ? params.targetId : ''),
    triggerCommand,
    isHiddenRoll,
    recentMessages: trigger?.recentMessages ?? [],
  }
}
