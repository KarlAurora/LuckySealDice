import type { Session } from '@luckylillia-dev/plugin-sdk'
import {
  isGroupAdmin,
  resolveGroupName,
  resolveSenderNickname,
  resolveSessionTarget,
} from '../bridge/session-utils.js'
import type { AiNarrationConfig } from '../config.js'
import type { AiNarrationMode } from '../types.js'
import type { RollNarrationEngine } from './narrator.js'
import type { AiNarrationStateStore } from './state-store.js'

const AIDICE_CMD_REGEX = /^[.。．/]aidice(?:\s+([\s\S]*))?$/i
const STYLE_RESET_REGEX = /^(?:reset|clear|清除|重置)$/i
const MAX_STYLE_PROMPT_LENGTH = 400

type CanonicalSubcommand = 'help' | 'status' | 'on' | 'off' | 'mode' | 'style' | 'reset'

const SUBCOMMAND_ALIASES: Record<string, CanonicalSubcommand> = {
  help: 'help',
  '?': 'help',
  帮助: 'help',
  status: 'status',
  状态: 'status',
  on: 'on',
  开启: 'on',
  off: 'off',
  关闭: 'off',
  mode: 'mode',
  模式: 'mode',
  style: 'style',
  风格: 'style',
  reset: 'reset',
  重置: 'reset',
}

function formatModeLabel(mode: AiNarrationMode): string {
  return mode === 'rewrite' ? 'AI 融合改写（保留数值）' : '保留原结果 + 附带 AI 文案'
}

function buildHelpText(): string {
  return [
    'AI 掷骰文案快捷指令 (.aidice)：',
    '.aidice status — 查看当前群 AI 文案状态',
    '.aidice on / off — 开启或关闭本群 AI 掷骰文案',
    '.aidice mode append|rewrite — 切换「保留结果+附带文案」或「AI 融合改写」',
    '.aidice style <风格说明> — 设置本群专属人设/风格补充',
    '.aidice style reset — 清除本群风格补充',
    '.aidice reset — 恢复本群为插件全局默认配置',
  ].join('\n')
}

async function handleStatusCommand(
  session: Session,
  isPrivate: boolean,
  groupId: string,
  config: AiNarrationConfig,
  stateStore: AiNarrationStateStore,
  engine: RollNarrationEngine,
): Promise<string> {
  const policy = stateStore.resolvePolicy(isPrivate ? 'private' : 'group', groupId, config)
  const override = groupId ? stateStore.getGroupOverride(groupId) : undefined
  const narratorDesc = engine.describeActiveBackend(config)
  const resolvedPersona = await engine.personaBridge.resolve(
    {
      targetType: isPrivate ? 'private' : 'group',
      groupId,
      groupName: resolveGroupName(session),
      userId: session.userId ?? '',
      userName: resolveSenderNickname(session),
    },
    config,
  )
  const personaDesc = resolvedPersona
    ? `LuckyGemini (${resolvedPersona.personaName}${resolvedPersona.styleName ? ` / ${resolvedPersona.styleName}` : ''}${resolvedPersona.hasGroupOverride ? ' · 本群覆写' : ''})`
    : '自定义系统提示词'

  const lines = [
    `AI 掷骰文案状态：${policy.isEnabled ? '已开启' : '未开启'}${policy.reason ? ` (${policy.reason})` : ''}`,
    `全局总开关：${config.enabled ? '开' : '关'} | 当前引擎：${narratorDesc}`,
    `当前人设：${personaDesc}`,
    `当前模式：${formatModeLabel(policy.mode)}`,
    `附带上下文：${config.contextMessages > 0 ? `最近 ${config.contextMessages} 条` : '关闭'}`,
  ]
  if (override?.stylePrompt) {
    lines.push(`本群风格补充：${override.stylePrompt}`)
  }
  return lines.join('\n')
}

async function handleToggleCommand(
  groupId: string,
  shouldEnable: boolean,
  config: AiNarrationConfig,
  stateStore: AiNarrationStateStore,
  engine: RollNarrationEngine,
): Promise<string> {
  await stateStore.setGroupOverride(groupId, { isEnabled: shouldEnable })
  if (!shouldEnable) {
    return '已为本群关闭 AI 掷骰自定义文案，恢复海豹原生回复。'
  }

  const warnings: string[] = []
  if (config.blockedGroups.includes(groupId)) {
    warnings.push('提示：当前群在黑名单中，需先从黑名单移除后生效。')
  }
  if (!engine.hasAnyConfiguredBackend(config)) {
    warnings.push('提示：尚未检测到 LuckyGemini / LLBot AI 服务，且未配置内置 OpenAI API Key。')
  }
  return [
    `已为本群开启 AI 掷骰自定义文案（当前引擎：${engine.describeActiveBackend(config)}）。`,
    ...warnings,
  ].join('\n')
}

