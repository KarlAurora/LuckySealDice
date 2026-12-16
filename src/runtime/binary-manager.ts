import { chmod, mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import path from 'node:path'
import type { Context } from '@luckylillia-dev/plugin-sdk'
import type { Config } from '../config.js'

const GOOS_MAP: Record<string, string> = {
  win32: 'windows',
  linux: 'linux',
  darwin: 'darwin',
  android: 'android',
}

const GOARCH_MAP: Record<string, string> = {
  x64: 'amd64',
  arm64: 'arm64',
  ia32: '386',
}

const DEFAULT_RELEASE_TAG = 'latest'
const GITHUB_RELEASES_BASE_URL = 'https://github.com'
const EXECUTABLE_FILE_MODE = 0o755
const SAFE_TAG_REPLACE_RE = /[^a-zA-Z0-9._-]/g

/** Normalized Go cross-compilation target metadata for a sidecar binary release asset. */
export interface PlatformTarget {
  goos: string
  goarch: string
  ext: string
  assetName: string
}

/**
 * Map a Node.js `(platform, arch)` tuple to its corresponding Go release binary target.
 */
export function detectPlatformTarget(
  platform: NodeJS.Platform = process.platform,
  arch: string = process.arch,
): PlatformTarget {
  const goos = GOOS_MAP[platform]
  const goarch = GOARCH_MAP[arch]
  if (!goos || !goarch) {
    throw new Error(`Unsupported platform/arch for sealdice-core: ${platform}/${arch}`)
  }

  const ext = goos === 'windows' ? '.exe' : ''
  const assetName = `sealdice-core-llbot-${goos}-${goarch}${ext}`
  return { goos, goarch, ext, assetName }
}

/**
 * Construct a GitHub Release asset download URL with optional mirror prefix.
 */
export function buildDownloadUrl(repo: string, tag: string, assetName: string, mirror = ''): string {
  const cleanRepo = repo.trim().replace(/^\/+|\/+$/g, '')
  const rawUrl =
    !tag || tag === DEFAULT_RELEASE_TAG
      ? `${GITHUB_RELEASES_BASE_URL}/${cleanRepo}/releases/latest/download/${assetName}`
      : `${GITHUB_RELEASES_BASE_URL}/${cleanRepo}/releases/download/${encodeURIComponent(tag)}/${assetName}`

  const cleanMirror = mirror.trim()
  if (!cleanMirror) return rawUrl
  return cleanMirror.endsWith('/') ? `${cleanMirror}${rawUrl}` : `${cleanMirror}/${rawUrl}`
}

async function isExistingFile(filePath: string): Promise<boolean> {
  try {
    const info = await stat(filePath)
    return info.isFile()
  } catch {
    return false
  }
}

/** Resolution result identifying the sidecar executable path and where it was sourced from. */
export interface BinaryResolveResult {
  binaryPath: string
  source: 'manual' | 'cache' | 'downloaded'
  assetName: string
}

/**
 * Resolves the sealdice-core sidecar executable from a manual path, local host cache,
 * or GitHub Release download.
 */
export class BinaryManager {
  constructor(
    private readonly ctx: Context,
    private readonly getConfig: () => Config,
  ) {}

  /** Locate or download the sidecar executable according to current plugin configuration. */
  async resolve(): Promise<BinaryResolveResult> {
    const config = this.getConfig()
    const target = detectPlatformTarget()
    const explicitPath = config.binaryPath.trim()

    if (explicitPath) {
      if (!(await isExistingFile(explicitPath))) {
        throw new Error(`Configured sealdice-core binary not found: ${explicitPath}`)
      }
      return {
        binaryPath: explicitPath,
        source: 'manual',
        assetName: path.basename(explicitPath),
      }
    }

    if (config.binaryMode === 'manual') {
      throw new Error('binaryMode is set to "manual" but binaryPath is empty')
    }

    const hostDir = await this.ctx.storage.dir('host')
    const safeTag = (config.releaseTag.trim() || DEFAULT_RELEASE_TAG).replace(SAFE_TAG_REPLACE_RE, '_')
    const binDir = path.join(hostDir, 'bin', safeTag)
    const cachedPath = path.join(binDir, target.assetName)

    if (await isExistingFile(cachedPath)) {
      return {
        binaryPath: cachedPath,
        source: 'cache',
        assetName: target.assetName,
      }
    }

    await this.downloadAndCacheBinary(config, target, binDir, cachedPath)
    return {
      binaryPath: cachedPath,
      source: 'downloaded',
      assetName: target.assetName,
    }
  }

  private async downloadAndCacheBinary(
    config: Config,
    target: PlatformTarget,
    binDir: string,
    cachedPath: string,
  ): Promise<void> {
    const downloadUrl = buildDownloadUrl(
      config.releaseRepo,
      config.releaseTag,
      target.assetName,
      config.githubMirror,
    )

    const log = this.ctx.logger('sealdice:binary')
    log.info(`Downloading sealdice-core (${target.assetName}) from ${downloadUrl}`)

    await mkdir(binDir, { recursive: true })
    const response = await this.ctx.http.fetch(downloadUrl, { method: 'GET' })
    if (!response.ok) {
      throw new Error(
        `Failed to download sealdice-core binary (${response.status} ${response.statusText}) from ${downloadUrl}`,
      )
    }

    const arrayBuf = await response.arrayBuffer()
    if (arrayBuf.byteLength === 0) {
      throw new Error(`Downloaded sealdice-core binary is empty: ${downloadUrl}`)
    }

    const tempPath = `${cachedPath}.tmp-${Date.now()}`
    let isMoved = false
    try {
      await writeFile(tempPath, Buffer.from(arrayBuf))
      if (process.platform !== 'win32') {
        await chmod(tempPath, EXECUTABLE_FILE_MODE)
      }
      await rename(tempPath, cachedPath)
      isMoved = true
    } finally {
      if (!isMoved) {
        await rm(tempPath, { force: true }).catch(() => {})
      }
    }
    log.info(`Cached sealdice-core binary at ${cachedPath}`)
  }
}
