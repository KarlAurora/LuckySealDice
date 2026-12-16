import type {
  AiNarrationMode,
  RollNarrationResult,
  SealDiceCommandInfo,
} from '../types.js'
import { escapeRegExp } from '../utils/regex.js'

const MAX_RESULT_ANCHORS = 6
const THINK_TAG_REGEX = /<think>[\s\S]*?<\/think>/gi
const FENCE_OPEN_REGEX = /^```(?:\w+)?\s*\n?/
const FENCE_CLOSE_REGEX = /\n?```\s*$/
const FALLBACK_ANCHOR_REGEX = /=\s*(-?\d+)(?:\s*\/\s*(\d+))?/g
const COMMAND_INFO_ANCHOR_KEYS = ['outcome', 'value', 'attrValue', 'sanNew'] as const

/** Options controlling post-processing cleanup of raw LLM narration text. */
export interface CleanOutputOptions {
  multiBubbleDelimiter?: string
  personaName?: string
}

/**
 * Strips thinking tags, Markdown code fences, multi-bubble delimiters, and accidental
 * speaker name prefixes from raw LLM output.
 */
export function cleanModelOutput(rawOutput: string, options: CleanOutputOptions = {}): string {
  let text = rawOutput
    .replace(THINK_TAG_REGEX, '')
    .replace(FENCE_OPEN_REGEX, '')
    .replace(FENCE_CLOSE_REGEX, '')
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

function collectCommandInfoAnchors(
  items: unknown,
  anchors: Set<string>,
): void {
  if (!Array.isArray(items)) return
  for (const item of items) {
    if (!item || typeof item !== 'object') continue
    const record = item as Record<string, unknown>
    for (const key of COMMAND_INFO_ANCHOR_KEYS) {
      const value = record[key]
      if (typeof value === 'number' && Number.isFinite(value)) {
        anchors.add(String(value))
      }
    }
  }
}

/**
 * Extracts up to 6 key numeric roll/check results from structured `commandInfo` (or raw
 * SealDice output as fallback) to guard rewrite-mode replies against hallucinated numbers.
 */
export function extractResultNumericAnchors(
  originalText: string,
  commandInfo?: SealDiceCommandInfo,
): string[] {
  const anchors = new Set<string>()
  collectCommandInfoAnchors(commandInfo?.items, anchors)

  if (anchors.size === 0) {
    for (const match of originalText.matchAll(FALLBACK_ANCHOR_REGEX)) {
      if (match[1]) anchors.add(match[1])
      if (match[2]) anchors.add(match[2])
    }
  }

  return Array.from(anchors).slice(0, MAX_RESULT_ANCHORS)
}

/**
 * Checks whether `token` appears as a standalone number in `text`.
 * Uses `(?<![\d-])...(?!\d)` instead of `\b` because CJK characters adjacent to digits
 * have no ASCII word boundary, and blocking a leading `-` prevents `"5"` from matching `"-5"`.
 */
function containsNumericToken(text: string, token: string): boolean {
  const escaped = escapeRegExp(token)
  const leadingGuard = token.startsWith('-') ? '(?<!\\d)' : '(?<![\\d-])'
  return new RegExp(`${leadingGuard}${escaped}(?!\\d)`).test(text)
}

/**
 * Combines SealDice's original roll output with AI narration according to `mode`, enforcing
 * the numeric anchor preservation guard when rewriting.
 */
export function composeFinalRollText(
  originalText: string,
  aiOutput: string | RollNarrationResult,
  mode: AiNarrationMode,
  separator: string,
  shouldPreserveResultGuard: boolean,
  commandInfo?: SealDiceCommandInfo,
  cleanOptions?: CleanOutputOptions,
): { finalText: string; aiText: string; hasPreservedGuardTriggered: boolean } {
  const narrationResult: RollNarrationResult =
    typeof aiOutput === 'string' ? { text: aiOutput } : aiOutput
  const aiText = cleanModelOutput(narrationResult.text, cleanOptions)

  if (!aiText) {
    return { finalText: originalText, aiText: '', hasPreservedGuardTriggered: false }
  }

  if (mode === 'append') {
    const effectiveSeparator = separator ?? '\n'
    return {
      finalText: `${originalText}${effectiveSeparator}${aiText}`,
      aiText,
      hasPreservedGuardTriggered: false,
    }
  }

  if (shouldPreserveResultGuard) {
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
