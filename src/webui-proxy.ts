import { randomBytes } from 'node:crypto'
import type { Context } from '@luckylillia-dev/plugin-sdk'
import type { SealDiceService } from './service.js'
import { MS_PER_SECOND } from './utils/constants.js'
import { formatErrorMessage } from './utils/error.js'
import { BoundedTtlMap } from './utils/ttl-map.js'

const API_PREFIX = '/api/lucky-sealdice'
const PUBLIC_UI_PREFIX = '/lucky-sealdice-ui'
const UI_AUTH_SUBPATH = '/_auth'
const UI_AUTH_TOKEN_PARAM = 's'
const NATIVE_UI_REDIRECT_PATH = './old-ui/'
const UI_COOKIE_NAME = 'lsd_ui_session'
const SESSION_TTL_MS = 12 * 60 * 60 * 1000
const BOOTSTRAP_TOKEN_TTL_MS = 5 * 60 * 1000
const MAX_UI_TOKENS = 256
const SECRET_RANDOM_BYTES = 24
const MAX_JSON_BODY_BYTES = 256 * 1024
const PROXY_FETCH_TIMEOUT_MS = 15_000

const HTTP_STATUS = {
  OK: 200,
  FOUND: 302,
  BAD_REQUEST: 400,
  FORBIDDEN: 403,
  NOT_FOUND: 404,
  PAYLOAD_TOO_LARGE: 413,
  INTERNAL_ERROR: 500,
  BAD_GATEWAY: 502,
  SERVICE_UNAVAILABLE: 503,
} as const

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
  'set-cookie',
])

function createJsonSuccessResponse(data: unknown, status: number = HTTP_STATUS.OK): Response {
  return Response.json({ success: true, data }, { status })
}

function createJsonErrorResponse(
  message: string,
  status: number = HTTP_STATUS.BAD_REQUEST,
): Response {
  return Response.json({ success: false, message }, { status })
}

async function readJsonBody<T extends Record<string, unknown>>(
  request: Request,
): Promise<{ isOk: true; value: T } | { isOk: false; response: Response }> {
  const contentLength = Number(request.headers.get('content-length'))
  if (Number.isFinite(contentLength) && contentLength > MAX_JSON_BODY_BYTES) {
    return {
      isOk: false,
      response: createJsonErrorResponse('Request body exceeds maximum allowed size', HTTP_STATUS.PAYLOAD_TOO_LARGE),
    }
  }

  let rawText: string
  try {
    rawText = await request.text()
  } catch {
    return {
      isOk: false,
      response: createJsonErrorResponse('Failed to read request body', HTTP_STATUS.BAD_REQUEST),
    }
  }

  if (Buffer.byteLength(rawText, 'utf8') > MAX_JSON_BODY_BYTES) {
    return {
      isOk: false,
      response: createJsonErrorResponse('Request body exceeds maximum allowed size', HTTP_STATUS.PAYLOAD_TOO_LARGE),
    }
  }

  try {
    const parsed: unknown = JSON.parse(rawText)
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        isOk: false,
        response: createJsonErrorResponse('JSON request body must be an object', HTTP_STATUS.BAD_REQUEST),
      }
    }
    return { isOk: true, value: parsed as T }
  } catch {
    return {
      isOk: false,
      response: createJsonErrorResponse('Invalid JSON request body', HTTP_STATUS.BAD_REQUEST),
    }
  }
}

function extractRelativePath(pathname: string, prefix: string): string {
  const prefixIndex = pathname.indexOf(prefix)
  return prefixIndex >= 0 ? pathname.slice(prefixIndex) : pathname
}

function parseCookie(header: string | null, cookieName: string): string | null {
  if (!header) return null
  for (const part of header.split(';')) {
    const equalsIndex = part.indexOf('=')
    if (equalsIndex < 0) continue
    if (part.slice(0, equalsIndex).trim() === cookieName) {
      return part.slice(equalsIndex + 1).trim()
    }
  }
  return null
}

function requireActiveWebuiProxy(
  service: SealDiceService,
): { isOk: true; webuiAddr: string } | { isOk: false; response: Response } {
  if (!service.config.enableWebUIProxy) {
    return {
      isOk: false,
      response: createJsonErrorResponse(
        'SealDice WebUI proxy is disabled in plugin configuration',
        HTTP_STATUS.FORBIDDEN,
      ),
    }
  }
  const webuiAddr = service.processManager.currentWebuiAddr
  if (!webuiAddr) {
    return {
      isOk: false,
      response: createJsonErrorResponse(
        'SealDice core is not running yet',
        HTTP_STATUS.SERVICE_UNAVAILABLE,
      ),
    }
  }
  return { isOk: true, webuiAddr }
}

class UiSessionManager {
  private readonly bootstrapTokens = new BoundedTtlMap<string, true>(
    BOOTSTRAP_TOKEN_TTL_MS,
    MAX_UI_TOKENS,
  )
  private readonly sessionTokens = new BoundedTtlMap<string, true>(SESSION_TTL_MS, MAX_UI_TOKENS)

  mintBootstrapToken(): string {
    const token = randomBytes(SECRET_RANDOM_BYTES).toString('hex')
    this.bootstrapTokens.set(token, true)
    return token
  }

  consumeBootstrapToken(token: string): boolean {
    if (!token) return false
    return this.bootstrapTokens.consume(token) === true
  }

