import type { Context } from '@luckylillia-dev/plugin-sdk'
import { Config } from './config.js'
import { SealDiceService } from './service.js'
import { attachWebUIRoutes } from './webui-proxy.js'

export const name = 'sealdice'
export const inject = ['bots', 'http'] as const

export { Config } from './config.js'
export { SealDiceService } from './service.js'
export { LoopbackRpcServer, RpcError } from './protocol/rpc-server.js'
export {
  parseSealTextToWireElements,
  satoriToWireElements,
  wireElementsToSatori,
  wireElementsToSealText,
} from './protocol/elements.js'
export { ReferrerStore } from './protocol/referrer-store.js'
export { BinaryManager, buildDownloadUrl, detectPlatformTarget } from './runtime/binary-manager.js'
export type * from './types.js'

export function apply(ctx: Context, config: Config): void {
  ctx.plugin(SealDiceService, config)
  ctx.inject(['sealdice', 'webuiServer'], (innerCtx) => {
    attachWebUIRoutes(innerCtx, innerCtx.sealdice)
  })
}
