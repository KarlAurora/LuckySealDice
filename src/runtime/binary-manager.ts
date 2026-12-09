import { chmod, mkdir, rename, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Context } from '@luckylillia-dev/plugin-sdk'
import type { Config } from '../config.js'

export interface PlatformTarget {
  goos: string
  goarch: string
  ext: string
  assetName: string
}

export function detectPlatformTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): PlatformTarget {
  const goosMap: Record<string, string> = {
    win32: 'windows',
    linux: 'linux',
    darwin: 'darwin',
    android: 'android',
  }
  const goarchMap: Record<string, string> = {
    x64: 'amd64',
    arm64: 'arm64',
    ia32: '386',
  }

  const goos = goosMap[platform]
  const goarch = goarchMap[arch]
  if (!goos || !goarch) {
    throw new Error(`Unsupported platform/arch for sealdice-core: ${platform}/${arch}`)
  }

  const ext = goos === 'windows' ? '.exe' : ''
  const assetName = `sealdice-core-llbot-${goos}-${goarch}${ext}`
  return { goos, goarch, ext, assetName }
}

export function buildDownloadUrl(repo: string, tag: string, assetName: string, mirror = ''): string {
  const cleanRepo = repo.trim().replace(/^\/+|\/+$/g, '')
  const rawUrl =
    !tag || tag === 'latest'
      ? `https://github.com/${cleanRepo}/releases/latest/download/${assetName}`
      : `https://github.com/${cleanRepo}/releases/download/${encodeURIComponent(tag)}/${assetName}`

  const cleanMirror = mirror.trim()
  if (!cleanMirror) return rawUrl
  return cleanMirror.endsWith('/') ? `${cleanMirror}${rawUrl}` : `${cleanMirror}/${rawUrl}`
}

async function fileExists(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath)
    return info.isFile()
  } catch {
    return false
  }
}

export interface BinaryResolveResult {
  binaryPath: string
  source: 'manual' | 'cache' | 'downloaded'
  assetName: string
}

export class BinaryManager {
  constructor(
    private readonly ctx: Context,
    private readonly config: Config,
  ) {}

  async resolve(): Promise<BinaryResolveResult> {
    const target = detectPlatformTarget()
    const explicitPath = this.config.binaryPath.trim()

    if (explicitPath) {
      if (!(await fileExists(explicitPath))) {
        throw new Error(`Configured sealdice-core binary not found: ${explicitPath}`)
      }
      return {
        binaryPath: explicitPath,
        source: 'manual',
        assetName: path.basename(explicitPath),
      }
    }

    if (this.config.binaryMode === 'manual') {
      throw new Error('binaryMode is set to "manual" but binaryPath is empty')
    }

    const hostDir = await this.ctx.storage.dir('host')
    const safeTag = (this.config.releaseTag.trim() || 'latest').replace(/[^a-zA-Z0-9._-]/g, '_')
    const binDir = path.join(hostDir, 'bin', safeTag)
    const cachedPath = path.join(binDir, target.assetName)

    if (await fileExists(cachedPath)) {
      return {
        binaryPath: cachedPath,
        source: 'cache',
        assetName: target.assetName,
      }
    }

    const url = buildDownloadUrl(
      this.config.releaseRepo,
      this.config.releaseTag,
      target.assetName,
      this.config.githubMirror,
    )

    const log = this.ctx.logger('sealdice:binary')
    log.info(`Downloading sealdice-core (${target.assetName}) from ${url}`)

    await mkdir(binDir, { recursive: true })
    const res = await this.ctx.http.fetch(url, { method: 'GET' })
    if (!res.ok) {
      throw new Error(
        `Failed to download sealdice-core binary (${res.status} ${res.statusText}) from ${url}`,
      )
    }

    const arrayBuf = await res.arrayBuffer()
    if (arrayBuf.byteLength === 0) {
      throw new Error(`Downloaded sealdice-core binary is empty: ${url}`)
    }

    const tmpPath = `${cachedPath}.tmp-${Date.now()}`
    await writeFile(tmpPath, Buffer.from(arrayBuf))
    if (process.platform !== 'win32') {
      await chmod(tmpPath, 0o755)
    }
    await rename(tmpPath, cachedPath)
    log.info(`Cached sealdice-core binary at ${cachedPath}`)

    return {
      binaryPath: cachedPath,
      source: 'downloaded',
      assetName: target.assetName,
    }
  }
}
