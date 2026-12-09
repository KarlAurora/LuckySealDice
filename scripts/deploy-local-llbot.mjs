#!/usr/bin/env node
import { execSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')

const llbotRoot = path.resolve(process.argv[2] || 'D:\\LuckyLillia\\bin\\llbot')
const dataDir = path.join(llbotRoot, 'data')
const pluginDest = path.join(dataDir, 'plugins', 'luckylillia-plugin-sealdice')
const hostBinDir = path.join(dataDir, 'plugin-data', 'luckylillia-plugin-sealdice', 'bin', 'latest')

if (!existsSync(dataDir)) {
  throw new Error(`LuckyLilliaBot data directory not found: ${dataDir}`)
}

const libDir = path.join(repoRoot, 'lib')
if (!existsSync(path.join(libDir, 'index.js'))) {
  throw new Error('Plugin is not built yet. Run "npm run build" first.')
}

console.log(`[deploy] Installing plugin files to ${pluginDest}`)
mkdirSync(pluginDest, { recursive: true })

for (const entry of ['lib', 'webui']) {
  const dest = path.join(pluginDest, entry)
  if (existsSync(dest)) rmSync(dest, { recursive: true, force: true })
  cpSync(path.join(repoRoot, entry), dest, { recursive: true })
}
for (const file of ['package.json', 'README.md']) {
  cpSync(path.join(repoRoot, file), path.join(pluginDest, file))
}

console.log('[deploy] Installing runtime-only dependencies (--omit=dev)...')
execSync('npm install --omit=dev --no-audit --no-fund', {
  cwd: pluginDest,
  stdio: 'inherit',
})

const binName = process.platform === 'win32' ? 'sealdice-core-llbot-windows-amd64.exe' : 'sealdice-core-llbot-linux-amd64'
const builtBin = path.join(repoRoot, 'bin', binName)
if (existsSync(builtBin)) {
  mkdirSync(hostBinDir, { recursive: true })
  const destBin = path.join(hostBinDir, binName)
  cpSync(builtBin, destBin)
  console.log(`[deploy] Synced compiled binary to ${destBin}`)
} else {
  console.log(`[deploy] Notice: local binary ${builtBin} not found; plugin will use configured binaryMode.`)
}

console.log('\n[deploy] Done! Now open LuckyLilliaBot WebUI -> 插件 -> 本地安装 -> 扫描 -> 信任并启用 "海豹骰核心 (LuckySealDice)".')
