import { pathToFileURL } from 'node:url'
import { h } from '@luckylillia-dev/plugin-sdk'
import type { WireElement } from '../types.js'

const CQ_REGEX = /\[CQ:([a-zA-Z0-9_-]+)((?:,[^,\]]+=[^\]]*)*)\]/g

function unescapeCQ(value: string): string {
  return value
    .replaceAll('&#44;', ',')
    .replaceAll('&#93;', ']')
    .replaceAll('&#91;', '[')
    .replaceAll('&amp;', '&')
}

function escapeCQ(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('[', '&#91;')
    .replaceAll(']', '&#93;')
    .replaceAll(',', '&#44;')
}

/**
 * Convert LuckyLilliaBot Satori elements into neutral WireElements for SealDice IPC.
 */
export function satoriToWireElements(elements: h[] | undefined): WireElement[] {
  if (!elements || elements.length === 0) return []
  const result: WireElement[] = []

  const visit = (nodes: h[]) => {
    for (const node of nodes) {
      const attrs = node.attrs ?? {}
      switch (node.type) {
        case 'text': {
          const text = String(attrs.content ?? '')
          if (text) result.push({ type: 'text', text })
          break
        }
        case 'br': {
          result.push({ type: 'text', text: '\n' })
          break
        }
        case 'p': {
          if (node.children?.length) visit(node.children)
          result.push({ type: 'text', text: '\n' })
          break
        }
        case 'at': {
          const all = attrs.type === 'all' || attrs.id === 'all'
          result.push({
            type: 'at',
            id: all ? 'all' : String(attrs.id ?? ''),
            ...(attrs.name ? { name: String(attrs.name) } : {}),
            ...(all ? { all: true } : {}),
          })
          break
        }
        case 'quote': {
          result.push({
            type: 'quote',
            id: String(attrs.id ?? ''),
            ...(attrs.userId ? { senderId: String(attrs.userId) } : {}),
          })
          break
        }
        case 'img':
        case 'image': {
          const src = String(attrs.src ?? attrs.url ?? '')
          if (src) {
            result.push({ type: 'image', url: src })
          }
          break
        }
        case 'audio':
        case 'record': {
          const src = String(attrs.src ?? attrs.url ?? '')
          if (src) {
            result.push({ type: 'audio', url: src })
          }
          break
        }
        case 'file': {
          const src = String(attrs.src ?? attrs.url ?? '')
          if (src) {
            result.push({
              type: 'file',
              url: src,
              ...(attrs.title ? { filename: String(attrs.title) } : {}),
            })
          }
          break
        }
        case 'face': {
          result.push({
            type: 'face',
            id: String(attrs.id ?? ''),
            ...(attrs.name ? { name: String(attrs.name) } : {}),
          })
          break
        }
        default: {
          if (node.children?.length) {
            visit(node.children)
          }
          break
        }
      }
    }
  }

  visit(elements)
  return result
}

/**
 * Render WireElements to a SealDice-friendly string (preserving CQ tags for @, reply, face, image).
 */
export function wireElementsToSealText(elements: WireElement[]): string {
  const parts: string[] = []
  for (const el of elements) {
    switch (el.type) {
      case 'text':
        parts.push(el.text)
        break
      case 'at':
        parts.push(`[CQ:at,qq=${escapeCQ(el.all ? 'all' : el.id)}]`)
        break
      case 'quote':
        if (el.id) parts.push(`[CQ:reply,id=${escapeCQ(el.id)}]`)
        break
      case 'face':
        if (el.id) parts.push(`[CQ:face,id=${escapeCQ(el.id)}]`)
        break
      case 'image':
        if (el.url) parts.push(`[CQ:image,url=${escapeCQ(el.url)}]`)
        else if (el.file) parts.push(`[CQ:image,file=${escapeCQ(el.file)}]`)
        break
      case 'audio':
        if (el.url || el.file) parts.push(`[CQ:record,file=${escapeCQ(el.url ?? el.file ?? '')}]`)
        break
      case 'poke':
        if (el.target) parts.push(`[CQ:poke,qq=${escapeCQ(el.target)}]`)
        break
      case 'tts':
        if (el.text) parts.push(el.text)
        break
      case 'file':
        if (el.url || el.file) parts.push(`[CQ:file,file=${escapeCQ(el.url ?? el.file ?? '')}]`)
        break
    }
  }
  return parts.join('')
}

/**
 * Parse a SealDice outbound string that may contain inline [CQ:...] codes into WireElements.
 */
