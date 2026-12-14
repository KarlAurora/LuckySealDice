#!/usr/bin/env node
/**
 * Unified local LuckyLilliaBot deployment wrapper.
 * - Inside the llbot-plugin workspace: delegates to shared scripts/llbot-plugin-kit.mjs.
 * - When cloned standalone: runs identical self-contained deployment logic.
 */
import { spawnSync } from 'node:child_process'
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')

function parseCliArgs(argv) {
  let llbotRoot
  let skipBuild = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--skip-build') {
      skipBuild = true
    } else if (arg === '--llbot' && argv[i + 1]) {
      llbotRoot = argv[++i]
    } else if (arg.startsWith('--llbot=')) {
      llbotRoot = arg.slice('--llbot='.length)
    } else if (!arg.startsWith('-') && !llbotRoot) {
      llbotRoot = arg
    }
  }
  return { llbotRoot, skipBuild }
}

function findWorkspaceKit(startDir) {
  let current = startDir
  for (let depth = 0; depth < 4; depth++) {
    const candidate = path.join(current, 'scripts', 'llbot-plugin-kit.mjs')
    if (existsSync(candidate)) {
      return { kitPath: candidate, workspaceRoot: current }
    }
    const parent = path.dirname(current)
    if (parent === current) break
    current = parent
  }
  return null
}

function runNpmStandalone(args, cwd) {
  const candidates = [
    process.env.npm_execpath,
    path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(path.dirname(process.execPath), '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ]
  const npmCli = candidates.find((c) => c && existsSync(c))
  const res = npmCli
    ? spawnSync(process.execPath, [npmCli, ...args], { cwd, stdio: 'inherit' })
    : spawnSync(process.platform === 'win32' ? 'npm.cmd' : 'npm', args, { cwd, stdio: 'inherit' })
  if (res.error) throw res.error
  if (res.status !== 0) throw new Error(`npm ${args.join(' ')} failed with exit code ${res.status}`)
}

async function deployStandalone({ llbotRoot: explicitRoot, skipBuild }) {
  const rawRoot = explicitRoot || process.env.LLBOT_ROOT || 'D:\\LuckyLillia\\bin\\llbot'
  let llbotRoot = path.resolve(rawRoot)
  const nested = path.join(llbotRoot, 'bin', 'llbot')
  if (!existsSync(path.join(llbotRoot, 'data', 'plugins')) && existsSync(path.join(nested, 'data'))) {
    llbotRoot = nested
  }

  const dataDir = path.join(llbotRoot, 'data')
  if (!existsSync(dataDir)) {
    throw new Error(`LuckyLilliaBot data directory not found: ${dataDir}`)
  }

  const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
  if (!skipBuild) {
    console.log(`[deploy:${pkg.name}] Building plugin...`)
    runNpmStandalone(['run', 'build'], repoRoot)
  }

  const pluginDest = path.join(dataDir, 'plugins', ...pkg.name.split('/'))
  console.log(`[deploy:${pkg.name}] Deploying to ${pluginDest}`)
  mkdirSync(pluginDest, { recursive: true })

  for (const item of readdirSync(pluginDest)) {
    if (item === 'node_modules') continue
    rmSync(path.join(pluginDest, item), { recursive: true, force: true })
  }

  const entries = new Set(['package.json'])
  for (const entry of pkg.files || ['lib', 'webui']) {
    const clean = String(entry).replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '')
    if (!clean || clean.startsWith('!') || clean.includes('*')) continue
    if (existsSync(path.join(repoRoot, clean))) entries.add(clean)
  }
  for (const extra of ['README.md', 'LICENSE']) {
    if (existsSync(path.join(repoRoot, extra))) entries.add(extra)
  }

  for (const rel of entries) {
    const dest = path.join(pluginDest, rel)
    mkdirSync(path.dirname(dest), { recursive: true })
    cpSync(path.join(repoRoot, rel), dest, { recursive: true })
  }

  const runtimeDeps = pkg.dependencies && Object.keys(pkg.dependencies)
  if (runtimeDeps && runtimeDeps.length > 0) {
    console.log(`[deploy:${pkg.name}] Installing runtime dependencies (--omit=dev)...`)
    runNpmStandalone(['install', '--omit=dev', '--no-audit', '--no-fund'], pluginDest)
  } else {
    const nm = path.join(pluginDest, 'node_modules')
    if (existsSync(nm)) rmSync(nm, { recursive: true, force: true })
  }

  const postDeployPath = path.join(repoRoot, 'scripts', 'post-deploy.mjs')
  if (existsSync(postDeployPath)) {
    const mod = await import(pathToFileURL(postDeployPath).href)
    const hook = mod.postDeploy ?? mod.default
    if (typeof hook === 'function') {
      await hook({ repoRoot, llbotRoot, dataDir, pluginDest, pkg })
    }
  }

  console.log(`[deploy:${pkg.name}] Done! Open LuckyLilliaBot WebUI -> 插件 -> 扫描本地插件并启用/重载。`)
}

async function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  const shared = findWorkspaceKit(repoRoot)
  if (shared) {
    const { deployPlugin } = await import(pathToFileURL(shared.kitPath).href)
    await deployPlugin(repoRoot, { ...opts, workspaceRoot: shared.workspaceRoot })
  } else {
    await deployStandalone(opts)
  }
}

main().catch((err) => {
  console.error(`[deploy] Error: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
