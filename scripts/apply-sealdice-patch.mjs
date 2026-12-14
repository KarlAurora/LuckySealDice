#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const REPO_ROOT = path.resolve(__dirname, '..')
const BRIDGE_DIR = path.join(REPO_ROOT, 'go-bridge')

const DEFAULT_UPSTREAM_DIR = path.join(REPO_ROOT, '.sealdice-upstream')
const DEFAULT_UPSTREAM_REPO = 'https://github.com/sealdice/sealdice-core.git'
const DEFAULT_UPSTREAM_REF = 'master'

const OVERLAY_FILES = [
  ['main_llbot_embedded.go', 'main_llbot_embedded.go'],
  ['dice/platform_adapter_llbot.go', 'dice/platform_adapter_llbot.go'],
  ['dice/platform_adapter_llbot_endpoints.go', 'dice/platform_adapter_llbot_endpoints.go'],
  ['dice/platform_adapter_llbot_handlers.go', 'dice/platform_adapter_llbot_handlers.go'],
  ['dice/platform_adapter_llbot_message.go', 'dice/platform_adapter_llbot_message.go'],
  ['dice/platform_adapter_llbot_rpc.go', 'dice/platform_adapter_llbot_rpc.go'],
  ['dice/platform_adapter_llbot_test.go', 'dice/platform_adapter_llbot_test.go'],
]

