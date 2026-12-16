import type { AiNarrationConfig } from '../config.js'
import type { LLBotAiChatMessage } from '../types.js'

const DEFAULT_OPENAI_CHAT_COMPLETIONS_URL = 'https://api.openai.com/v1/chat/completions'
const MAX_ERROR_BODY_PREVIEW_CHARS = 200
const CHAT_COMPLETIONS_SUFFIX_REGEX = /\/chat\/completions$/i
const TRAILING_SLASHES_REGEX = /\/+$/
const LOOPBACK_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

/**
 * Resolves an OpenAI-compatible base URL into its full `/chat/completions` endpoint URL.
 */
export function resolveChatCompletionsUrl(baseUrl: string): string {
  const trimmed = baseUrl.trim().replace(TRAILING_SLASHES_REGEX, '')
  if (!trimmed) return DEFAULT_OPENAI_CHAT_COMPLETIONS_URL
  if (CHAT_COMPLETIONS_SUFFIX_REGEX.test(trimmed)) return trimmed
  return `${trimmed}/chat/completions`
}

/**
 * Reports whether `rawUrl` points to a loopback interface (`localhost`, `127.0.0.1`, `::1`).
 */
export function isLoopbackUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl.trim())
    return LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())
  } catch {
    return false
  }
}

/**
 * Runs an async operation with a unified `AbortSignal` + Promise race timeout so both
 * signal-aware transports (`fetch`, `ctx.ai`) and signal-ignoring hooks terminate cleanly.
 */
export async function runWithAbortTimeout<T>(
  timeoutMs: number,
  timeoutMessage: string,
  run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | null = null

  try {
    return await Promise.race([
      run(controller.signal),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          controller.abort()
          reject(new Error(timeoutMessage))
        }, timeoutMs)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function extractMessageContent(payloadData: unknown): string {
  const payload = payloadData as {
    choices?: Array<{
      message?: {
        content?: string | Array<{ type?: string; text?: string }>
      }
      text?: string
    }>
  }

  const choice = payload?.choices?.[0]
  if (!choice) return ''

  const content = choice.message?.content
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part.text === 'string' ? part.text : ''))
      .join('')
  }
  return typeof choice.text === 'string' ? choice.text : ''
}

/**
 * Invokes an OpenAI-compatible `/chat/completions` HTTP endpoint with timeout protection.
 */
export function fetchOpenAIChatCompletion(
  fetchImpl: typeof fetch,
  messages: LLBotAiChatMessage[],
  config: AiNarrationConfig,
): Promise<string> {
  const url = resolveChatCompletionsUrl(config.apiBaseUrl)
  const headers: Record<string, string> = { 'Content-Type': 'application/json' }
  const apiKey = config.apiKey.trim()
  if (apiKey) {
    headers.Authorization = `Bearer ${apiKey}`
  }

  const body: Record<string, unknown> = {
    messages,
    temperature: config.temperature,
    max_tokens: config.maxTokens,
    stream: false,
  }
  const model = config.model.trim()
  if (model) {
    body.model = model
  }

  return runWithAbortTimeout(
    config.timeoutMs,
    `OpenAI narration timed out after ${config.timeoutMs}ms`,
    async (signal) => {
      const response = await fetchImpl(url, {
        method: 'POST',
        headers,
        body: JSON.stringify(body),
        signal,
      })

      if (!response.ok) {
        const errBody = await response.text().catch(() => '')
        throw new Error(
          `HTTP ${response.status}${errBody ? `: ${errBody.slice(0, MAX_ERROR_BODY_PREVIEW_CHARS)}` : ''}`,
        )
      }

      return extractMessageContent(await response.json())
    },
  )
}
