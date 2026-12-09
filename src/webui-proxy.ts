import { randomBytes, timingSafeEqual } from 'node:crypto'
import type { Context } from '@luckylillia-dev/plugin-sdk'
import type { SealDiceService } from './service.js'

const API_PREFIX = '/api/lucky-sealdice'
const PUBLIC_UI_PREFIX = '/lucky-sealdice-ui'
const UI_COOKIE_NAME = 'lsd_ui_session'
const SESSION_TTL_MS = 12 * 60 * 60 * 1000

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

function jsonOk(data: unknown, status = 200): Response {
  return Response.json({ success: true, data }, { status })
}

function jsonErr(message: string, status = 400): Response {
  return Response.json({ success: false, message }, { status })
}

function safeEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8')
  const bufB = Buffer.from(b, 'utf8')
  if (bufA.length !== bufB.length) return false
  return timingSafeEqual(bufA, bufB)
}

function extractRelativePath(pathname: string, prefix: string): string {
  const idx = pathname.indexOf(prefix)
  return idx >= 0 ? pathname.slice(idx) : pathname
}

function parseCookie(header: string | null, name: string): string | null {
  if (!header) return null
  for (const part of header.split(';')) {
    const eq = part.indexOf('=')
    if (eq < 0) continue
    const k = part.slice(0, eq).trim()
    if (k === name) return part.slice(eq + 1).trim()
  }
  return null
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
  for (const [k, v] of request.headers.entries()) {
    if (!HOP_BY_HOP_HEADERS.has(k.toLowerCase())) {
      headers.set(k, v)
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
    return jsonErr(
      `Failed to reach SealDice WebUI at ${webuiAddr}: ${err instanceof Error ? err.message : String(err)}`,
      502,
    )
  }

  const respHeaders = new Headers()
  for (const [k, v] of upstream.headers.entries()) {
    const lower = k.toLowerCase()
    if (
      HOP_BY_HOP_HEADERS.has(lower) ||
      lower === 'content-security-policy' ||
      lower === 'x-frame-options' ||
      lower === 'content-encoding' ||
      lower === 'content-length'
    ) {
      continue
    }
    if (lower === 'location' && v.startsWith('/')) {
      // Convert absolute upstream redirects (e.g. /old-ui/) into relative paths so the
      // browser preserves LLBot's `/i/<instance>/lucky-sealdice-ui/` mount prefix.
      const depth = Math.max(0, upstreamPath.replace(/^\/+/, '').split('/').length - 1)
      const back = depth > 0 ? '../'.repeat(depth) : './'
      respHeaders.set('location', `${back}${v.replace(/^\/+/, '')}`)
      continue
    }
    respHeaders.set(k, v)
  }

  return new Response(upstream.body, {
    status: upstream.status,
    statusText: upstream.statusText,
    headers: respHeaders,
  })
}

export function attachWebUIRoutes(ctx: Context, service: SealDiceService): void {
  const cookieSecret = randomBytes(24).toString('hex')
  const bootstrapTokens = new Map<string, number>()

  const pruneTokens = () => {
    const now = Date.now()
    for (const [token, exp] of bootstrapTokens.entries()) {
      if (now > exp) bootstrapTokens.delete(token)
    }
  }

  // 1. Authenticated plugin control & status API under `/api/lucky-sealdice`
  ctx.webuiServer.route(API_PREFIX, {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url)
      const relativePath = extractRelativePath(url.pathname, API_PREFIX)

      if (relativePath === `${API_PREFIX}/status` && request.method === 'GET') {
        const runtime = service.getRuntimeSnapshot()
        let core = null
        if (service.isReady) {
          try {
            core = await service.getCoreStatus()
          } catch {
            core = null
          }
        }
        return jsonOk({
          runtime,
          core,
          proxyEnabled: service.config.enableWebUIProxy,
        })
      }

      if (relativePath === `${API_PREFIX}/logs` && request.method === 'GET') {
        return jsonOk({ lines: service.getRecentLogs() })
      }

      if (relativePath === `${API_PREFIX}/ui-session` && request.method === 'POST') {
        if (!service.config.enableWebUIProxy) {
          return jsonErr('SealDice WebUI proxy is disabled in plugin configuration', 403)
        }
        if (!service.processManager.currentWebuiAddr) {
          return jsonErr('SealDice core is not running yet', 503)
        }
        pruneTokens()
        const token = randomBytes(24).toString('hex')
        bootstrapTokens.set(token, Date.now() + 5 * 60 * 1000)
        return jsonOk({
          authPath: `${PUBLIC_UI_PREFIX}/_auth?s=${token}`,
        })
      }

      if (relativePath === `${API_PREFIX}/control/start` && request.method === 'POST') {
        try {
          await service.start()
          return jsonOk({ runtime: service.getRuntimeSnapshot() })
        } catch (err) {
          return jsonErr(err instanceof Error ? err.message : String(err), 500)
        }
      }

      if (relativePath === `${API_PREFIX}/control/stop` && request.method === 'POST') {
        await service.stop('webui-stop')
        return jsonOk({ runtime: service.getRuntimeSnapshot() })
      }

      if (relativePath === `${API_PREFIX}/control/restart` && request.method === 'POST') {
        try {
          await service.restart()
          return jsonOk({ runtime: service.getRuntimeSnapshot() })
        } catch (err) {
          return jsonErr(err instanceof Error ? err.message : String(err), 500)
        }
      }

      if (relativePath === `${API_PREFIX}/roll` && request.method === 'POST') {
        try {
          const body = (await request.json()) as { expr?: string }
          const expr = String(body?.expr ?? '').trim()
          if (!expr) return jsonErr('Missing dice expression "expr"', 400)
          const result = await service.roll(expr)
          return jsonOk(result)
        } catch (err) {
          return jsonErr(err instanceof Error ? err.message : String(err), 500)
        }
      }

      return jsonErr(`Not found: ${relativePath}`, 404)
    },
  })

  // 2. Cookie-authenticated reverse proxy for SealDice native WebUI under `/lucky-sealdice-ui`
  ctx.webuiServer.route(
    PUBLIC_UI_PREFIX,
    {
      async fetch(request: Request): Promise<Response> {
        if (!service.config.enableWebUIProxy) {
          return jsonErr('SealDice WebUI proxy is disabled in plugin configuration', 403)
        }
        const webuiAddr = service.processManager.currentWebuiAddr
        if (!webuiAddr) {
          return jsonErr('SealDice core is not running yet', 503)
        }

        const url = new URL(request.url)
        const relativePath = extractRelativePath(url.pathname, PUBLIC_UI_PREFIX)
        const subPath = relativePath.slice(PUBLIC_UI_PREFIX.length) || '/'

        // Exchange short-lived bootstrap token (minted by authenticated /api/lucky-sealdice/ui-session)
        // for an HttpOnly session cookie, then redirect relatively into ./old-ui/.
        if (subPath === '/_auth' && request.method === 'GET') {
          pruneTokens()
          const token = url.searchParams.get('s') ?? ''
          const exp = bootstrapTokens.get(token)
          if (!exp || Date.now() > exp) {
            return jsonErr('Invalid or expired UI session token', 403)
          }
          bootstrapTokens.delete(token)
          const headers = new Headers({
            Location: './old-ui/',
            'Cache-Control': 'no-store',
            'Set-Cookie': `${UI_COOKIE_NAME}=${cookieSecret}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
          })
          return new Response(null, { status: 302, headers })
        }

        const cookieVal = parseCookie(request.headers.get('cookie'), UI_COOKIE_NAME)
        if (!cookieVal || !safeEqual(cookieVal, cookieSecret)) {
          return jsonErr('Unauthorized SealDice WebUI session', 403)
        }

        if (subPath === '/' || subPath === '') {
          return new Response(null, { status: 302, headers: { Location: './old-ui/' } })
        }

        return proxyToSealDiceWebUI(request, webuiAddr, subPath)
      },
    },
    { public: true },
  )
}
