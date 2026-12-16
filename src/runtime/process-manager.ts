import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { createServer } from 'node:net'
import { createInterface, type Interface as ReadlineInterface } from 'node:readline'
import type { Context } from '@luckylillia-dev/plugin-sdk'
import type { Config } from '../config.js'
import type { LoopbackRpcServer } from '../protocol/rpc-server.js'
import type { CoreHelloParams, SealDiceRuntimeSnapshot, SidecarState } from '../types.js'
import { LOOPBACK_HOST } from '../utils/constants.js'
import { formatErrorMessage } from '../utils/error.js'
import { BinaryManager } from './binary-manager.js'

const MAX_LOG_LINES = 200
const RPC_SHUTDOWN_TIMEOUT_MS = 3_000
const FORCE_KILL_TIMEOUT_MS = 4_000
const RESTART_BASE_DELAY_MS = 1_000
const RESTART_MAX_DELAY_MS = 30_000

async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.once('error', reject)
    server.listen(0, LOOPBACK_HOST, () => {
      const addr = server.address()
      if (!addr || typeof addr === 'string') {
        server.close(() => reject(new Error('Failed to allocate loopback port')))
        return
      }
      const { port } = addr
      server.close((err) => (err ? reject(err) : resolve(port)))
    })
  })
}

/**
 * Manages the lifecycle, stdio log capture, and exponential-backoff restarts of the
 * embedded `sealdice-core` sidecar process.
 */
export class SealDiceProcessManager {
  private child: ChildProcess | null = null
  private state: SidecarState = 'stopped'
  private isStopping = false
  private lifecycleEpoch = 0
  private startPromise: Promise<void> | null = null
  private restartCount = 0
  private restartTimer: ReturnType<typeof setTimeout> | null = null
  private binaryPath: string | null = null
  private dataDir: string | null = null
  private webuiAddr: string | null = null
  private coreVersion: string | null = null
  private capabilities: string[] = []
  private lastError: string | null = null
  private startedAt: number | null = null
  private readonly logBuffer: string[] = []
  private readonly binaryManager: BinaryManager

  constructor(
    private readonly ctx: Context,
    private readonly getConfig: () => Config,
    private readonly rpc: LoopbackRpcServer,
  ) {
    this.binaryManager = new BinaryManager(ctx, getConfig)
  }

  get currentWebuiAddr(): string | null {
    return this.webuiAddr
  }

  get recentLogs(): string[] {
    return [...this.logBuffer]
  }

  /** Return an immutable snapshot of the current sidecar process state. */
  getSnapshot(connectedBots: number): SealDiceRuntimeSnapshot {
    return {
      state: this.state,
      pid: this.child?.pid ?? null,
      ipcPort: this.rpc.listenPort,
      webuiAddr: this.webuiAddr,
      binaryPath: this.binaryPath,
      dataDir: this.dataDir,
      coreVersion: this.coreVersion,
      capabilities: [...this.capabilities],
      connectedBots,
      lastError: this.lastError,
      startedAt: this.startedAt,
      restartCount: this.restartCount,
    }
  }

  /** Record metadata received from the sidecar's `llbot.hello` handshake and mark it running. */
  markHello(hello: CoreHelloParams): void {
    this.coreVersion = hello.coreVersion
    this.capabilities = Array.isArray(hello.capabilities) ? [...hello.capabilities] : []
    if (hello.webuiAddr) {
      this.webuiAddr = hello.webuiAddr
    }
    this.restartCount = 0
    this.lastError = null
    this.state = 'running'
  }

  /** Resolve the sidecar binary and spawn `sealdice-core` in embedded IPC mode. */
  start(): Promise<void> {
    if (this.startPromise) {
      return this.startPromise
    }
    if (this.child) {
      return Promise.resolve()
    }

    const epoch = ++this.lifecycleEpoch
    const pendingStart = this.startInternal(epoch).finally(() => {
      if (this.startPromise === pendingStart) {
        this.startPromise = null
      }
    })
    this.startPromise = pendingStart
    return pendingStart
  }

