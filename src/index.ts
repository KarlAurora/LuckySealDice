import type { Context } from '@luckylillia-dev/plugin-sdk'
import { Config } from './config.js'
import { SealDiceService } from './service.js'
import { attachWebUIRoutes } from './webui-proxy.js'

export const name = 'sealdice'
export const inject = ['bots', 'http'] as const

export {
  AiNarrationConfigSchema,
  Config,
  DEFAULT_AI_NARRATION_SYSTEM_PROMPT,
} from './config.js'
export { SealDiceService } from './service.js'
export { ChatContextStore } from './ai/context-store.js'
export { AiNarrationStateStore } from './ai/state-store.js'
export {
  LuckyGeminiPersonaBridge,
  expandLuckyGeminiMacros,
  normalizeLuckyGeminiPreset,
} from './ai/persona-compat.js'
export {
  RollNarrationEngine,
  buildNarrationMessages,
  cleanModelOutput,
  composeFinalRollText,
  extractResultNumericAnchors,
  isLoopbackUrl,
  resolveChatCompletionsUrl,
} from './ai/narrator.js'
export {
  applyNarratedTextToWireElements,
  classifyTriggerCommand,
  detectRollReply,
  extractPlainTextFromWireElements,
} from './ai/roll-detector.js'
export { LoopbackRpcServer, RPC_ERROR_CODE, RpcError } from './protocol/rpc-server.js'
export {
  parseSealTextToWireElements,
  satoriToWireElements,
  wireElementsToSatori,
  wireElementsToSealText,
} from './protocol/elements.js'
export { ReferrerStore } from './protocol/referrer-store.js'
export { BinaryManager, buildDownloadUrl, detectPlatformTarget } from './runtime/binary-manager.js'
export type * from './types.js'

/**
 * Cordis plugin entry point registering `ctx.sealdice`, optional WebUI routes,
 * and dynamic `ctx.ai` provider binding.
 */
export function apply(ctx: Context, config: Config): void {
  ctx.plugin(SealDiceService, config)
  ctx.inject(['sealdice', 'webuiServer'], (innerCtx) => {
    attachWebUIRoutes(innerCtx, innerCtx.sealdice)
  })
  // Dynamically bind LuckyGemini (`AgyAiProviderService`) or `@luckylillia/plugin-aiprovider` whenever `ctx.ai` is available.
  ctx.inject(['sealdice', 'ai'] as any, (innerCtx: Context) => {
    if (!innerCtx.ai) return
    const detach = innerCtx.sealdice.attachAiProvider(innerCtx.ai)
    innerCtx.effect(() => detach)
  })
}
