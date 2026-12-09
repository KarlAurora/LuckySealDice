import { spawn, type ChildProcess } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { createServer } from 'node:net'
import { createInterface } from 'node:readline'
import type { Context } from '@luckylillia-dev/plugin-sdk'
import type { Config } from '../config.js'
import type { LoopbackRpcServer } from '../protocol/rpc-server.js'
import type { CoreHelloParams, SidecarState } from '../types.js'
import { BinaryManager } from './binary-manager.js'

async function allocateLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.unref()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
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

export interface ProcessManagerHooks {
  onStateChange?: (state: SidecarState) => void
}

const MAX_LOG_LINES = 200

export class SealDiceProcessManager {
  private child: ChildProcess | null = null
  private state: SidecarState = 'stopped'
  private stopping = false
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
    private readonly config: Config,
    private readonly rpc: LoopbackRpcServer,
    private readonly hooks: ProcessManagerHooks = {},
  ) {
    this.binaryManager = new BinaryManager(ctx, config)
  }

  get currentState(): SidecarState {
    return this.state
  }

  get currentWebuiAddr(): string | null {
    return this.webuiAddr
  }

  get recentLogs(): string[] {
    return [...this.logBuffer]
  }

  getSnapshot(connectedBots: number) {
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

  markHello(hello: CoreHelloParams): void {
    this.coreVersion = hello.coreVersion
    this.capabilities = Array.isArray(hello.capabilities) ? [...hello.capabilities] : []
    if (hello.webuiAddr) {
      this.webuiAddr = hello.webuiAddr
    }
    this.restartCount = 0
    this.lastError = null
    this.setState('running')
  }

  async start(): Promise<void> {
    if (this.child || this.state === 'starting' || this.state === 'resolving-binary') {
      return
    }
    this.stopping = false
    this.clearRestartTimer()
    this.lastError = null

    const log = this.ctx.logger('sealdice:proc')

    try {
      this.setState('resolving-binary')
      const resolved = await this.binaryManager.resolve()
      this.binaryPath = resolved.binaryPath

      this.dataDir = await this.ctx.storage.dir('global')
      await mkdir(this.dataDir, { recursive: true })

      const ipcInfo = await this.rpc.start()
      const webuiPort =
        this.config.webuiPort > 0 ? this.config.webuiPort : await allocateLoopbackPort()
      this.webuiAddr = `127.0.0.1:${webuiPort}`

      const args = [
        '--hide-ui',
        '--container-mode',
        '--multi-instance',
        `--address=${this.webuiAddr}`,
        `--llbot-ipc=${ipcInfo.url}`,
        '--llbot-base-path=/api/lucky-sealdice/ui',
        `--log-level=${this.config.logLevel}`,
        ...this.config.extraArgs,
      ]

      this.setState('starting')
      this.startedAt = Date.now()
      log.info(`Spawning sealdice-core (${resolved.source}): ${this.binaryPath} (cwd=${this.dataDir})`)

      const child = spawn(this.binaryPath, args, {
        cwd: this.dataDir,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
        env: {
          ...process.env,
          LLBOT_IPC_TOKEN: ipcInfo.token,
          LLBOT_PARENT_PID: String(process.pid),
          LLBOT_EMBEDDED: '1',
        },
      })

      this.child = child
      this.attachOutputStreams(child)

      child.once('error', (err) => {
        this.lastError = err.message
        log.error(`Failed to spawn sealdice-core: ${err.message}`)
        if (this.child === child) {
          this.child = null
        }
        this.setState('error')
      })

      child.once('exit', (code, signal) => {
        if (this.child === child) {
          this.child = null
        }
        const reason = `code=${code ?? 'null'} signal=${signal ?? 'null'}`
        if (this.stopping) {
          log.info(`sealdice-core exited cleanly (${reason})`)
          this.setState('stopped')
          return
        }

        this.lastError = `sealdice-core exited unexpectedly (${reason})`
        log.warn(this.lastError)
        this.scheduleRestart()
      })
    } catch (err) {
      this.lastError = err instanceof Error ? err.message : String(err)
      this.setState('error')
      log.error(`Unable to start sealdice-core: ${this.lastError}`)
      throw err
    }
  }

  async stop(reason = 'plugin-dispose'): Promise<void> {
    this.stopping = true
    this.clearRestartTimer()

    const child = this.child
    if (!child) {
      this.setState('stopped')
      return
    }

    const log = this.ctx.logger('sealdice:proc')
    if (this.rpc.isConnected) {
      try {
        await this.rpc.call('core.shutdown', { reason }, 3_000)
      } catch {
        // fallback to signal termination below
      }
    }

    await new Promise<void>((resolve) => {
      if (child.exitCode !== null || child.killed) {
        resolve()
        return
      }

      const forceTimer = setTimeout(() => {
        try {
          log.warn('sealdice-core did not exit gracefully, sending SIGKILL')
          child.kill('SIGKILL')
        } catch {
          // ignore
        }
        resolve()
      }, 4_000)
      forceTimer.unref?.()

      child.once('exit', () => {
        clearTimeout(forceTimer)
        resolve()
      })

      try {
        child.stdin?.end()
        child.kill('SIGTERM')
      } catch {
        clearTimeout(forceTimer)
        resolve()
      }
    })

    this.child = null
    this.setState('stopped')
  }

  async restart(): Promise<void> {
    await this.stop('manual-restart')
    this.restartCount = 0
    await this.start()
  }

  private scheduleRestart(): void {
    if (!this.config.autoRestart) {
      this.setState('error')
      return
    }
    if (this.config.maxRestarts > 0 && this.restartCount >= this.config.maxRestarts) {
      this.lastError = `sealdice-core exceeded max restarts (${this.config.maxRestarts})`
      this.setState('error')
      return
    }

    this.restartCount += 1
    const delayMs = Math.min(30_000, 1_000 * 2 ** (this.restartCount - 1))
    this.setState('restarting')
    this.ctx
      .logger('sealdice:proc')
      .warn(`Restarting sealdice-core in ${delayMs}ms (attempt #${this.restartCount})`)

    this.restartTimer = setTimeout(() => {
      this.restartTimer = null
      if (!this.stopping) {
        void this.start().catch(() => {
          // error state already recorded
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
    const pushLine = (level: 'info' | 'warn', line: string) => {
      const trimmed = line.trimEnd()
      if (!trimmed) return
      const stamped = `[${new Date().toISOString()}] ${trimmed}`
      this.logBuffer.push(stamped)
      if (this.logBuffer.length > MAX_LOG_LINES) {
        this.logBuffer.shift()
      }
      if (level === 'warn') coreLog.warn(trimmed)
      else coreLog.info(trimmed)
    }

    if (child.stdout) {
      const rlOut = createInterface({ input: child.stdout })
      rlOut.on('line', (line) => pushLine('info', line))
    }
    if (child.stderr) {
      const rlErr = createInterface({ input: child.stderr })
      rlErr.on('line', (line) => pushLine('warn', line))
    }
  }

  private setState(next: SidecarState): void {
    this.state = next
    this.hooks.onStateChange?.(next)
  }
}
