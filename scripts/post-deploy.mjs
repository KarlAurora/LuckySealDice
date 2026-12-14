/**
 * Plugin-specific post-deploy hook for LuckySealDice.
 * Syncs locally compiled sealdice-core sidecar binary (if present under ./bin)
 * into LLBot's shared host plugin-data directory.
 */
import { cpSync, existsSync, mkdirSync } from 'node:fs'
import path from 'node:path'

const GOOS_MAP = {
  win32: 'windows',
  linux: 'linux',
  darwin: 'darwin',
  android: 'android',
}

const GOARCH_MAP = {
  x64: 'amd64',
  arm64: 'arm64',
  ia32: '386',
}

function resolveBinaryName(platform = process.platform, arch = process.arch) {
  const goos = GOOS_MAP[platform]
  const goarch = GOARCH_MAP[arch]
  if (!goos || !goarch) {
    throw new Error(`Unsupported platform/arch for sealdice-core: ${platform}/${arch}`)
  }
  const ext = goos === 'windows' ? '.exe' : ''
  return `sealdice-core-llbot-${goos}-${goarch}${ext}`
}

export async function postDeploy({ repoRoot, dataDir, pkg }) {
  const binName = resolveBinaryName()
  const builtBin = path.join(repoRoot, 'bin', binName)
  const hostBinDir = path.join(dataDir, 'plugin-data', pkg.name, 'bin', 'latest')

  if (!existsSync(builtBin)) {
    console.log(
      `[post-deploy:${pkg.name}] Local binary ${builtBin} not found; plugin will use configured binaryMode.`,
    )
    return
  }

  mkdirSync(hostBinDir, { recursive: true })
  const destBin = path.join(hostBinDir, binName)
  try {
    cpSync(builtBin, destBin)
    console.log(`[post-deploy:${pkg.name}] Synced compiled sidecar binary to ${destBin}`)
  } catch (err) {
    console.warn(
      `[post-deploy:${pkg.name}] Skipped binary overwrite (likely currently running in LLBot): ${
        err instanceof Error ? err.message : String(err)
      }`,
    )
  }
}
