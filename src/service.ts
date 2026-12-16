import { Context, Service } from '@luckylillia-dev/plugin-sdk'
import { ChatContextStore } from './ai/context-store.js'
import { RollNarrationEngine } from './ai/narrator.js'
import { AiNarrationStateStore } from './ai/state-store.js'
import { registerActionHandlers } from './bridge/action-handler.js'
import { attachBotBridge, collectBotSnapshots } from './bridge/bot-bridge.js'
import type { Config } from './config.js'
import { ReferrerStore } from './protocol/referrer-store.js'
import { LoopbackRpcServer, RPC_ERROR_CODE, RpcError } from './protocol/rpc-server.js'
import { SealDiceProcessManager } from './runtime/process-manager.js'
import type {
  AiNarrationRuntimeStatus,
  CoreHelloParams,
  CoreHelloResult,
  LLBotAiProvider,
  NarrationOutcome,
  RollNarrationPreviewInput,
  RollNarratorHandler,
  SealDiceCoreStatus,
  SealDiceExecuteParams,
  SealDiceExecuteResult,
  SealDiceRollParams,
  SealDiceRollResult,
  SealDiceRuntimeSnapshot,
} from './types.js'
import { formatErrorMessage } from './utils/error.js'

const MIN_CONTEXT_BUFFER_SIZE = 20
const RPC_METHOD_HELLO = 'llbot.hello'
const RPC_METHOD_DICE_STATUS = 'dice.status'
const RPC_METHOD_DICE_ROLL = 'dice.roll'
const RPC_METHOD_DICE_EXECUTE = 'dice.execute'

declare module 'cordis' {
  interface Context {
    sealdice: SealDiceService
    ai?: LLBotAiProvider
  }
}

/**
 * Cordis service (`ctx.sealdice`) managing the embedded `sealdice-core` sidecar,
 * its loopback JSON-RPC IPC bridge, bot message forwarding, and AI roll narration.
 */
export class SealDiceService extends Service {
  static inject = ['bots', 'http']

  readonly rpc: LoopbackRpcServer
  readonly referrers: ReferrerStore
  readonly processManager: SealDiceProcessManager
  readonly chatContext: ChatContextStore
  readonly aiStateStore: AiNarrationStateStore
  readonly rollNarrator: RollNarrationEngine
  private hasReceivedHello = false
  private actionDisposers: Array<() => void> = []

  constructor(
    ctx: Context,
    public config: Config,
  ) {
    super(ctx, 'sealdice')
    const log = ctx.logger('sealdice')

    this.referrers = new ReferrerStore(config.referrerTtlSec)
    this.chatContext = new ChatContextStore(
      Math.max(MIN_CONTEXT_BUFFER_SIZE, config.aiNarration.contextMessages),
    )
    this.aiStateStore = new AiNarrationStateStore()
    this.rollNarrator = new RollNarrationEngine()
    this.rpc = new LoopbackRpcServer({
      defaultTimeoutMs: config.messageTimeoutMs,
      onConnect: () => {
        log.info('sealdice-core IPC WebSocket connected')
      },
      onDisconnect: (code, reason) => {
        this.hasReceivedHello = false
        log.info(`sealdice-core IPC WebSocket disconnected (${code}${reason ? `: ${reason}` : ''})`)
      },
      onError: (err) => {
        log.warn(`sealdice-core IPC error: ${err.message}`)
      },
    })

    // Pass a dynamic config getter so hot-reloaded settings immediately apply on next start/restart.
    this.processManager = new SealDiceProcessManager(ctx, () => this.config, this.rpc)
  }

  protected async [Service.init]() {
    const log = this.ctx.logger('sealdice')

    const storageDir = (await this.ctx.storage?.dir('global').catch(() => null)) ?? null
    await this.aiStateStore.init(storageDir)
    this.rollNarrator.personaBridge.configurePaths({ sealdiceStorageDir: storageDir })
    void this.rollNarrator.personaBridge
      .resolveStatus(this.config.aiNarration)
      .then((personaStatus) => {
        if (personaStatus.personaName) {
          this.ctx
            .logger('sealdice:ai')
            .info(
              `Synced LuckyGemini persona: ${personaStatus.personaName}${personaStatus.styleName ? ` (${personaStatus.styleName})` : ''} [${personaStatus.activeSource}]`,
            )
        }
      })
      .catch(() => {})

    const disposeHello = this.rpc.handle<CoreHelloParams, CoreHelloResult>(
      RPC_METHOD_HELLO,
      (params) => {
        this.hasReceivedHello = true
        this.processManager.markHello(params)
        const bots = collectBotSnapshots(this.ctx)
        log.info(
          `sealdice-core ready (version=${params.coreVersion}, pid=${params.pid}, bots=${bots.length})`,
        )
        return { isOk: true, bots }
      },
    )

    const aiOptions = {
      getConfig: () => this.config,
      contextStore: this.chatContext,
      stateStore: this.aiStateStore,
      engine: this.rollNarrator,
    }

    this.ctx.on('internal/update' as any, (nextConfig: Config) => {
      if (!nextConfig || typeof nextConfig !== 'object') return
      this.config = nextConfig
      this.referrers.setTtlSec(nextConfig.referrerTtlSec)
      this.chatContext.setMaxMessagesPerChannel(
        Math.max(MIN_CONTEXT_BUFFER_SIZE, nextConfig.aiNarration.contextMessages),
      )
      this.rpc.setDefaultTimeoutMs(nextConfig.messageTimeoutMs)
      log.info(
        `Config hot-updated (aiNarration.enabled=${nextConfig.aiNarration.enabled}, mode=${nextConfig.aiNarration.mode}, source=${nextConfig.aiNarration.providerSource})`,
      )
    })

    this.actionDisposers = [
      disposeHello,
      ...registerActionHandlers(this.ctx, this.rpc, this.referrers, aiOptions),
    ]

    attachBotBridge(this.ctx, () => this.config, this.rpc, this.referrers, aiOptions)

    // Always bind the loopback IPC server so external or test sidecars can attach even when autoStart is off.
    await this.rpc.start()

    if (this.config.autoStart) {
      // Do not block Cordis plugin mount on binary download or process boot.
      void this.processManager.start().catch((err) => {
        log.error(`Auto-start sealdice-core failed: ${formatErrorMessage(err)}`)
      })
    }

    return async () => {
      for (const dispose of this.actionDisposers) {
        dispose()
      }
      this.actionDisposers = []
      this.referrers.clear()
      this.chatContext.clear()
      await this.processManager.stop('plugin-unload')
      await this.rpc.close()
    }
  }