  issueSessionCookieHeader(): string {
    const sessionToken = randomBytes(SECRET_RANDOM_BYTES).toString('hex')
    this.sessionTokens.set(sessionToken, true)
    const maxAgeSec = Math.floor(SESSION_TTL_MS / MS_PER_SECOND)
    return `${UI_COOKIE_NAME}=${sessionToken}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAgeSec}`
  }

  hasValidSessionCookie(request: Request): boolean {
    const cookieValue = parseCookie(request.headers.get('cookie'), UI_COOKIE_NAME)
    return Boolean(cookieValue && this.sessionTokens.get(cookieValue) === true)
  }
}

function rewriteUpstreamHeaders(upstreamHeaders: Headers, upstreamPath: string): Headers {
  const responseHeaders = new Headers()
  for (const [headerName, headerValue] of upstreamHeaders.entries()) {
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

  const setCookies =
    typeof upstreamHeaders.getSetCookie === 'function' ? upstreamHeaders.getSetCookie() : []
  for (const cookie of setCookies) {
    responseHeaders.append('set-cookie', cookie)
  }
  return responseHeaders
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
    signal: AbortSignal.timeout(PROXY_FETCH_TIMEOUT_MS),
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
      HTTP_STATUS.BAD_GATEWAY,
    )
  }

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: rewriteUpstreamHeaders(upstream.headers, upstreamPath),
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
    return createJsonErrorResponse(formatErrorMessage(err), HTTP_STATUS.INTERNAL_ERROR)
  }
}

async function handleRollRoute(service: SealDiceService, request: Request): Promise<Response> {
  const parsedBody = await readJsonBody<{ expr?: unknown }>(request)
  if (!parsedBody.isOk) return parsedBody.response

  const expr = String(parsedBody.value.expr ?? '').trim()
  if (!expr) {
    return createJsonErrorResponse('Missing dice expression "expr"', HTTP_STATUS.BAD_REQUEST)
  }

  try {
    return createJsonSuccessResponse(await service.roll(expr))
  } catch (err) {
    return createJsonErrorResponse(formatErrorMessage(err), HTTP_STATUS.INTERNAL_ERROR)
  }
}

async function handleAiPreviewRoute(service: SealDiceService, request: Request): Promise<Response> {
  const parsedBody = await readJsonBody<{
    triggerCommand?: unknown
    originalText?: unknown
    playerName?: unknown
    groupName?: unknown
    mode?: unknown
    stylePrompt?: unknown
  }>(request)
  if (!parsedBody.isOk) return parsedBody.response

  const body = parsedBody.value
  const originalText = String(body.originalText ?? '').trim()
  if (!originalText) {
    return createJsonErrorResponse(
      'Missing "originalText" for AI narration preview',
      HTTP_STATUS.BAD_REQUEST,
    )
  }

  const mode = body.mode === 'append' || body.mode === 'rewrite' ? body.mode : undefined
  const result = await service.previewRollNarration({
    originalText,
    ...(body.triggerCommand ? { triggerCommand: String(body.triggerCommand) } : {}),
    ...(body.playerName ? { playerName: String(body.playerName) } : {}),
    ...(body.groupName ? { groupName: String(body.groupName) } : {}),
    ...(mode ? { mode } : {}),
    ...(body.stylePrompt ? { stylePrompt: String(body.stylePrompt) } : {}),
  })
  return createJsonSuccessResponse(result)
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
    const proxyGuard = requireActiveWebuiProxy(service)
    if (!proxyGuard.isOk) return proxyGuard.response
    const token = sessions.mintBootstrapToken()
    return createJsonSuccessResponse({
      authPath: `${PUBLIC_UI_PREFIX}${UI_AUTH_SUBPATH}?${UI_AUTH_TOKEN_PARAM}=${token}`,
    })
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

  return createJsonErrorResponse(`Not found: ${relativePath}`, HTTP_STATUS.NOT_FOUND)
}

async function handlePublicUiRequest(
  request: Request,
  service: SealDiceService,
  sessions: UiSessionManager,
): Promise<Response> {
  const proxyGuard = requireActiveWebuiProxy(service)
  if (!proxyGuard.isOk) return proxyGuard.response

  const url = new URL(request.url)
  const relativePath = extractRelativePath(url.pathname, PUBLIC_UI_PREFIX)
  const subPath = relativePath.slice(PUBLIC_UI_PREFIX.length) || '/'

  // Exchange short-lived bootstrap token for an HttpOnly session cookie, then redirect into ./old-ui/.
  if (subPath === UI_AUTH_SUBPATH && request.method === 'GET') {
    const token = url.searchParams.get(UI_AUTH_TOKEN_PARAM) ?? ''
    if (!sessions.consumeBootstrapToken(token)) {
      return createJsonErrorResponse('Invalid or expired UI session token', HTTP_STATUS.FORBIDDEN)
    }
    const headers = new Headers({
      Location: NATIVE_UI_REDIRECT_PATH,
      'Cache-Control': 'no-store',
      'Set-Cookie': sessions.issueSessionCookieHeader(),
    })
    return new Response(null, { status: HTTP_STATUS.FOUND, headers })
  }

  if (!sessions.hasValidSessionCookie(request)) {
    return createJsonErrorResponse('Unauthorized SealDice WebUI session', HTTP_STATUS.FORBIDDEN)
  }

  if (subPath === '/') {
    return new Response(null, {
      status: HTTP_STATUS.FOUND,
      headers: { Location: NATIVE_UI_REDIRECT_PATH },
    })
  }

  return proxyToSealDiceWebUI(request, proxyGuard.webuiAddr, subPath)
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
