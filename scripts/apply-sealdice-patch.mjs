#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const repoRoot = path.resolve(__dirname, '..')
const bridgeDir = path.join(repoRoot, 'go-bridge')

function parseArgs(argv) {
  const opts = {
    target: path.join(repoRoot, '.sealdice-upstream'),
    repo: 'https://github.com/sealdice/sealdice-core.git',
    ref: 'master',
    clone: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--clone') opts.clone = true
    else if (arg === '--target' && argv[i + 1]) opts.target = path.resolve(argv[++i])
    else if (arg === '--repo' && argv[i + 1]) opts.repo = argv[++i]
    else if (arg === '--ref' && argv[i + 1]) opts.ref = argv[++i]
  }
  return opts
}

function patchFileOnce(filePath, marker, replacer) {
  const original = readFileSync(filePath, 'utf8')
  if (original.includes(marker)) {
    console.log(`[skip] ${path.basename(filePath)} already patched (${marker})`)
    return
  }
  const updated = replacer(original)
  if (updated === original) {
    throw new Error(`Anchor not found while patching ${filePath}`)
  }
  writeFileSync(filePath, updated, 'utf8')
  console.log(`[patched] ${path.basename(filePath)}`)
}

function main() {
  const opts = parseArgs(process.argv.slice(2))

  if (opts.clone && !existsSync(opts.target)) {
    console.log(`[clone] ${opts.repo} (${opts.ref}) -> ${opts.target}`)
    execFileSync('git', ['clone', '--depth', '1', '--branch', opts.ref, opts.repo, opts.target], {
      stdio: 'inherit',
    })
  }

  if (!existsSync(path.join(opts.target, 'main.go'))) {
    throw new Error(
      `Target directory does not look like sealdice-core (missing main.go): ${opts.target}\n` +
        `Hint: pass --clone to automatically fetch sealdice-core.`,
    )
  }

  // 1. Copy standalone Go overlay files
  const overlays = [
    ['main_llbot_embedded.go', 'main_llbot_embedded.go'],
    ['dice/platform_adapter_llbot.go', 'dice/platform_adapter_llbot.go'],
    ['dice/platform_adapter_llbot_rpc.go', 'dice/platform_adapter_llbot_rpc.go'],
    ['dice/platform_adapter_llbot_message.go', 'dice/platform_adapter_llbot_message.go'],
  ]

  for (const [srcRel, dstRel] of overlays) {
    const src = path.join(bridgeDir, srcRel)
    const dst = path.join(opts.target, dstRel)
    mkdirSync(path.dirname(dst), { recursive: true })
    copyFileSync(src, dst)
    console.log(`[copy] ${srcRel} -> ${dstRel}`)
  }

  // 2. Patch main.go: add --llbot-ipc & --llbot-base-path CLI flags and embedded runner hook
  const mainGo = path.join(opts.target, 'main.go')
  patchFileOnce(mainGo, 'LLBotIPC', (content) => {
    const flagAnchor =
      /ContainerMode\s+bool\s+`[^`]+`/
    if (!flagAnchor.test(content)) return content
    return content.replace(
      flagAnchor,
      (match) =>
        `${match}\n` +
        `\t\tLLBotIPC               string \`description:"LuckyLilliaBot IPC WebSocket地址" long:"llbot-ipc"\`\n` +
        `\t\tLLBotBasePath          string \`description:"LuckyLilliaBot WebUI反向代理挂载前缀" long:"llbot-base-path"\``,
    )
  })

  patchFileOnce(mainGo, 'runLLBotEmbedded(', (content) => {
    const trayAnchor = /trayInit\(diceManager\)/
    if (!trayAnchor.test(content)) return content
    return content.replace(
      trayAnchor,
      `if opts.LLBotIPC != "" || os.Getenv("LLBOT_EMBEDDED") == "1" {\n` +
        `\t\trunLLBotEmbedded(diceManager, opts.LLBotIPC, opts.LLBotBasePath, cleanUp)\n` +
        `\t\treturn\n` +
        `\t}\n` +
        `\ttrayInit(diceManager)`,
    )
  })

  // Skip interactive Win32 MessageBox / console hiding in headless LLBot embedded mode
  patchFileOnce(mainGo, 'tempDirWarn-llbot-guard', (content) => {
    const anchor = /if strings\.HasPrefix\(cwd, os\.TempDir\(\)\) \{/
    if (!anchor.test(content)) return content
    return content.replace(
      anchor,
      `// tempDirWarn-llbot-guard\n\tif strings.HasPrefix(cwd, os.TempDir()) && opts.LLBotIPC == "" && os.Getenv("LLBOT_EMBEDDED") != "1" {`,
    )
  })

  patchFileOnce(mainGo, 'hideWindow-llbot-guard', (content) => {
    const anchor = /if !opts\.ShowConsole \|\| opts\.MultiInstanceOnWindows \{/
    if (!anchor.test(content)) return content
    return content.replace(
      anchor,
      `// hideWindow-llbot-guard\n\tif (!opts.ShowConsole || opts.MultiInstanceOnWindows) && opts.LLBotIPC == "" && os.Getenv("LLBOT_EMBEDDED") != "1" {`,
    )
  })

  // Guard systray.SetTooltip 5s ticker on Windows/macOS when running headless without trayInit
  for (const trayFile of ['tray_windows.go', 'tray_darwin.go']) {
    const fullTrayPath = path.join(opts.target, trayFile)
    if (existsSync(fullTrayPath)) {
      patchFileOnce(fullTrayPath, 'llbot-no-systray-tooltip', (content) => {
        const anchor = /if systrayQuited \{/
        if (!anchor.test(content)) return content
        return content.replace(
          anchor,
          `// llbot-no-systray-tooltip\n\t\t\tif systrayQuited || os.Getenv("LLBOT_EMBEDDED") == "1" {`,
        )
      })
    }
  }

  // 3. Patch dice/im_session.go: register "llbot" protocol deserialization in EndPointInfo.UnmarshalYAML
  const imSessionGo = path.join(opts.target, 'dice/im_session.go')
  patchFileOnce(imSessionGo, 'PlatformAdapterLLBot', (content) => {
    const anchor = /case "pureonebot":[\s\S]*?ep\.Adapter = val\.Adapter/
    if (!anchor.test(content)) return content
    return content.replace(
      anchor,
      (match) =>
        `${match}\n` +
        `\t\tcase "llbot":\n` +
        `\t\t\tvar val struct {\n` +
        `\t\t\t\tAdapter *PlatformAdapterLLBot \`yaml:"adapter"\`\n` +
        `\t\t\t}\n` +
        `\t\t\terr = value.Decode(&val)\n` +
        `\t\t\tif err != nil {\n` +
        `\t\t\t\treturn err\n` +
        `\t\t\t}\n` +
        `\t\t\tep.Adapter = val.Adapter`,
    )
  })

  console.log('\nDone! sealdice-core has been patched with PlatformAdapterLLBot.')
}

main()
