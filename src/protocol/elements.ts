import { pathToFileURL } from 'node:url'
import { h } from '@luckylillia-dev/plugin-sdk'
import type { WireElement } from '../types.js'

// Match CQ codes linearly without overlapping comma/bracket quantifiers to prevent ReDoS.
const CQ_CODE_REGEX = /\[CQ:([a-zA-Z0-9_-]+)((?:,[^,\]]+=[^,\]]*)*)\]/g
const MEDIA_URI_PROTOCOL_RE = /^(?:https?|file):\/\//i
const DATA_URI_PREFIX = 'data:'
const BASE64_URI_PREFIX = 'base64://'
const AT_ALL_TARGET = 'all'
const POKE_FALLBACK_SUFFIX = ' 戳了戳你'
const DEFAULT_IMAGE_MIME = 'image/png'
const DEFAULT_AUDIO_MIME = 'audio/mpeg'
const DEFAULT_FILE_MIME = 'application/octet-stream'

/**
 * Unescape CQ entities. `&amp;` MUST be decoded last so `&amp;#44;` becomes `&#44;`
 * rather than being double-decoded into `,`.
 */
function unescapeCQ(value: string): string {
  return value
    .replaceAll('&#44;', ',')
    .replaceAll('&#93;', ']')
    .replaceAll('&#91;', '[')
    .replaceAll('&amp;', '&')
}

/**
 * Escape CQ entities. `&` MUST be encoded first so subsequent `&#...;` entities
 * are not re-escaped.
 */
function escapeCQ(value: string): string {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('[', '&#91;')
    .replaceAll(']', '&#93;')
    .replaceAll(',', '&#44;')
}

function extractMediaUrl(attrs: Record<string, unknown>): string {
  return String(attrs.src ?? attrs.url ?? '')
}

function convertChildren(children: h[] | undefined, result: WireElement[]): void {
  if (!children?.length) return
  for (const child of children) {
    convertSatoriNode(child, result)
  }
}

function convertSatoriNode(node: h, result: WireElement[]): void {
  const attrs = node.attrs ?? {}
  switch (node.type) {
    case 'text': {
      const text = String(attrs.content ?? '')
      if (text) result.push({ type: 'text', text })
      return
    }
    case 'br':
      result.push({ type: 'text', text: '\n' })
      return
    case 'p':
      convertChildren(node.children, result)
      result.push({ type: 'text', text: '\n' })
      return
    case 'at': {
      const isAll = attrs.type === AT_ALL_TARGET || attrs.id === AT_ALL_TARGET
      result.push({
        type: 'at',
        id: isAll ? AT_ALL_TARGET : String(attrs.id ?? ''),
        ...(attrs.name ? { name: String(attrs.name) } : {}),
        ...(isAll ? { isAll: true } : {}),
      })
      return
    }
    case 'quote':
      result.push({
        type: 'quote',
        id: String(attrs.id ?? ''),
        ...(attrs.userId ? { senderId: String(attrs.userId) } : {}),
      })
      return
    case 'img':
    case 'image': {
      const url = extractMediaUrl(attrs)
      if (url) result.push({ type: 'image', url })
      return
    }
    case 'audio':
    case 'record': {
      const url = extractMediaUrl(attrs)
      if (url) result.push({ type: 'audio', url })
      return
    }
    case 'file': {
      const url = extractMediaUrl(attrs)
      if (url) {
        result.push({
          type: 'file',
          url,
          ...(attrs.title ? { filename: String(attrs.title) } : {}),
        })
      }
      return
    }
    case 'face':
      result.push({
        type: 'face',
        id: String(attrs.id ?? ''),
        ...(attrs.name ? { name: String(attrs.name) } : {}),
      })
      return
    default:
      convertChildren(node.children, result)
  }
}

/**
 * Convert LuckyLilliaBot Satori elements into neutral WireElements for SealDice IPC.
 */
export function satoriToWireElements(elements: h[] | undefined): WireElement[] {
  if (!elements?.length) return []
  const wireElements: WireElement[] = []
  convertChildren(elements, wireElements)
  return wireElements
}

