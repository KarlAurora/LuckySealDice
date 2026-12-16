import type { AiNarrationConfig } from '../config.js'
import { DEFAULT_AI_NARRATION_SYSTEM_PROMPT } from '../config.js'
import type {
  AiNarrationMode,
  ResolvedPersonaContext,
  RollCommandKind,
  RollNarrationContext,
} from '../types.js'

const COMMAND_KIND_LABELS: Record<RollCommandKind, string> = {
  roll: '掷骰',
  check: '技能/属性检定',
  san: '理智检定 (SAN Check)',
  growth: '技能成长检定',
  madness: '疯狂症状判定',
  other: '骰点事件',
}

const SYNCED_TASK_PROMPTS: Record<AiNarrationMode, string> = {
  append: [
    '# 当前任务：对本次掷骰/检定结果作出角色回应（附带文案模式）',
    '你正在群里/私聊中陪大家跑团或掷骰。请完全保持上述角色设定、说话语气、口癖与排版禁忌，以本人身份对这次真实掷骰/检定结果给出自然简短的反应或点评（1~3句）。',
    '系统会在你的回复上方原样展示海豹骰的原始掷骰/检定结果，请【不要】重复抄写原始公式行，不要输出 `||` 分条分隔符，不要使用 Markdown 代码块，也绝不要编造与原始结果矛盾的点数或成功/失败判定。',
  ].join('\n'),
  rewrite: [
    '# 当前任务：以角色身份播报并回应本次掷骰/检定结果（融合改写模式）',
    '你正在群里/私聊中陪大家跑团或掷骰。请完全保持上述角色设定、说话语气、口癖与排版禁忌，把本次真实的掷骰/检定结果自然融入你的发言中（1~4句）。',
    '必须准确保留原始结果中的所有关键骰点数值、目标值/属性值和判定等级（如大成功/极难成功/困难成功/成功/失败/大失败/理智变化等），绝不允许篡改或遗漏数字，也不要输出 `||` 分条分隔符或 Markdown 代码块。',
  ].join('\n'),
}

const CUSTOM_MODE_PROMPTS: Record<AiNarrationMode, string> = {
  append: [
    '输出模式：附带文案模式。',
    '系统会在你的回复上方原样展示海豹骰的原始掷骰/检定结果，因此请【不要】重复抄写完整的原始公式行，只需直接输出根据本次结果生成的个性化点评、剧情旁白或骰娘吐槽（1~3句，简短有画面感）。',
    '严禁编造与原始结果矛盾的成功/失败判定或点数。',
  ].join('\n'),
  rewrite: [
    '输出模式：融合改写模式。',
    '请你把本次掷骰/检定结果自然融入自定义文案中输出完整一条回复（1~4句，适合群聊阅读）。',
    '必须准确保留原始结果中的所有关键骰点数值、目标值/属性值和判定结果（如大成功/困难成功/成功/失败/大失败/理智变化等），绝不允许篡改或遗漏数字。',
  ].join('\n'),
}

function buildSystemPrompt(
  context: RollNarrationContext,
  config: AiNarrationConfig,
  syncedPersona: ResolvedPersonaContext | null,
): string {
  const systemParts: string[] = []

  if (syncedPersona) {
    systemParts.push(syncedPersona.systemPrompt.trim(), SYNCED_TASK_PROMPTS[context.mode])
    const customExtra = config.systemPrompt.trim()
    if (customExtra && customExtra !== DEFAULT_AI_NARRATION_SYSTEM_PROMPT) {
      systemParts.push(`附加场景要求：${customExtra}`)
    }
  } else {
    const basePersona = config.systemPrompt.trim() || DEFAULT_AI_NARRATION_SYSTEM_PROMPT
    systemParts.push(basePersona, CUSTOM_MODE_PROMPTS[context.mode])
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
  if (context.groupName) userLines.push(`所在群聊：${context.groupName}`)
  if (context.ruleSystem) userLines.push(`规则体系：${context.ruleSystem}`)
  if (context.triggerCommand) userLines.push(`触发指令：${context.triggerCommand}`)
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
 * Constructs the `[system, user]` chat messages submitted to `ctx.ai` or OpenAI endpoints.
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