  /** Whether the sidecar IPC socket is open and `llbot.hello` handshake has succeeded. */
  get isReady(): boolean {
    return this.rpc.isConnected && this.hasReceivedHello
  }

  /** Loopback WebSocket URL for the IPC server, or `null` if not started. */
  get ipcUrl(): string | null {
    return this.rpc.address
  }

  /** Per-session bearer token required by the loopback IPC server. */
  get ipcToken(): string {
    return this.rpc.token
  }

  /** Return a snapshot of sidecar runtime state and connected bot count. */
  getRuntimeSnapshot(): SealDiceRuntimeSnapshot {
    return this.processManager.getSnapshot(this.ctx.bots.size)
  }

  /** Return buffered stdout/stderr lines captured from the sidecar process. */
  getRecentLogs(): string[] {
    return this.processManager.recentLogs
  }

  /** Start the managed `sealdice-core` sidecar process. */
  async start(): Promise<void> {
    await this.processManager.start()
  }

  /** Gracefully stop the managed `sealdice-core` sidecar process. */
  async stop(reason = 'manual-stop'): Promise<void> {
    await this.processManager.stop(reason)
  }

  /** Restart the managed `sealdice-core` sidecar process. */
  async restart(): Promise<void> {
    await this.processManager.restart()
  }

  /** Query live core readiness, uptime, memory usage, and synced endpoints via `dice.status`. */
  async getCoreStatus(): Promise<SealDiceCoreStatus> {
    this.ensureReady(RPC_METHOD_DICE_STATUS)
    return this.rpc.call<SealDiceCoreStatus>(RPC_METHOD_DICE_STATUS, {})
  }

  /** Evaluate a dicescript expression directly inside sealdice-core via `dice.roll`. */
  async roll(params: SealDiceRollParams | string): Promise<SealDiceRollResult> {
    this.ensureReady(RPC_METHOD_DICE_ROLL)
    const payload: SealDiceRollParams = typeof params === 'string' ? { expr: params } : params
    return this.rpc.call<SealDiceRollResult>(RPC_METHOD_DICE_ROLL, payload)
  }

  /** Execute a SealDice command in a headless capture endpoint via `dice.execute`. */
  async execute(params: SealDiceExecuteParams): Promise<SealDiceExecuteResult> {
    this.ensureReady(RPC_METHOD_DICE_EXECUTE)
    return this.rpc.call<SealDiceExecuteResult>(RPC_METHOD_DICE_EXECUTE, params)
  }

  /**
   * Register an external AI roll narrator (e.g. from another LLBot AI plugin) to take over
   * custom roll/check narration. Returns a disposer function to unregister cleanly.
   */
  registerRollNarrator(name: string, handler: RollNarratorHandler): () => void {
    const log = this.ctx.logger('sealdice:ai')
    log.info(`External roll narrator registered: ${name}`)
    const dispose = this.rollNarrator.registerNarrator(name, handler)
    return () => {
      dispose()
      log.info(`External roll narrator unregistered: ${name}`)
    }
  }

  /**
   * Bind a LuckyLilliaBot `ctx.ai` provider (such as LuckyGemini's AgyAiProviderService
   * or `@luckylillia/plugin-aiprovider`). Returns a disposer to detach cleanly on unload.
   */
  attachAiProvider(provider: LLBotAiProvider | null): () => void {
    const log = this.ctx.logger('sealdice:ai')
    if (provider) {
      const names = provider.list().map((item) => item.name).filter(Boolean)
      log.info(
        `Attached LLBot ctx.ai provider${names.length > 0 ? ` (${names.join(', ')})` : ''}`,
      )
    }
    const dispose = this.rollNarrator.attachAiProvider(provider)
    return () => {
      dispose()
      if (provider) {
        log.info('Detached LLBot ctx.ai provider')
      }
    }
  }

  /** Return synchronous AI narration status using cached persona metadata. */
  getAiNarrationStatus(): AiNarrationRuntimeStatus {
    return this.rollNarrator.getStatus(this.config.aiNarration, this.aiStateStore)
  }

  /** Return AI narration status after asynchronously refreshing LuckyGemini persona metadata. */
  async getAiNarrationStatusAsync(): Promise<AiNarrationRuntimeStatus> {
    return this.rollNarrator.getStatusAsync(this.config.aiNarration, this.aiStateStore)
  }

  /** Preview AI narration output for a synthetic roll/check result without sending chat messages. */
  async previewRollNarration(input: RollNarrationPreviewInput): Promise<NarrationOutcome> {
    return this.rollNarrator.preview(
      input,
      this.config.aiNarration,
      this.ctx.logger('sealdice:ai'),
    )
  }

  private ensureReady(method: string): void {
    if (!this.isReady) {
      throw new RpcError(
        RPC_ERROR_CODE.SERVER_ERROR,
        `SealDice core is not ready to handle "${method}"`,
      )
    }
  }
}