function stripDataUriPrefix(rawBase64: string): string {
  const commaIndex = rawBase64.indexOf(',')
  return rawBase64.startsWith(DATA_URI_PREFIX) && commaIndex >= 0
    ? rawBase64.slice(commaIndex + 1)
    : rawBase64
}

/**
 * Render WireElements to a SealDice-friendly string (preserving CQ tags for @, reply, face, media).
 */
export function wireElementsToSealText(elements: WireElement[]): string {
  const parts: string[] = []
  for (const element of elements) {
    switch (element.type) {
      case 'text':
        parts.push(element.text)
        break
      case 'at':
        parts.push(`[CQ:at,qq=${escapeCQ(element.isAll ? AT_ALL_TARGET : element.id)}]`)
        break
      case 'quote':
        if (element.id) parts.push(`[CQ:reply,id=${escapeCQ(element.id)}]`)
        break
      case 'face':
        if (element.id) parts.push(`[CQ:face,id=${escapeCQ(element.id)}]`)
        break
      case 'image':
        if (element.url) parts.push(`[CQ:image,url=${escapeCQ(element.url)}]`)
        else if (element.file) parts.push(`[CQ:image,file=${escapeCQ(element.file)}]`)
        else if (element.base64) {
          parts.push(`[CQ:image,file=${escapeCQ(`${BASE64_URI_PREFIX}${stripDataUriPrefix(element.base64)}`)}]`)
        }
        break
      case 'audio': {
        const src = element.url || element.file
        if (src) parts.push(`[CQ:record,file=${escapeCQ(src)}]`)
        break
      }
      case 'poke':
        if (element.target) parts.push(`[CQ:poke,qq=${escapeCQ(element.target)}]`)
        break
      case 'tts':
        if (element.text) parts.push(element.text)
        break
      case 'file': {
        const src = element.url || element.file
        if (src) {
          const namePart = element.filename ? `,name=${escapeCQ(element.filename)}` : ''
          parts.push(`[CQ:file,file=${escapeCQ(src)}${namePart}]`)
        }
        break
      }
    }
  }
  return parts.join('')
}

function parseCqParams(rawParams: string): Record<string, string> {
  const params: Record<string, string> = {}
  if (!rawParams.startsWith(',')) return params
  for (const pair of rawParams.slice(1).split(',')) {
    const equalsIndex = pair.indexOf('=')
    if (equalsIndex > 0) {
      params[pair.slice(0, equalsIndex)] = unescapeCQ(pair.slice(equalsIndex + 1))
    }
  }
  return params
}

function cqTagToWireElement(
  cqType: string,
  params: Record<string, string>,
  rawTag: string,
): WireElement | null {
  switch (cqType) {
    case 'at': {
      const targetId = params.qq ?? params.id ?? ''
      if (targetId === AT_ALL_TARGET) return { type: 'at', id: AT_ALL_TARGET, isAll: true }
      if (!targetId) return null
      return { type: 'at', id: targetId, ...(params.name ? { name: params.name } : {}) }
    }
    case 'reply':
      return params.id ? { type: 'quote', id: params.id } : null
    case 'image': {
      const { url, file } = params
      if (!url && !file) return null
      return { type: 'image', ...(url ? { url } : {}), ...(file ? { file } : {}) }
    }
    case 'record': {
      const { url, file } = params
      if (!url && !file) return null
      return { type: 'audio', ...(url ? { url } : {}), ...(file ? { file } : {}) }
    }
    case 'file': {
      const { url, file } = params
      const filename = params.name ?? params.filename
      if (!url && !file) return null
      return {
        type: 'file',
        ...(url ? { url } : {}),
        ...(file ? { file } : {}),
        ...(filename ? { filename } : {}),
      }
    }
    case 'face':
      return params.id ? { type: 'face', id: params.id } : null
    case 'poke': {
      const target = params.qq ?? params.id ?? ''
      return target ? { type: 'poke', target } : null
    }
    case 'tts':
      return params.text ? { type: 'tts', text: params.text } : null
    default:
      return { type: 'text', text: rawTag }
  }
}