  /** Gracefully stop the sidecar via RPC shutdown & stdin EOF, falling back to SIGKILL. */
  async stop(reason = 'plugin-dispose'): Promise<void> {
    this.isStopping = true
    this.lifecycleEpoch += 1
    this.clearRestartTimer()

    if (this.startPromise) {
      await this.startPromise.catch(() => {})
    }

    const child = this.child
    if (!child) {
      this.state = 'stopped'
      return
    }

    const log = this.ctx.logger('sealdice:proc')
    let wasRpcShutdownAcked = false
    if (this.rpc.isConnected) {
      try {
        await this.rpc.call('core.shutdown', { reason }, RPC_SHUTDOWN_TIMEOUT_MS)
        wasRpcShutdownAcked = true
      } catch {
        // Fallback to stdin EOF / signal termination below.
      }
    }

    await this.waitForChildExit(child, log, wasRpcShutdownAcked)
    if (this.child === child) {
      this.child = null
    }
    this.state = 'stopped'
  }

  /** Stop the sidecar, reset restart backoff counter, and start it again. */
  async restart(): Promise<void> {
    await this.stop('manual-restart')
    this.restartCount = 0
    await this.start()
  }

  private isStartSuperseded(epoch: number): boolean {
    return this.isStopping || epoch !== this.lifecycleEpoch
  }

