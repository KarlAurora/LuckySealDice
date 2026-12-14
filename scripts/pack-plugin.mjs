#!/usr/bin/env node
/**
 * Unified LuckyLilliaBot .tgz local-install package builder.
 * - Inside the llbot-plugin workspace: delegates to shared scripts/llbot-plugin-kit.mjs.
 * - When cloned standalone: runs npm pack into ./dist with identical flags.
 */
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')

function parseCliArgs(argv) {
  let outDir
  let skipBuild = false
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--skip-build') {
      skipBuild = true
    } else if (arg === '--out' && argv[i + 1]) {
      outDir = argv[++i]
    } else if (arg.startsWith('--out=')) {
      outDir = arg.slice('--out='.length)
    } else if (!arg.startsWith('-') && !outDir) {
      outDir = arg
    }
  }
  return { outDir, skipBuild }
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

async function main() {
  const opts = parseCliArgs(process.argv.slice(2))
  const outDir = path.resolve(opts.outDir || path.join(repoRoot, 'dist'))
  const shared = findWorkspaceKit(repoRoot)

  if (shared) {
    const { packPlugin } = await import(pathToFileURL(shared.kitPath).href)
    packPlugin(repoRoot, { outDir, skipBuild: opts.skipBuild })
    return
  }

  const pkg = JSON.parse(readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
  if (!opts.skipBuild) {
    console.log(`[pack:${pkg.name}] Building plugin...`)
    runNpmStandalone(['run', 'build'], repoRoot)
  }
  mkdirSync(outDir, { recursive: true })
  runNpmStandalone(['pack', '--ignore-scripts', '--pack-destination', outDir], repoRoot)
  console.log(`[pack:${pkg.name}] Packed into ${outDir}. Ready for LLBot WebUI -> 插件 -> 本地安装.`)
}

main().catch((err) => {
  console.error(`[pack] Error: ${err instanceof Error ? err.message : String(err)}`)
  process.exit(1)
})