/**
 * Parse a SealDice outbound string that may contain inline `[CQ:...]` codes into WireElements.
 */
export function parseSealTextToWireElements(text: string): WireElement[] {
  if (!text) return []
  const elements: WireElement[] = []
  let lastIndex = 0

  for (const match of text.matchAll(CQ_CODE_REGEX)) {
    const matchIndex = match.index
    if (matchIndex > lastIndex) {
      elements.push({ type: 'text', text: unescapeCQ(text.slice(lastIndex, matchIndex)) })
    }
    const params = parseCqParams(match[2])
    const wireElement = cqTagToWireElement(match[1], params, match[0])
    if (wireElement) {
      elements.push(wireElement)
    }
    lastIndex = matchIndex + match[0].length
  }

  if (lastIndex < text.length) {
    elements.push({ type: 'text', text: unescapeCQ(text.slice(lastIndex)) })
  }

  return elements
}

/**
 * Normalize a remote URL, `data:` URI, `base64://` string, or local file path
 * into a Satori-compatible media URI.
 */
export function normalizeMediaSrc(
  media: { url?: string; file?: string; base64?: string; mime?: string },
  defaultMime = DEFAULT_FILE_MIME,
): string | null {
  if (media.base64) {
    const mime = media.mime || defaultMime
    return media.base64.startsWith(DATA_URI_PREFIX)
      ? media.base64
      : `${DATA_URI_PREFIX}${mime};base64,${media.base64}`
  }
  if (media.url) return media.url
  if (!media.file) return null

  if (MEDIA_URI_PROTOCOL_RE.test(media.file) || media.file.startsWith(DATA_URI_PREFIX)) {
    return media.file
  }
  if (media.file.startsWith(BASE64_URI_PREFIX)) {
    const mime = media.mime || defaultMime
    return `${DATA_URI_PREFIX}${mime};base64,${media.file.slice(BASE64_URI_PREFIX.length)}`
  }
  try {
    return pathToFileURL(media.file).href
  } catch {
    return media.file
  }
}

/**
 * Convert WireElements (from SealDice) into LuckyLilliaBot Satori elements (`h[]`),
 * also extracting an explicit `quoteId` if a `quote` element is present.
 */
export function wireElementsToSatori(elements: WireElement[]): {
  nodes: h[]
  quoteId?: string
} {
  const nodes: h[] = []
  let quoteId: string | undefined

  for (const element of elements) {
    switch (element.type) {
      case 'text':
        if (element.text) nodes.push(h.text(element.text))
        break
      case 'at':
        if (element.isAll || element.id === AT_ALL_TARGET) {
          nodes.push(h('at', { type: AT_ALL_TARGET }))
        } else if (element.id) {
          nodes.push(h('at', { id: element.id, ...(element.name ? { name: element.name } : {}) }))
        }
        break
      case 'quote':
        if (element.id) {
          quoteId ??= element.id
        }
        break
      case 'image': {
        const src = normalizeMediaSrc(element, DEFAULT_IMAGE_MIME)
        if (src) nodes.push(h.image(src))
        break
      }
      case 'audio': {
        const src = normalizeMediaSrc(element, DEFAULT_AUDIO_MIME)
        if (src) nodes.push(h.audio(src))
        break
      }
      case 'file': {
        const src = normalizeMediaSrc(element, DEFAULT_FILE_MIME)
        if (src) {
          nodes.push(h.file(src, element.filename ? { title: element.filename } : undefined))
        }
        break
      }
      case 'face':
        nodes.push(h('face', { id: element.id, ...(element.name ? { name: element.name } : {}) }))
        break
      case 'tts':
        if (element.text) nodes.push(h.text(element.text))
        break
      case 'poke':
        if (element.target) {
          nodes.push(h('at', { id: element.target }), h.text(POKE_FALLBACK_SUFFIX))
        }
        break
    }
  }

  return { nodes, quoteId }
}
