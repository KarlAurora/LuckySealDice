import { randomBytes } from 'node:crypto'
import type { Context } from '@luckylillia-dev/plugin-sdk'
import type { SealDiceService } from './service.js'
import { isTimingSafeEqual } from './utils/crypto.js'
import { formatErrorMessage } from './utils/error.js'

const API_PREFIX = '/api/lucky-sealdice'
const PUBLIC_UI_PREFIX = '/lucky-sealdice-ui'
const NATIVE_UI_REDIRECT_PATH = './old-ui/'
const UI_COOKIE_NAME = 'lsd_ui_session'
const SESSION_TTL_MS = 12 * 60 * 60 * 1000
const BOOTSTRAP_TOKEN_TTL_MS = 5 * 60 * 1000
const SECRET_RANDOM_BYTES = 24
const MS_PER_SECOND = 1_000

const HOP_BY_HOP_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'host',
  'cookie',
])

const STRIPPED_UPSTREAM_HEADERS = new Set([
  ...HOP_BY_HOP_HEADERS,
  'content-security-policy',
  'x-frame-options',
  'content-encoding',
  'content-length',
])

function createJsonSuccessResponse(data: unknown, status = 200): Response {
  return Response.json({ success: true, data }, { status })
}

function createJsonErrorResponse(message: string, status = 400): Response {
  return Response.json({ success: false, message }, { status })
}

async function readJsonBody<T>(
  request: Request,
): Promise<{ isOk: true; value: T } | { isOk: false; response: Response }> {
  try {
    return { isOk: true, value: (await request.json()) as T }
  } catch {
    return { isOk: false, response: createJsonErrorResponse('Invalid JSON request body', 400) }
  }
}

function extractRelativePath(pathname: string, prefix: string): string {
  const prefixIdx = pathname.indexOf(prefix)
  return prefixIdx >= 0 ? pathname.slice(prefixIdx) : pathname
}

function parseCookie(header: string | null, cookieName: string): string | null {
  if (!header) return null
  for (const part of header.split(';')) {
    const eqIdx = part.indexOf('=')
    if (eqIdx < 0) continue
    if (part.slice(0, eqIdx).trim() === cookieName) {
      return part.slice(eqIdx + 1).trim()
    }
  }
  return null
}

class UiSessionManager {
  private readonly cookieSecret = randomBytes(SECRET_RANDOM_BYTES).toString('hex')
  private readonly bootstrapTokens = new Map<string, number>()

  mintBootstrapToken(): string {
    this.pruneExpiredTokens()
    const token = randomBytes(SECRET_RANDOM_BYTES).toString('hex')
    this.bootstrapTokens.set(token, Date.now() + BOOTSTRAP_TOKEN_TTL_MS)
    return token
  }

  consumeBootstrapToken(token: string): boolean {
    this.pruneExpiredTokens()
    const expiresAt = this.bootstrapTokens.get(token)
    if (!expiresAt || Date.now() > expiresAt) return false
    this.bootstrapTokens.delete(token)
    return true
  }

  createSessionCookieHeader(): string {
    const maxAgeSec = Math.floor(SESSION_TTL_MS / MS_PER_SECOND)
    return `${UI_COOKIE_NAME}=${this.cookieSecret}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}`
  }

  hasValidSessionCookie(request: Request): boolean {
    const cookieValue = parseCookie(request.headers.get('cookie'), UI_COOKIE_NAME)
    return Boolean(cookieValue && isTimingSafeEqual(cookieValue, this.cookieSecret))
  }

  private pruneExpiredTokens(): void {
    const nowMs = Date.now()
    for (const [token, expiresAt] of this.bootstrapTokens.entries()) {
      if (nowMs > expiresAt) this.bootstrapTokens.delete(token)
    }
  }
}

