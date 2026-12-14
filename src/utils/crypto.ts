import { timingSafeEqual } from 'node:crypto'

/**
 * Constant-time UTF-8 string comparison for secrets such as IPC bearer tokens
 * and WebUI session cookies.
 */
export function isTimingSafeEqual(left: string, right: string): boolean {
  const leftBuf = Buffer.from(left, 'utf8')
  const rightBuf = Buffer.from(right, 'utf8')
  if (leftBuf.length !== rightBuf.length) return false
  return timingSafeEqual(leftBuf, rightBuf)
}
