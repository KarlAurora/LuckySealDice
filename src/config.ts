import { Schema } from '@luckylillia-dev/plugin-sdk'
import type {
  AiModelSelection,
  AiNarrationMode,
  AiNarrationProviderSource,
  AiPersonaSourceMode,
} from './types.js'

/** Default system prompt used for AI roll narration when LuckyGemini persona sync is inactive. */
export const DEFAULT_AI_NARRATION_SYSTEM_PROMPT =
  '你是一位富有表现力的 TRPG 跑团骰娘与旁白助手。请严格尊重真实掷骰与检定结果，绝不篡改点数、属性或成功等级；用简洁生动、贴合氛围的中文写出 1~3 句个性化点评或剧情旁白，不要使用 Markdown 代码块或多余前缀。'

/**
 * Persisted AI roll narration configuration (keys kept stable for `plugins.json` compatibility).
 */
export interface AiNarrationConfig {
  enabled: boolean
  mode: AiNarrationMode
  providerSource: AiNarrationProviderSource
  personaSource: AiPersonaSourceMode
  syncLuckyGeminiExamples: boolean
  syncLuckyGeminiLorebook: boolean
  aiModel: AiModelSelection
  apiBaseUrl: string
  apiKey: string
  model: string
  systemPrompt: string
  temperature: number
  maxTokens: number
  timeoutMs: number
  contextMessages: number
  separator: string
  includePrivateChat: boolean
  enableGroupCommand: boolean
  requireAdminForGroupCommand: boolean
  allowedGroups: string[]
  blockedGroups: string[]
  preserveResultGuard: boolean
}

/**
 * Persisted LuckySealDice plugin configuration (keys kept stable for `plugins.json` compatibility).
 */
export interface Config {
  binaryMode: 'auto' | 'manual'
  binaryPath: string
  releaseRepo: string
  releaseTag: string
  githubMirror: string
  autoStart: boolean
  autoRestart: boolean
  maxRestarts: number
  webuiPort: number
  enableWebUIProxy: boolean
  consumeMatchedMessages: boolean
  messageTimeoutMs: number
  referrerTtlSec: number
  logLevel: -1 | 0 | 1 | 2
  extraArgs: string[]
  aiNarration: AiNarrationConfig
}

/** Cordis Schema definition for `Config.aiNarration`. */
export const AiNarrationConfigSchema: Schema<AiNarrationConfig> = Schema.object({
  enabled: Schema.boolean()
    .default(false)
    .description('启用 AI 接管掷骰与检定文案（默认关闭；超时或异常时自动回退海豹原结果）'),

  mode: Schema.union([
    Schema.const('append').description('保留海豹原始结果 + 下方附带 AI 生成文案（推荐，数值 100% 精准）'),
    Schema.const('rewrite').description('AI 融合改写整条回复（强约束保留原始点数与检定结果）'),
  ])
    .default('append')
    .description('AI 文案呈现模式'),

  providerSource: Schema.union([
    Schema.const('auto').description('自动选择（优先外部钩子 → LuckyGemini / LLBot AI 服务 → 内置 OpenAI 接口）'),
    Schema.const('llbot-ai').description('仅使用 LuckyGemini / LLBot 统一 AI 服务 (ctx.ai)'),
    Schema.const('openai').description('仅使用内置 OpenAI 兼容接口（也支持连接 LuckyGemini 本地 OpenAI Bridge）'),
  ])
    .default('auto')
    .description('AI 调用来源'),

  personaSource: Schema.union([
    Schema.const('auto').description('自动同步 LuckyGemini 人设与语言风格（含分群工作区覆写，未安装时回退自定义提示词）'),
    Schema.const('lucky-gemini').description('始终同步 LuckyGemini 人设与语言风格'),
    Schema.const('custom').description('仅使用下方自定义系统提示词，不同步 LuckyGemini 人设'),
  ])
    .default('auto')
    .description('人设来源（保持与 LuckyGemini 群聊人设完全一致）'),

  syncLuckyGeminiExamples: Schema.boolean()
    .default(true)
    .description('同步 LuckyGemini 人设时附带对话示例（更好保持口癖与说话节奏）'),

  syncLuckyGeminiLorebook: Schema.boolean()
    .default(true)
    .description('同步 LuckyGemini 世界书命中词条（按玩家名、指令与最近群聊匹配）'),

  aiModel: Schema.object({
    ai: Schema.string().default('').description('AI 服务名称（留空则使用默认服务，如 LuckyGemini 的 agy-cli）'),
    model: Schema.string().default('').description('模型 ID（留空则使用该服务的默认模型）'),
  })
    .role('ai-model')
    .description('LuckyGemini / LLBot AI 服务模型选择（需启用 LuckyGemini 或 AI 服务插件）'),

  apiBaseUrl: Schema.string()
    .default('https://api.openai.com/v1')
    .description('OpenAI 兼容接口地址（如 https://api.openai.com/v1、LuckyGemini 本地 Bridge http://127.0.0.1:8789/v1 等）'),

  apiKey: Schema.string()
    .role('secret')
    .default('')
    .description('OpenAI 兼容 API Key（使用 LuckyGemini ctx.ai 或无鉴权本地 Bridge 时可留空）'),

  model: Schema.string()
    .default('gpt-4o-mini')
    .description('内置 OpenAI 接口模型名称（如 gpt-4o-mini、deepseek-chat、gemini-2.5-flash；连接本地 Bridge 时可留空用默认模型）'),

  systemPrompt: Schema.string()
    .role('textarea')
    .default(DEFAULT_AI_NARRATION_SYSTEM_PROMPT)
    .description('AI 骰娘人设与风格系统提示词'),

  temperature: Schema.number()
    .min(0)
    .max(2)
    .step(0.1)
    .default(0.8)
    .description('生成温度（越高越有创意，建议 0.6~1.0）'),

  maxTokens: Schema.natural()
    .min(32)
    .max(1024)
    .default(220)
    .description('单次生成最大 Token 数'),

  timeoutMs: Schema.natural()
    .min(1_000)
    .max(120_000)
    .default(45_000)
    .role('ms')
    .description('AI 接口超时时间（LuckyGemini / agy-cli 高思考模型建议 30000~60000ms；超时后自动回退原始海豹结果）'),

  contextMessages: Schema.natural()
    .min(0)
    .max(20)
    .default(5)
    .description('附带最近群聊消息条数作为跑团剧情上下文（0 表示关闭上下文采集）'),

  separator: Schema.string()
    .default('\n')
    .description('「保留原结果 + 附带文案」模式下原始结果与 AI 文案之间的分隔符'),

  includePrivateChat: Schema.boolean()
    .default(true)
    .description('私聊掷骰与暗骰私聊结果是否同样启用 AI 文案'),

  enableGroupCommand: Schema.boolean()
    .default(true)
    .description('启用群内快捷指令（.aidice on/off/mode/style/status）按群开关与调整风格'),

  requireAdminForGroupCommand: Schema.boolean()
    .default(false)
    .description('仅允许群主或管理员执行 .aidice 群内修改指令'),

  allowedGroups: Schema.array(Schema.string())
    .default([])
    .description('群白名单（留空表示默认对所有群生效；填写后仅白名单群或 .aidice on 的群生效）'),

  blockedGroups: Schema.array(Schema.string())
    .default([])
    .description('群黑名单（优先级最高，黑名单内群永不触发 AI 文案）'),

  preserveResultGuard: Schema.boolean()
    .default(true)
    .description('「AI 融合改写」模式下校验关键骰点数值是否保留；若缺失则自动附带海豹原始结果兜底'),
})

