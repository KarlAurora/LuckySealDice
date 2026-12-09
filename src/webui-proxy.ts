import type { Context } from '@luckylillia-dev/plugin-sdk'
import type { SealDiceService } from './service.js'

const ROUTE_PREFIX = '/api/lucky-sealdice'
const UI_PREFIX = `${ROUTE_PREFIX}/ui`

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
])

function jsonOk(data: unknown, status = 200): Response {
  return Response.json({ success: true, data }, { status })
}

function jsonErr(message: string, status = 400): Response {
  return Response.json({ success: false, message }, { status })
}

function stripInstancePrefix(pathname: string): { instancePrefix: string; relativePath: string } {
  const idx = pathname.indexOf(ROUTE_PREFIX)
  if (idx < 0) {
    return { instancePrefix: '', relativePath: pathname }
  }
  return {
    instancePrefix: pathname.slice(0, idx),
    relativePath: pathname.slice(idx),
  }
}

async function proxyToSealDiceWebUI(
  request: Request,
  webuiAddr: string,
  instancePrefix: string,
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
  headers.set('x-forwarded-prefix', `${instancePrefix}${UI_PREFIX}`)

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
    if (HOP_BY_HOP_HEADERS.has(lower) || lower === 'content-security-policy' || lower === 'x-frame-options') {
      continue
    }
    if (lower === 'location' && v.startsWith('/')) {
      const mountBase = `${instancePrefix}${UI_PREFIX}`
      const rewritten = v.startsWith(mountBase) ? v : `${mountBase}${v}`
      respHeaders.set('location', rewritten)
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
  ctx.webuiServer.route(ROUTE_PREFIX, {
    async fetch(request: Request): Promise<Response> {
      const url = new URL(request.url)
      const { instancePrefix, relativePath } = stripInstancePrefix(url.pathname)

      if (relativePath === `${ROUTE_PREFIX}/status` && request.method === 'GET') {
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

      if (relativePath === `${ROUTE_PREFIX}/logs` && request.method === 'GET') {
        return jsonOk({ lines: service.getRecentLogs() })
      }

      if (relativePath === `${ROUTE_PREFIX}/control/start` && request.method === 'POST') {
        try {
          await service.start()
          return jsonOk({ runtime: service.getRuntimeSnapshot() })
        } catch (err) {
          return jsonErr(err instanceof Error ? err.message : String(err), 500)
        }
      }

      if (relativePath === `${ROUTE_PREFIX}/control/stop` && request.method === 'POST') {
        await service.stop('webui-stop')
        return jsonOk({ runtime: service.getRuntimeSnapshot() })
      }

      if (relativePath === `${ROUTE_PREFIX}/control/restart` && request.method === 'POST') {
        try {
          await service.restart()
          return jsonOk({ runtime: service.getRuntimeSnapshot() })
        } catch (err) {
          return jsonErr(err instanceof Error ? err.message : String(err), 500)
        }
      }

      if (relativePath === `${ROUTE_PREFIX}/roll` && request.method === 'POST') {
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

      if (relativePath === UI_PREFIX || relativePath.startsWith(`${UI_PREFIX}/`)) {
        if (!service.config.enableWebUIProxy) {
          return jsonErr('SealDice WebUI proxy is disabled in plugin configuration', 403)
        }
        const webuiAddr = service.processManager.currentWebuiAddr
        if (!webuiAddr) {
          return jsonErr('SealDice core is not running yet', 503)
        }
        const subPath = relativePath.slice(UI_PREFIX.length) || '/'
        return proxyToSealDiceWebUI(request, webuiAddr, instancePrefix, subPath)
      }

      return jsonErr(`Not found: ${relativePath}`, 404)
    },
  })
}
