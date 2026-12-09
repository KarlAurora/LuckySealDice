import { describe, expect, it } from 'vitest'
import { buildDownloadUrl, detectPlatformTarget } from '../src/runtime/binary-manager.js'

describe('runtime/binary-manager', () => {
  it('maps Node platform/arch pairs to Go release asset names', () => {
    expect(detectPlatformTarget('win32', 'x64')).toEqual({
      goos: 'windows',
      goarch: 'amd64',
      ext: '.exe',
      assetName: 'sealdice-core-llbot-windows-amd64.exe',
    })
    expect(detectPlatformTarget('linux', 'arm64')).toEqual({
      goos: 'linux',
      goarch: 'arm64',
      ext: '',
      assetName: 'sealdice-core-llbot-linux-arm64',
    })
    expect(detectPlatformTarget('darwin', 'arm64').assetName).toBe(
      'sealdice-core-llbot-darwin-arm64',
    )
  })

  it('builds direct and mirrored GitHub Release download URLs', () => {
    expect(
      buildDownloadUrl('KarlAurora/LuckySealDice', 'latest', 'sealdice-core-llbot-linux-amd64'),
    ).toBe(
      'https://github.com/KarlAurora/LuckySealDice/releases/latest/download/sealdice-core-llbot-linux-amd64',
    )

    expect(
      buildDownloadUrl(
        'KarlAurora/LuckySealDice',
        'v0.1.0',
        'sealdice-core-llbot-windows-amd64.exe',
        'https://ghfast.top/',
      ),
    ).toBe(
      'https://ghfast.top/https://github.com/KarlAurora/LuckySealDice/releases/download/v0.1.0/sealdice-core-llbot-windows-amd64.exe',
    )
  })
})
