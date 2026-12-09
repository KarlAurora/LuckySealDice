import { Context, Service } from '@luckylillia-dev/plugin-sdk'
import { registerActionHandlers } from './bridge/action-handler.js'
import { attachBotBridge, collectBotSnapshots } from './bridge/bot-bridge.js'
import type { Config } from './config.js'
import { ReferrerStore } from './protocol/referrer-store.js'
import { LoopbackRpcServer, RpcError } from './protocol/rpc-server.js'
import { SealDiceProcessManager } from './runtime/process-manager.js'
import type {
  CoreHelloParams,
  CoreHelloResult,
  SealDiceCoreStatus,
  SealDiceExecuteParams,
  SealDiceExecuteResult,
  SealDiceRollParams,
  SealDiceRollResult,
  SealDiceRuntimeSnapshot,
} from './types.js'

declare module 'cordis' {
  interface Context {
    sealdice: SealDiceService
  }
}

export class SealDiceService extends Service {
  static inject = ['bots', 'http']

  readonly rpc: LoopbackRpcServer
  readonly referrers: ReferrerStore
  readonly processManager: SealDiceProcessManager
  private helloReceived = false
  private actionDisposers: Array<() => void> = []

  constructor(
    ctx: Context,
    public readonly config: Config,
  ) {
    super(ctx, 'sealdice')
    const log = ctx.logger('sealdice')

    this.referrers = new ReferrerStore(config.referrerTtlSec)
    this.rpc = new LoopbackRpcServer({
      defaultTimeoutMs: config.messageTimeoutMs,
      onConnect: () => {
        log.info('sealdice-core IPC WebSocket connected')
      },
      onDisconnect: (code, reason) => {
        this.helloReceived = false
        log.info(`sealdice-core IPC WebSocket disconnected (${code}${reason ? `: ${reason}` : ''})`)
      },
      onError: (err) => {
        log.warn(`sealdice-core IPC error: ${err.message}`)
      },
    })

    this.processManager = new SealDiceProcessManager(ctx, config, this.rpc)
  }

  protected async [Service.init]() {
    const log = this.ctx.logger('sealdice')

    const disposeHello = this.rpc.handle<CoreHelloParams, CoreHelloResult>(
      'llbot.hello',
      (params) => {
        this.helloReceived = true
        this.processManager.markHello(params)
        const bots = collectBotSnapshots(this.ctx)
        log.info(
          `sealdice-core ready (version=${params.coreVersion}, pid=${params.pid}, bots=${bots.length})`,
        )
        return {
          ok: true,
          instanceId: 'default',
          bots,
        }
      },
    )

    this.actionDisposers = [
      disposeHello,
      ...registerActionHandlers(this.ctx, this.rpc, this.referrers),
    ]

    attachBotBridge(this.ctx, this.config, this.rpc, this.referrers)

    // Always bind the loopback IPC server so even external/test sidecars can attach.
    await this.rpc.start()

    if (this.config.autoStart) {
      // Do not block Cordis plugin mount on binary download or process boot.
      void this.processManager.start().catch((err) => {
        log.error(`Auto-start sealdice-core failed: ${String(err)}`)
      })
    }

    return async () => {
      for (const dispose of this.actionDisposers) {
        dispose()
      }
      this.actionDisposers = []
      this.referrers.clear()
      await this.processManager.stop('plugin-unload')
      await this.rpc.close()
    }
  }

  get isReady(): boolean {
    return this.rpc.isConnected && this.helloReceived
  }

  get ipcUrl(): string | null {
    return this.rpc.address
  }

  get ipcToken(): string {
    return this.rpc.token
  }

  getRuntimeSnapshot(): SealDiceRuntimeSnapshot {
    return this.processManager.getSnapshot(this.ctx.bots.size)
  }

  getRecentLogs(): string[] {
    return this.processManager.recentLogs
  }

  async start(): Promise<void> {
    await this.processManager.start()
  }

  async stop(reason = 'manual-stop'): Promise<void> {
    await this.processManager.stop(reason)
  }

  async restart(): Promise<void> {
    await this.processManager.restart()
  }

  async getCoreStatus(): Promise<SealDiceCoreStatus> {
    this.ensureReady('dice.status')
    return this.rpc.call<SealDiceCoreStatus>('dice.status', {})
  }

  async roll(params: SealDiceRollParams | string): Promise<SealDiceRollResult> {
    this.ensureReady('dice.roll')
    const payload: SealDiceRollParams =
      typeof params === 'string' ? { expr: params } : params
    return this.rpc.call<SealDiceRollResult>('dice.roll', payload)
  }

  async execute(params: SealDiceExecuteParams): Promise<SealDiceExecuteResult> {
    this.ensureReady('dice.execute')
    return this.rpc.call<SealDiceExecuteResult>('dice.execute', params)
  }

  private ensureReady(method: string): void {
    if (!this.isReady) {
      throw new RpcError(-32000, `SealDice core is not ready to handle "${method}"`)
    }
  }
}