  private async startInternal(epoch: number): Promise<void> {
    this.isStopping = false
    this.clearRestartTimer()
    this.lastError = null

    const log = this.ctx.logger('sealdice:proc')

    try {
      this.state = 'resolving-binary'
      const resolved = await this.binaryManager.resolve()
      if (this.isStartSuperseded(epoch)) {
        this.state = 'stopped'
        return
      }
      this.binaryPath = resolved.binaryPath

      this.dataDir = await this.ctx.storage.dir('global')
      await mkdir(this.dataDir, { recursive: true })

      const ipcInfo = await this.rpc.start()
      const config = this.getConfig()
      const webuiPort = config.webuiPort > 0 ? config.webuiPort : await allocateLoopbackPort()
      if (this.isStartSuperseded(epoch)) {
        this.state = 'stopped'
        return
      }
      this.webuiAddr = `${LOOPBACK_HOST}:${webuiPort}`

      const args = this.buildSpawnArgs(config, this.webuiAddr, ipcInfo.url)
      this.state = 'starting'
      this.startedAt = Date.now()
      log.info(
        `Spawning sealdice-core (${resolved.source}): ${this.binaryPath} (cwd=${this.dataDir})`,
      )

      const child = spawn(this.binaryPath, args, {
        cwd: this.dataDir,
        // Keep stdin piped open so the Go sidecar detects an abrupt host crash via stdin EOF.
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...process.env,
          LLBOT_IPC_TOKEN: ipcInfo.token,
          LLBOT_EMBEDDED: '1',
        },
      })

      this.child = child
      this.attachOutputStreams(child)
      this.bindChildLifecycle(child, log)
    } catch (err) {
      if (this.isStartSuperseded(epoch)) {
        this.state = 'stopped'
        return
      }
      this.lastError = formatErrorMessage(err)
      this.state = 'error'
      log.error(`Unable to start sealdice-core: ${this.lastError}`)
      throw err
    }
  }

  private buildSpawnArgs(config: Config, webuiAddr: string, ipcUrl: string): string[] {
    return [
      '--hide-ui',
      '--container-mode',
      '--multi-instance',
      `--address=${webuiAddr}`,
      `--llbot-ipc=${ipcUrl}`,
      `--log-level=${config.logLevel}`,
      ...config.extraArgs,
    ]
  }

  private bindChildLifecycle(child: ChildProcess, log: ReturnType<Context['logger']>): void {
    child.once('error', (err) => {
      this.lastError = err.message
      log.error(`Failed to spawn sealdice-core: ${err.message}`)
      if (this.child === child) {
        this.child = null
      }
      this.state = 'error'
    })

    child.once('exit', (code, signal) => {
      if (this.child === child) {
        this.child = null
      }
      const exitReason = `code=${code ?? 'null'} signal=${signal ?? 'null'}`
      if (this.isStopping) {
        log.info(`sealdice-core exited cleanly (${exitReason})`)
        this.state = 'stopped'
        return
      }

      this.lastError = `sealdice-core exited unexpectedly (${exitReason})`
      log.warn(this.lastError)
      this.scheduleRestart()
    })
  }

  private waitForChildExit(
    child: ChildProcess,
    log: ReturnType<Context['logger']>,
    wasRpcShutdownAcked: boolean,
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.killed) {
        resolve()
        return
      }

      const forceTimer = setTimeout(() => {
        try {
          log.warn('sealdice-core did not exit gracefully, sending SIGKILL')
          child.kill('SIGKILL')
        } catch {
          // Process already exited between timer schedule and kill attempt.
        }
        resolve()
      }, FORCE_KILL_TIMEOUT_MS)
      forceTimer.unref?.()

      child.once('exit', () => {
        clearTimeout(forceTimer)
        resolve()
      })

      try {
        // Closing stdin triggers the Go sidecar's EOF shutdown watcher on all platforms
        // without resorting to Windows' hard-kill TerminateProcess via SIGTERM.
        child.stdin?.end()
        if (process.platform !== 'win32' && !wasRpcShutdownAcked) {
          child.kill('SIGTERM')
        }
      } catch {
        clearTimeout(forceTimer)
        resolve()
      }
    })
  }

  private scheduleRestart(): void {
    const config = this.getConfig()
    if (!config.autoRestart) {
      this.state = 'error'
      return
    }
    if (config.maxRestarts > 0 && this.restartCount >= config.maxRestarts) {
      this.lastError = `sealdice-core exceeded max restarts (${config.maxRestarts})`
      this.state = 'error'
      return
    }

    this.restartCount += 1
    const delayMs = Math.min(
      RESTART_MAX_DELAY_MS,
      RESTART_BASE_DELAY_MS * 2 ** (this.restartCount - 1),
    )
    this.state = 'restarting'
    this.ctx
      .logger('sealdice:proc')
      .warn(`Restarting sealdice-core in ${delayMs}ms (attempt #${this.restartCount})`)

    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (!this.isStopping) {
        void this.start().catch(() => {
          // Error state is already recorded inside startInternal().
        })
      }
    }, delayMs)
    this.restartTimer.unref?.()
  }

  private clearRestartTimer(): void {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer)
      this.restartTimer = null
    }
  }

  private attachOutputStreams(child: ChildProcess): void {
    const coreLog = this.ctx.logger('sealdice:core')
    const readers: ReadlineInterface[] = []

    const pushLine = (level: 'info' | 'warn', line: string) => {
      const trimmed = line.trimEnd()
      if (!trimmed) return
      const timestampedLine = `[${new Date().toISOString()}] ${trimmed}`
      this.logBuffer.push(timestampedLine)
      if (this.logBuffer.length > MAX_LOG_LINES) {
        this.logBuffer.shift()
      }
      if (level === 'warn') coreLog.warn(trimmed)
      else coreLog.info(trimmed)
    }

    if (child.stdout) {
      const stdoutReader = createInterface({ input: child.stdout })
      stdoutReader.on('line', (line) => pushLine('info', line))
      readers.push(stdoutReader)
    }
    if (child.stderr) {
      const stderrReader = createInterface({ input: child.stderr })
      stderrReader.on('line', (line) => pushLine('warn', line))
      readers.push(stderrReader)
    }

    if (readers.length > 0) {
      child.once('close', () => {
        for (const reader of readers) {
          reader.close()
        }
      })
    }
  }
}