/** Cordis Schema definition for LuckySealDice plugin settings. */
export const Config: Schema<Config> = Schema.object({
  aiNarration: AiNarrationConfigSchema.description('AI 接管掷骰与检定自定义文案'),

  binaryMode: Schema.union([
    Schema.const('auto').description('自动下载并缓存定制版 sealdice-core'),
    Schema.const('manual').description('手动指定本地 sealdice-core 可执行文件路径'),
  ])
    .default('auto')
    .description('海豹核心获取方式'),

  binaryPath: Schema.string()
    .default('')
    .description('本地 sealdice-core 可执行文件路径（手动模式必填，自动模式下填写则优先使用）'),

  releaseRepo: Schema.string()
    .default('KarlAurora/LuckySealDice')
    .description('自动下载来源 GitHub 仓库（owner/repo）'),

  releaseTag: Schema.string()
    .default('latest')
    .description('下载的 Release 版本标签（latest 表示最新版本）'),

  githubMirror: Schema.string()
    .default('')
    .description('可选 GitHub 下载加速前缀（例如 https://ghfast.top/）'),

  autoStart: Schema.boolean()
    .default(true)
    .description('插件启用时自动拉起海豹核心进程'),

  autoRestart: Schema.boolean()
    .default(true)
    .description('海豹进程异常退出时自动退避重启'),

  maxRestarts: Schema.natural()
    .min(0)
    .max(50)
    .default(5)
    .description('连续异常重启最大次数（0 表示不限）'),

  webuiPort: Schema.natural()
    .min(0)
    .max(65535)
    .default(0)
    .description('海豹内部 WebUI 监听端口（0 表示自动分配本地空闲端口，推荐）'),

  enableWebUIProxy: Schema.boolean()
    .default(true)
    .description('通过 LLBot WebUI 反向代理海豹管理界面（统一鉴权，不对外暴露额外端口）'),

  consumeMatchedMessages: Schema.boolean()
    .default(true)
    .description('当海豹命中并处理消息时拦截后续 LLBot 插件，避免重复响应'),

  messageTimeoutMs: Schema.natural()
    .min(500)
    .max(60_000)
    .default(8_000)
    .role('ms')
    .description('单条消息同步等待海豹消费判定的超时时间'),

  referrerTtlSec: Schema.natural()
    .min(30)
    .max(3600)
    .default(600)
    .description('官方 QQ 机器人被动回复 referrer 映射缓存时长（秒）'),

  logLevel: Schema.union([
    Schema.const(-1).description('Debug (-1)'),
    Schema.const(0).description('Info (0)'),
    Schema.const(1).description('Warn (1)'),
    Schema.const(2).description('Error (2)'),
  ])
    .default(0)
    .description('海豹核心日志等级'),

  extraArgs: Schema.array(Schema.string())
    .default([])
    .description('传递给 sealdice-core 的附加命令行参数'),
})
