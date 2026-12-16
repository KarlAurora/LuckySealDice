const REGEXP_SPECIAL_CHARS_REGEX = /[.*+?^${}()|[\]\\]/g

/** Matches inline OneBot/SealDice `[CQ:...]` tags for stripping in plain-text contexts. */
export const CQ_TAG_STRIP_REGEX = /\[CQ:[^\]]+\]/g

/** Escapes all RegExp metacharacters in `value` so it matches literally. */
export function escapeRegExp(value: string): string {
  return value.replace(REGEXP_SPECIAL_CHARS_REGEX, '\\$&')
}