const PATCH_SPECS = [
  {
    file: 'main.go',
    marker: 'LLBotIPC',
    replace: (content) =>
      content.replace(
        /ContainerMode\s+bool\s+`[^`]+`/,
        (match) =>
          `${match}\n` +
          `\t\tLLBotIPC               string \`description:"LuckyLilliaBot IPC WebSocket地址" long:"llbot-ipc"\``,
      ),
  },
  {
    file: 'main.go',
    marker: 'runLLBotEmbedded(',
    replace: (content) =>
      content.replace(
        /trayInit\(diceManager\)/,
        `if isLLBotEmbeddedMode() {\n` +
          `\t\trunLLBotEmbedded(diceManager, opts.LLBotIPC, cleanUp)\n` +
          `\t\treturn\n` +
          `\t}\n` +
          `\ttrayInit(diceManager)`,
      ),
  },
  {
    file: 'main.go',
    marker: 'tempDirWarn-llbot-guard',
    replace: (content) =>
      content.replace(
        /if strings\.HasPrefix\(cwd, os\.TempDir\(\)\) \{/,
        `// tempDirWarn-llbot-guard\n` +
          `\tconfigureLLBotEmbeddedMode(opts.LLBotIPC)\n` +
          `\tif strings.HasPrefix(cwd, os.TempDir()) && !isLLBotEmbeddedMode() {`,
      ),
  },
  {
    file: 'main.go',
    marker: 'hideWindow-llbot-guard',
    replace: (content) =>
      content.replace(
        /if !opts\.ShowConsole \|\| opts\.MultiInstanceOnWindows \{/,
        `// hideWindow-llbot-guard\n\tif (!opts.ShowConsole || opts.MultiInstanceOnWindows) && !isLLBotEmbeddedMode() {`,
      ),
  },
  {
    file: 'main.go',
    marker: 'llbot-skip-diceServe',
    replace: (content) =>
      content.replace(
        /defer dice\.ErrorLogAndContinue\(d\)\r?\n(?:\r?\n)?(\s*)switch conn\.Platform \{/,
        (_, indent) =>
          `defer dice.ErrorLogAndContinue(d)\n\n` +
          `${indent}// llbot-skip-diceServe: lifecycle is managed by LLBotIPCClient, never ServeQQ/Serve*\n` +
          `${indent}if conn.ProtocolType == "llbot" {\n` +
          `${indent}\treturn\n` +
          `${indent}}\n\n` +
          `${indent}switch conn.Platform {`,
      ),
  },
  {
    file: 'tray_windows.go',
    optional: true,
    marker: 'llbot-no-systray-tooltip',
    replace: (content) =>
      content.replace(
        /if systrayQuited \{/,
        `// llbot-no-systray-tooltip\n\t\t\tif systrayQuited || isLLBotEmbeddedMode() {`,
      ),
  },
  {
    file: 'tray_darwin.go',
    optional: true,
    marker: 'llbot-no-systray-tooltip',
    replace: (content) =>
      content.replace(
        /if systrayQuited \{/,
        `// llbot-no-systray-tooltip\n\t\t\tif systrayQuited || isLLBotEmbeddedMode() {`,
      ),
  },
  {
    file: 'dice/platform_adapter_qq_helper.go',
    marker: 'llbot-serveqq-guard',
    replace: (content) =>
      content.replace(
        /([ \t]*)case "onebot":/,
        (_, indent) =>
          `${indent}case "llbot":\n` +
          `${indent}\t// llbot-serveqq-guard: lifecycle is managed by LLBotIPCClient\n` +
          `${indent}\treturn\n` +
          `${indent}case "onebot":`,
      ),
  },
  {
    file: 'dice/im_session.go',
    marker: 'llbot-unmarshal-yaml',
    replace: (content) =>
      content.replace(
        /ep\.EndPointInfoBase = val\.EndPointInfoBase\r?\n\r?\n(\s*)switch val\.Platform \{/,
        (_, indent) =>
          `ep.EndPointInfoBase = val.EndPointInfoBase\n\n` +
          `${indent}// llbot-unmarshal-yaml\n` +
          `${indent}if ep.ProtocolType == "llbot" {\n` +
          `${indent}\tvar val struct {\n` +
          `${indent}\t\tAdapter *PlatformAdapterLLBot \`yaml:"adapter"\`\n` +
          `${indent}\t}\n` +
          `${indent}\terr = value.Decode(&val)\n` +
          `${indent}\tif err != nil {\n` +
          `${indent}\t\treturn err\n` +
          `${indent}\t}\n` +
          `${indent}\tif val.Adapter == nil {\n` +
          `${indent}\t\tval.Adapter = &PlatformAdapterLLBot{}\n` +
          `${indent}\t}\n` +
          `${indent}\tep.Adapter = val.Adapter\n` +
          `${indent}\treturn nil\n` +
          `${indent}}\n\n` +
          `${indent}switch val.Platform {`,
      ),
  },
  {
    file: 'dice/im_session.go',
    marker: 'llbot-bind-runtime',
    replace: (content) =>
      content.replace(
        /if ep\.Adapter == nil \{\r?\n\t\treturn\r?\n\t\}\r?\n\r?\n(\s*)switch ep\.Platform \{/,
        (_, indent) =>
          `if ep.Adapter == nil {\n` +
          `\t\treturn\n` +
          `\t}\n\n` +
          `${indent}// llbot-bind-runtime\n` +
          `${indent}if ep.ProtocolType == "llbot" {\n` +
          `${indent}\tif pa, ok := ep.Adapter.(*PlatformAdapterLLBot); ok && pa != nil {\n` +
          `${indent}\t\tpa.EndPoint = ep\n` +
          `${indent}\t}\n` +
          `${indent}\treturn\n` +
          `${indent}}\n\n` +
          `${indent}switch ep.Platform {`,
      ),
  },
  {
    file: 'api/conn.go',
    optional: true,
    marker: 'llbot-conn-set',
    replace: (content) =>
      content.replace(
        /case "pureonebot":[\s\S]*?ad\.IgnoreFriendRequest = v\.IgnoreFriendRequest/,
        (match) =>
          `${match}\n` +
          `\t\tcase "llbot":\n` +
          `\t\t\t// llbot-conn-set: managed by LuckyLilliaBot; skip legacy Gocq fields`,
      ),
  },
]

function parseArgs(argv) {
  const options = {
    targetDir: DEFAULT_UPSTREAM_DIR,
    repoUrl: DEFAULT_UPSTREAM_REPO,
    gitRef: DEFAULT_UPSTREAM_REF,
    shouldClone: false,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (arg === '--clone') options.shouldClone = true
    else if (arg === '--target' && argv[i + 1]) options.targetDir = path.resolve(argv[++i])
    else if (arg === '--repo' && argv[i + 1]) options.repoUrl = argv[++i]
    else if (arg === '--ref' && argv[i + 1]) options.gitRef = argv[++i]
  }
  return options
}

function ensureUpstreamRepo(options) {
  if (options.shouldClone && !existsSync(options.targetDir)) {
    console.log(`[clone] ${options.repoUrl} (${options.gitRef}) -> ${options.targetDir}`)
    execFileSync(
      'git',
      ['clone', '--depth', '1', '--branch', options.gitRef, options.repoUrl, options.targetDir],
      { stdio: 'inherit' },
    )
  }

  if (!existsSync(path.join(options.targetDir, 'main.go'))) {
    throw new Error(
      `Target directory does not look like sealdice-core (missing main.go): ${options.targetDir}\n` +
        `Hint: pass --clone to automatically fetch sealdice-core.`,
    )
  }
}

function copyOverlayFiles(targetDir) {
  for (const [srcRel, dstRel] of OVERLAY_FILES) {
    const srcPath = path.join(BRIDGE_DIR, srcRel)
    const dstPath = path.join(targetDir, dstRel)
    mkdirSync(path.dirname(dstPath), { recursive: true })
    copyFileSync(srcPath, dstPath)
    console.log(`[copy] ${srcRel} -> ${dstRel}`)
  }
}

function patchFileOnce(filePath, marker, replacer) {
  const original = readFileSync(filePath, 'utf8')
  if (original.includes(marker)) {
    console.log(`[skip] ${path.basename(filePath)} already patched (${marker})`)
    return
  }
  const updated = replacer(original)
  if (updated === original) {
    throw new Error(`Anchor not found while patching ${filePath} (marker: ${marker})`)
  }
  writeFileSync(filePath, updated, 'utf8')
  console.log(`[patched] ${path.basename(filePath)}`)
}

function applySourcePatches(targetDir) {
  for (const spec of PATCH_SPECS) {
    const fullPath = path.join(targetDir, spec.file)
    if (spec.optional && !existsSync(fullPath)) continue
    patchFileOnce(fullPath, spec.marker, spec.replace)
  }
}

function main() {
  const options = parseArgs(process.argv.slice(2))
  ensureUpstreamRepo(options)
  copyOverlayFiles(options.targetDir)
  applySourcePatches(options.targetDir)
  console.log('\nDone! sealdice-core has been patched with PlatformAdapterLLBot.')
}

main()