async function proxyToSealDiceWebUI(
  request: Request,
  webuiAddr: string,
  subPath: string,
): Promise<Response> {
  const incomingUrl = new URL(request.url)
  const upstreamPath = subPath.startsWith('/') ? subPath : `/${subPath}`
  const targetUrl = `http://${webuiAddr}${upstreamPath}${incomingUrl.search}`

  const headers = new Headers()
  for (const [headerName, headerValue] of request.headers.entries()) {
    if (!HOP_BY_HOP_HEADERS.has(headerName.toLowerCase())) {
      headers.set(headerName, headerValue)
    }
  }

  const init: RequestInit = {
    method: request.method,
    headers,
    redirect: 'manual',
  }
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    init.body = await request.arrayBuffer()
  }

  let upstream: Response
  try {
    upstream = await fetch(targetUrl, init)
  } catch (err) {
    return createJsonErrorResponse(
      `Failed to reach SealDice WebUI at ${webuiAddr}: ${formatErrorMessage(err)}`,
      502,
    )
  }

  const responseHeaders = new Headers()
  for (const [headerName, headerValue] of upstream.headers.entries()) {
    const lowerName = headerName.toLowerCase()
    if (STRIPPED_UPSTREAM_HEADERS.has(lowerName)) continue

    if (lowerName === 'location' && headerValue.startsWith('/')) {
      // Convert absolute upstream redirects (e.g. /old-ui/) into relative paths so the
      // browser preserves LLBot's `/i/<instance>/lucky-sealdice-ui/` mount prefix.
      const depth = Math.max(0, upstreamPath.replace(/^\/+/, '').split('/').length - 1)
      const relativePrefix = depth > 0 ? '../'.repeat(depth) : './'
      responseHeaders.set('location', `${relativePrefix}${headerValue.replace(/^\/+/, '')}`)
      continue
    }
    responseHeaders.set(headerName, headerValue)
  }

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: responseHeaders,
  })
}

async function handleStatusRoute(service: SealDiceService): Promise<Response> {
  const runtime = service.getRuntimeSnapshot()
  let core = null
  if (service.isReady) {
    try {
      core = await service.getCoreStatus()
    } catch {
      core = null
    }
  }
  const aiNarration = await service.getAiNarrationStatusAsync()
  return createJsonSuccessResponse({
    runtime,
    core,
    isProxyEnabled: service.config.enableWebUIProxy,
    aiNarration,
  })
}

async function handleControlRoute(
  service: SealDiceService,
  action: 'start' | 'stop' | 'restart',
): Promise<Response> {
  try {
    if (action === 'start') await service.start()
    else if (action === 'stop') await service.stop('webui-stop')
    else await service.restart()
    return createJsonSuccessResponse({ runtime: service.getRuntimeSnapshot() })
  } catch (err) {
    return createJsonErrorResponse(formatErrorMessage(err), 500)
  }
}

async function handleRollRoute(service: SealDiceService, request: Request): Promise<Response> {
  const parsedBody = await readJsonBody<{ expr?: string }>(request)
  if (!parsedBody.isOk) return parsedBody.response

  const expr = String(parsedBody.value?.expr ?? '').trim()
  if (!expr) return createJsonErrorResponse('Missing dice expression "expr"', 400)

  try {
    return createJsonSuccessResponse(await service.roll(expr))
  } catch (err) {
    return createJsonErrorResponse(formatErrorMessage(err), 500)
  }
}

async function handleAiPreviewRoute(service: SealDiceService, request: Request): Promise<Response> {
  const parsedBody = await readJsonBody<{
    triggerCommand?: string
    originalText?: string
    playerName?: string
    groupName?: string
    mode?: 'append' | 'rewrite'
    stylePrompt?: string
  }>(request)
  if (!parsedBody.isOk) return parsedBody.response

  const body = parsedBody.value
  const originalText = String(body?.originalText ?? '').trim()
  if (!originalText) {
    return createJsonErrorResponse('Missing "originalText" for AI narration preview', 400)
  }

  const mode = body?.mode === 'append' || body?.mode === 'rewrite' ? body.mode : undefined
  try {
    const result = await service.previewRollNarration({
      originalText,
      ...(body?.triggerCommand ? { triggerCommand: String(body.triggerCommand) } : {}),
      ...(body?.playerName ? { playerName: String(body.playerName) } : {}),
      ...(body?.groupName ? { groupName: String(body.groupName) } : {}),
      ...(mode ? { mode } : {}),
      ...(body?.stylePrompt ? { stylePrompt: String(body.stylePrompt) } : {}),
    })
    return createJsonSuccessResponse(result)
  } catch (err) {
    return createJsonErrorResponse(formatErrorMessage(err), 500)
  }
}