export function parseSealTextToWireElements(text: string): WireElement[] {
  if (!text) return []
  const elements: WireElement[] = []
  let lastIndex = 0

  for (const match of text.matchAll(CQ_REGEX)) {
    const idx = match.index ?? 0
    if (idx > lastIndex) {
      elements.push({ type: 'text', text: unescapeCQ(text.slice(lastIndex, idx)) })
    }
    const cqType = match[1]
    const rawParams = match[2] ?? ''
    const params: Record<string, string> = {}
    if (rawParams.startsWith(',')) {
      for (const pair of rawParams.slice(1).split(',')) {
        const eq = pair.indexOf('=')
        if (eq > 0) {
          params[pair.slice(0, eq)] = unescapeCQ(pair.slice(eq + 1))
        }
      }
    }

    switch (cqType) {
      case 'at': {
        const id = params.qq ?? params.id ?? ''
        if (id === 'all') {
          elements.push({ type: 'at', id: 'all', all: true })
        } else if (id) {
          elements.push({ type: 'at', id, ...(params.name ? { name: params.name } : {}) })
        }
        break
      }
      case 'reply': {
        if (params.id) elements.push({ type: 'quote', id: params.id })
        break
      }
      case 'image': {
        const url = params.url
        const file = params.file
        if (url || file) {
          elements.push({ type: 'image', ...(url ? { url } : {}), ...(file ? { file } : {}) })
        }
        break
      }
      case 'record': {
        const url = params.url
        const file = params.file
        if (url || file) {
          elements.push({ type: 'audio', ...(url ? { url } : {}), ...(file ? { file } : {}) })
        }
        break
      }
      case 'face': {
        if (params.id) elements.push({ type: 'face', id: params.id })
        break
      }
      case 'poke': {
        const target = params.qq ?? params.id ?? ''
        if (target) elements.push({ type: 'poke', target })
        break
      }
      case 'tts': {
        if (params.text) elements.push({ type: 'tts', text: params.text })
        break
      }
      default: {
        elements.push({ type: 'text', text: match[0] })
        break
      }
    }

    lastIndex = idx + match[0].length
  }

  if (lastIndex < text.length) {
    elements.push({ type: 'text', text: unescapeCQ(text.slice(lastIndex)) })
  }

  return elements
}

function normalizeMediaSrc(el: { url?: string; file?: string; base64?: string; mime?: string }): string | null {
  if (el.base64) {
    const mime = el.mime || 'application/octet-stream'
    return el.base64.startsWith('data:') ? el.base64 : `data:${mime};base64,${el.base64}`
  }
  if (el.url) return el.url
  if (el.file) {
    if (/^(https?|file|data):\/\//i.test(el.file) || el.file.startsWith('data:')) {
      return el.file
    }
    if (el.file.startsWith('base64://')) {
      const mime = el.mime || 'image/png'
      return `data:${mime};base64,${el.file.slice('base64://'.length)}`
    }
    try {
      return pathToFileURL(el.file).href
    } catch {
      return el.file
    }
  }
  return null
}

/**
 * Convert WireElements (from SealDice) into LuckyLilliaBot Satori elements (`h[]`),
 * also extracting an explicit quoteId if a `quote` element is present.
 */
export function wireElementsToSatori(elements: WireElement[]): {
  nodes: h[]
  quoteId?: string
} {
  const nodes: h[] = []
  let quoteId: string | undefined

  for (const el of elements) {
    switch (el.type) {
      case 'text':
        if (el.text) nodes.push(h.text(el.text))
        break
      case 'at':
        if (el.all || el.id === 'all') {
          nodes.push(h('at', { type: 'all' }))
        } else if (el.id) {
          nodes.push(h('at', { id: el.id, ...(el.name ? { name: el.name } : {}) }))
        }
        break
      case 'quote':
        if (el.id) {
          quoteId ??= el.id
        }
        break
      case 'image': {
        const src = normalizeMediaSrc({ ...el, mime: el.mime ?? 'image/png' })
        if (src) nodes.push(h.image(src))
        break
      }
      case 'audio': {
        const src = normalizeMediaSrc({ ...el, mime: 'audio/mpeg' })
        if (src) nodes.push(h.audio(src))
        break
      }
      case 'file': {
        const src = normalizeMediaSrc(el)
        if (src) {
          nodes.push(h.file(src, el.filename ? { title: el.filename } : undefined))
        }
        break
      }
      case 'face':
        nodes.push(h('face', { id: el.id, ...(el.name ? { name: el.name } : {}) }))
        break
      case 'tts':
        if (el.text) nodes.push(h.text(el.text))
        break
      case 'poke':
        if (el.target) {
          nodes.push(h('at', { id: el.target }), h.text(' 戳了戳你'))
        }
        break
    }
  }

  return { nodes, quoteId }
}