async function handleModeCommand(
  groupId: string,
  nextModeArg: string,
  stateStore: AiNarrationStateStore,
): Promise<string> {
  const nextMode = nextModeArg.toLowerCase()
  if (nextMode !== 'append' && nextMode !== 'rewrite') {
    return '用法：.aidice mode append（保留原结果+附带文案） 或 .aidice mode rewrite（AI 融合改写）'
  }
  await stateStore.setGroupOverride(groupId, { mode: nextMode })
  return `已将本群 AI 文案模式切换为：${formatModeLabel(nextMode)}`
}

async function handleStyleCommand(
  groupId: string,
  styleText: string,
  stateStore: AiNarrationStateStore,
): Promise<string> {
  if (!styleText) {
    const current = stateStore.getGroupOverride(groupId)?.stylePrompt
    return current
      ? `本群当前风格补充：${current}\n使用 .aidice style reset 可清除。`
      : '本群尚未设置额外风格补充。\n用法：.aidice style <人设或氛围描述>'
  }
  if (STYLE_RESET_REGEX.test(styleText)) {
    await stateStore.setGroupOverride(groupId, { stylePrompt: undefined })
    return '已清除本群的 AI 风格补充，恢复全局系统提示词。'
  }
  if (styleText.length > MAX_STYLE_PROMPT_LENGTH) {
    return `风格补充过长（最多 ${MAX_STYLE_PROMPT_LENGTH} 字），请精简后重试。`
  }
  await stateStore.setGroupOverride(groupId, { stylePrompt: styleText })
  return `已更新本群 AI 掷骰文案风格补充：${styleText}`
}

/**
 * Intercepts and executes `.aidice` per-group management commands locally before
 * forwarding messages to sealdice-core.
 */
export async function tryHandleAiDiceCommand(
  session: Session,
  config: AiNarrationConfig,
  stateStore: AiNarrationStateStore,
  engine: RollNarrationEngine,
): Promise<boolean> {
  if (!config.enableGroupCommand) return false

  const rawContent = (session.stripped?.content ?? session.content ?? '').trim()
  const match = AIDICE_CMD_REGEX.exec(rawContent)
  if (!match) return false

  const { isPrivate, groupId } = resolveSessionTarget(session)
  const argLine = (match[1] ?? '').trim()
  const [rawSubcommand = 'status', ...subcommandArgs] = argLine ? argLine.split(/\s+/) : ['status']
  const subcommand = SUBCOMMAND_ALIASES[rawSubcommand.toLowerCase()]

  if (subcommand === 'help') {
    await session.send(buildHelpText())
    return true
  }
  if (subcommand === 'status') {
    await session.send(
      await handleStatusCommand(session, isPrivate, groupId, config, stateStore, engine),
    )
    return true
  }

  if (isPrivate) {
    await session.send(
      '私聊暂不支持按群修改设置，请在插件设置中调整「私聊掷骰启用 AI 文案」或全局选项。',
    )
    return true
  }
  if (config.requireAdminForGroupCommand && !isGroupAdmin(session)) {
    await session.send('仅群主或管理员可以修改本群的 AI 掷骰文案设置。')
    return true
  }

  switch (subcommand) {
    case 'on':
      await session.send(await handleToggleCommand(groupId, true, config, stateStore, engine))
      return true
    case 'off':
      await session.send(await handleToggleCommand(groupId, false, config, stateStore, engine))
      return true
    case 'mode':
      await session.send(await handleModeCommand(groupId, subcommandArgs[0] ?? '', stateStore))
      return true
    case 'style': {
      const styleText = argLine.slice(rawSubcommand.length).trim()
      await session.send(await handleStyleCommand(groupId, styleText, stateStore))
      return true
    }
    case 'reset':
      await stateStore.resetGroupOverride(groupId)
      await session.send('已重置本群 AI 掷骰文案配置为插件全局默认设置。')
      return true
    default:
      await session.send(`未知子指令 "${rawSubcommand}"。\n${buildHelpText()}`)
      return true
  }
}
