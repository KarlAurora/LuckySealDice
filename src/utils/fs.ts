import { copyFile, mkdir, open, readdir, readFile, rename, rm } from 'node:fs/promises'
import path from 'node:path'

const WINDOWS_RENAME_FALLBACK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES'])
const RENAME_RETRY_DELAYS_MS = [20, 60, 150]

let atomicWriteSequence = 0

/** Outcome returned by `readJsonFileSafely` distinguishing missing, corrupt, and I/O failures. */
export type SafeJsonReadResult<T> =
  | { status: 'ok'; data: T }
  | { status: 'missing' }
  | { status: 'corrupt'; error: unknown; backupPath?: string }
  | { status: 'error'; error: unknown }

async function writeAndSyncFile(filePath: string, content: string | Uint8Array): Promise<void> {
  const handle = await open(filePath, 'w')
  try {
    if (typeof content === 'string') {
      await handle.writeFile(content, 'utf8')
    } else {
      await handle.writeFile(content)
    }
    await handle.sync()
  } finally {
    await handle.close()
  }
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise<void>((resolve) => setTimeout(resolve, ms))
}

/**
 * Reads and parses a persisted JSON file while distinguishing missing files (`ENOENT`)
 * from corrupted JSON (preserving a `.corrupt-<ts>.bak` backup) and transient I/O errors.
 */
export async function readJsonFileSafely<T>(
  filePath: string,
  loggerLabel: string,
): Promise<SafeJsonReadResult<T>> {
  let rawText: string
  try {
    rawText = await readFile(filePath, 'utf8')
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
      return { status: 'missing' }
    }
    console.error(`[LuckySealDice/${loggerLabel}] Failed reading ${filePath}:`, error)
    return { status: 'error', error }
  }

  try {
    return { status: 'ok', data: JSON.parse(rawText) as T }
  } catch (error) {
    const backupPath = `${filePath}.corrupt-${Date.now()}.bak`
    await copyFile(filePath, backupPath).catch(() => {})
    console.error(
      `[LuckySealDice/${loggerLabel}] Corrupted JSON at ${filePath}; preserved backup at ${backupPath}:`,
      error,
    )
    return { status: 'corrupt', error, backupPath }
  }
}

/**
 * Atomically writes UTF-8 text or binary bytes using a synced temp file + rename,
 * retrying transient Windows file locks and cleaning up temporary files on all exit paths.
 */
export async function atomicWriteFile(filePath: string, content: string | Uint8Array): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true })
  const tempFilePath = `${filePath}.${process.pid}.${Date.now()}.${++atomicWriteSequence}.tmp`

  try {
    await writeAndSyncFile(tempFilePath, content)
  } catch (error) {
    await rm(tempFilePath, { force: true }).catch(() => {})
    throw error
  }

  let lastError: unknown
  for (let attempt = 0; attempt <= RENAME_RETRY_DELAYS_MS.length; attempt++) {
    try {
      await rename(tempFilePath, filePath)
      return
    } catch (error) {
      lastError = error
      const code = (error as NodeJS.ErrnoException)?.code
      if (!code || !WINDOWS_RENAME_FALLBACK_CODES.has(code)) {
        await rm(tempFilePath, { force: true }).catch(() => {})
        throw error
      }
      if (attempt < RENAME_RETRY_DELAYS_MS.length) {
        await sleepMs(RENAME_RETRY_DELAYS_MS[attempt])
      }
    }
  }

  const backupFilePath = `${filePath}.bak`
  await copyFile(filePath, backupFilePath).catch(() => {})
  try {
    await writeAndSyncFile(filePath, content)
    await rm(backupFilePath, { force: true }).catch(() => {})
  } catch {
    await rm(tempFilePath, { force: true }).catch(() => {})
    throw lastError
  }
  await rm(tempFilePath, { force: true }).catch(() => {})
}

/**
 * Deterministically loads and parses all `.json` files in `dir` in sorted filename order.
 * Missing directories return an empty array; malformed JSON files are skipped individually.
 */
export async function loadJsonFilesFromDir<T>(
  dir: string,
  parse: (parsedJson: unknown, fallbackId: string, filePath: string) => T | undefined,
): Promise<T[]> {
  let entries: string[]
  try {
    entries = await readdir(dir)
  } catch {
    return []
  }

  const results: T[] = []
  for (const file of entries.sort()) {
    if (path.extname(file).toLowerCase() !== '.json') continue
    const filePath = path.join(dir, file)
    try {
      const content = await readFile(filePath, 'utf8')
      const parsed = parse(JSON.parse(content), path.basename(file, path.extname(file)), filePath)
      if (parsed !== undefined) {
        results.push(parsed)
      }
    } catch {
      // Skip malformed preset JSON files without failing the entire directory load.
    }
  }
  return results
}
