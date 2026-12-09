import { Schema } from '@luckylillia-dev/plugin-sdk'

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
}

export const Config: Schema<Config> = Schema.object({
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