async function handleApiRequest(
  request: Request,
  service: SealDiceService,
  sessions: UiSessionManager,
): Promise<Response> {
  const url = new URL(request.url)
  const relativePath = extractRelativePath(url.pathname, API_PREFIX)

  if (relativePath === `${API_PREFIX}/status` && request.method === 'GET') {
    return handleStatusRoute(service)
  }
  if (relativePath === `${API_PREFIX}/logs` && request.method === 'GET') {
    return createJsonSuccessResponse({ lines: service.getRecentLogs() })
  }
  if (relativePath === `${API_PREFIX}/ui-session` && request.method === 'POST') {
    if (!service.config.enableWebUIProxy) {
      return createJsonErrorResponse('SealDice WebUI proxy is disabled in plugin configuration', 403)
    }
    if (!service.processManager.currentWebuiAddr) {
      return createJsonErrorResponse('SealDice core is not running yet', 503)
    }
    const token = sessions.mintBootstrapToken()
    return createJsonSuccessResponse({ authPath: `${PUBLIC_UI_PREFIX}/_auth?s=${token}` })
  }
  if (relativePath === `${API_PREFIX}/control/start` && request.method === 'POST') {
    return handleControlRoute(service, 'start')
  }
  if (relativePath === `${API_PREFIX}/control/stop` && request.method === 'POST') {
    return handleControlRoute(service, 'stop')
  }
  if (relativePath === `${API_PREFIX}/control/restart` && request.method === 'POST') {
    return handleControlRoute(service, 'restart')
  }
  if (relativePath === `${API_PREFIX}/roll` && request.method === 'POST') {
    return handleRollRoute(service, request)
  }
  if (relativePath === `${API_PREFIX}/ai-preview` && request.method === 'POST') {
    return handleAiPreviewRoute(service, request)
  }

  return createJsonErrorResponse(`Not found: ${relativePath}`, 404)
}

async function handlePublicUiRequest(
  request: Request,
  service: SealDiceService,
  sessions: UiSessionManager,
): Promise<Response> {
  if (!service.config.enableWebUIProxy) {
    return createJsonErrorResponse('SealDice WebUI proxy is disabled in plugin configuration', 403)
  }
  const webuiAddr = service.processManager.currentWebuiAddr
  if (!webuiAddr) {
    return createJsonErrorResponse('SealDice core is not running yet', 503)
  }

  const url = new URL(request.url)
  const relativePath = extractRelativePath(url.pathname, PUBLIC_UI_PREFIX)
  const subPath = relativePath.slice(PUBLIC_UI_PREFIX.length) || '/'

  // Exchange short-lived bootstrap token for an HttpOnly session cookie, then redirect into ./old-ui/.
  if (subPath === '/_auth' && request.method === 'GET') {
    const token = url.searchParams.get('s') ?? ''
    if (!sessions.consumeBootstrapToken(token)) {
      return createJsonErrorResponse('Invalid or expired UI session token', 403)
    }
    const headers = new Headers({
      Location: NATIVE_UI_REDIRECT_PATH,
      'Cache-Control': 'no-store',
      'Set-Cookie': sessions.createSessionCookieHeader(),
    })
    return new Response(null, { status: 302, headers })
  }

  if (!sessions.hasValidSessionCookie(request)) {
    return createJsonErrorResponse('Unauthorized SealDice WebUI session', 403)
  }

  if (subPath === '/') {
    return new Response(null, { status: 302, headers: { Location: NATIVE_UI_REDIRECT_PATH } })
  }

  return proxyToSealDiceWebUI(request, webuiAddr, subPath)
}

/**
 * Mount LuckySealDice's authenticated WebUI API routes and cookie-protected reverse proxy
 * for the embedded SealDice native console.
 */
export function attachWebUIRoutes(ctx: Context, service: SealDiceService): void {
  const sessions = new UiSessionManager()

  ctx.webuiServer.route(API_PREFIX, {
    fetch: (request: Request) => handleApiRequest(request, service, sessions),
  })

  ctx.webuiServer.route(
    PUBLIC_UI_PREFIX,
    {
      fetch: (request: Request) => handlePublicUiRequest(request, service, sessions),
    },
    { public: true },
  )
}
