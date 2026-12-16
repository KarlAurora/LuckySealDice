import { createElement as h, useCallback, useEffect, useRef, useState } from 'react'
import {
  SchemaSettings,
  StatusNotice,
  usePluginContext,
} from '@luckylillia-dev/plugin-sdk/webui'

const POLL_INTERVAL_PANEL_MS = 5000
const POLL_INTERVAL_DASHBOARD_MS = 6000
const PANEL_PAGE_ORDER = 45
const DASHBOARD_CARD_ORDER = 60

const API_ROUTES = {
  STATUS: '/api/lucky-sealdice/status',
  LOGS: '/api/lucky-sealdice/logs',
  UI_SESSION: '/api/lucky-sealdice/ui-session',
  ROLL: '/api/lucky-sealdice/roll',
  AI_PREVIEW: '/api/lucky-sealdice/ai-preview',
}

function buildControlRoute(action) {
  return `/api/lucky-sealdice/control/${action}`
}

const STATE_LABELS = {
  stopped: '已停止',
  'resolving-binary': '正在获取核心二进制',
  starting: '正在启动',
  running: '运行中',
  restarting: '异常重启中',
  error: '启动异常',
}

const CONTROL_ACTIONS = [
  { id: 'start', label: '启动', className: 'btn-primary' },
  { id: 'restart', label: '重启', className: 'btn-glass' },
  { id: 'stop', label: '停止', className: 'btn-glass' },
]

const PANEL_TABS = [
  ['overview', '概览与测试'],
  ['webui', '海豹原生控制台'],
  ['logs', '核心日志'],
]

const DEFAULT_ROLL_EXPR = '1d100'
const DEFAULT_AI_SAMPLE_CMD = '.ra 侦察 偷看门缝'
const DEFAULT_AI_SAMPLE_RESULT = '测试调查员进行侦察检定: D100=3/60 大成功！'

const STACK_GAP_16_STYLE = { display: 'flex', flexDirection: 'column', gap: 16 }
const STACK_GAP_8_STYLE = { display: 'flex', flexDirection: 'column', gap: 8 }
const CARD_STACK_STYLE = { padding: 16, display: 'flex', flexDirection: 'column', gap: 10 }
const OVERVIEW_GRID_STYLE = {
  display: 'grid',
  gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))',
  gap: 16,
}
const ROW_BETWEEN_STYLE = { display: 'flex', justifyContent: 'space-between', alignItems: 'center' }
const ROW_WRAP_GAP_8_STYLE = { display: 'flex', gap: 8, flexWrap: 'wrap' }
const PRE_OUTPUT_STYLE = { margin: 0, whiteSpace: 'pre-wrap', fontSize: 13 }
const LOG_PRE_STYLE = {
  margin: 0,
  maxHeight: '55vh',
  overflow: 'auto',
  fontSize: 12,
  lineHeight: 1.5,
  whiteSpace: 'pre-wrap',
  wordBreak: 'break-all',
}
const IFRAME_STYLE = {
  width: '100%',
  height: '72vh',
  border: '1px solid rgba(128,128,128,0.2)',
  borderRadius: 12,
  background: '#fff',
}
const ERROR_TEXT_STYLE = { color: '#ef4444', fontSize: 12 }

function formatError(err) {
  return err instanceof Error ? err.message : String(err)
}

function formatAiStatusSummary(aiStatus) {
  if (!aiStatus) return '读取中…'

  const enableLabel = aiStatus.isEnabled
    ? '全局已开启'
    : '全局未开启（可在设置开启或在群内发 .aidice on）'
  const modeLabel = aiStatus.mode === 'rewrite' ? 'AI 融合改写' : '保留原结果+附带文案'
  const engineLabel = aiStatus.activeBackendLabel || '未检测到可用 AI 服务'
  const personaLabel = aiStatus.persona?.personaName
    ? `LuckyGemini (${aiStatus.persona.personaName}${aiStatus.persona.styleName ? ` / ${aiStatus.persona.styleName}` : ''})`
    : '自定义提示词'

  return `${enableLabel} · 模式：${modeLabel} · 引擎：${engineLabel} · 人设：${personaLabel}`
}

function HashPageLink({ page, className = 'btn-glass', style, children }) {
  const ctx = usePluginContext()
  const href = ctx.pageHref(page)
  return h(
    'a',
    {
      href,
      className,
      style: { textDecoration: 'none', ...style },
      onClick: (event) => {
        if (href && href.includes('#')) {
          event.preventDefault()
          window.location.hash = href.slice(href.indexOf('#'))
        }
      },
    },
    children,
  )
}

function useSealDiceStatus(intervalMs = POLL_INTERVAL_PANEL_MS) {
  const ctx = usePluginContext()
  const [statusData, setStatusData] = useState(null)
  const [errorMessage, setErrorMessage] = useState(null)
  const isMountedRef = useRef(true)
  const requestSeqRef = useRef(0)

  const refresh = useCallback(async () => {
    const requestSeq = ++requestSeqRef.current
    try {
      const response = await ctx.api(API_ROUTES.STATUS)
      if (!isMountedRef.current || requestSeq !== requestSeqRef.current) return
      setStatusData(response)
      setErrorMessage(null)
    } catch (err) {
      if (!isMountedRef.current || requestSeq !== requestSeqRef.current) return
      setErrorMessage(formatError(err))
    }
  }, [ctx])

  useEffect(() => {
    isMountedRef.current = true
    void refresh()
    const timer = setInterval(() => void refresh(), intervalMs)
    return () => {
      isMountedRef.current = false
      clearInterval(timer)
    }
  }, [refresh, intervalMs])

  return { statusData, errorMessage, refresh }
}

function useSealDicePanelController() {
  const ctx = usePluginContext()
  const { statusData, errorMessage, refresh } = useSealDiceStatus(POLL_INTERVAL_PANEL_MS)
  const [isControlBusy, setIsControlBusy] = useState(false)
  const [activeTab, setActiveTab] = useState('overview')
  const [logs, setLogs] = useState([])
  const [logsError, setLogsError] = useState('')
  const [iframeSrc, setIframeSrc] = useState('')
  const [iframeError, setIframeError] = useState('')

  const runControlAction = async (action) => {
    setIsControlBusy(true)
    try {
      await ctx.api(buildControlRoute(action), { method: 'POST' })
      ctx.toast(`已执行 ${action}`, 'success')
      setIframeSrc('')
      await refresh()
    } catch (err) {
      ctx.toast(formatError(err), 'error')
    } finally {
      setIsControlBusy(false)
    }
  }

  const loadLogs = useCallback(async () => {
    setLogsError('')
    try {
      const response = await ctx.api(API_ROUTES.LOGS)
      setLogs(Array.isArray(response?.lines) ? response.lines : [])
    } catch (err) {
      setLogsError(formatError(err))
    }
  }, [ctx])

  const openNativeWebUI = useCallback(async () => {
    setIframeError('')
    try {
      const response = await ctx.api(API_ROUTES.UI_SESSION, { method: 'POST' })
      const resolvedUrl = ctx.url ? ctx.url(response.authPath) : response.authPath
      setIframeSrc(resolvedUrl)
    } catch (err) {
      setIframeError(formatError(err))
    }
  }, [ctx])

  const runtime = statusData?.runtime || {}
  const core = statusData?.core || null
  const aiStatus = statusData?.aiNarration || null
  const isProxyEnabled = Boolean(statusData?.isProxyEnabled)
  const isCoreRunning = runtime.state === 'running'
  const stateLabel = STATE_LABELS[runtime.state] || runtime.state || '读取中'

  useEffect(() => {
    if (activeTab === 'logs') void loadLogs()
  }, [activeTab, loadLogs])

  // Reset iframe session whenever the sidecar leaves running state (e.g. crash/auto-restart)
  // so reopening the console mints a fresh bootstrap session against the new WebUI port.
  useEffect(() => {
    if (!isCoreRunning && iframeSrc) {
      setIframeSrc('')
    }
  }, [isCoreRunning, iframeSrc])

  useEffect(() => {
    if (activeTab === 'webui' && isProxyEnabled && isCoreRunning && !iframeSrc) {
      void openNativeWebUI()
    }
  }, [activeTab, isProxyEnabled, isCoreRunning, iframeSrc, openNativeWebUI])

  return {
    runtime,
    core,
    aiStatus,
    stateLabel,
    errorMessage,
    isProxyEnabled,
    isCoreRunning,
    isControlBusy,
    activeTab,
    setActiveTab,
    logs,
    logsError,
    iframeSrc,
    iframeError,
    runControlAction,
    loadLogs,
    openNativeWebUI,
  }
}

function SealDiceDashboardCard() {
  const { statusData, errorMessage } = useSealDiceStatus(POLL_INTERVAL_DASHBOARD_MS)

  if (errorMessage) {
    return h('p', { className: 'text-theme-muted' }, `状态获取失败：${errorMessage}`)
  }
  if (!statusData) {
    return h('p', { className: 'text-theme-muted' }, '正在读取海豹骰状态…')
  }

  const runtime = statusData.runtime || {}
  const stateLabel = STATE_LABELS[runtime.state] || runtime.state || '未知'

  return h(
    'div',
    { style: STACK_GAP_8_STYLE },
    h(
      'div',
      { style: ROW_BETWEEN_STYLE },
      h('span', { className: 'text-theme' }, `状态：${stateLabel}`),
      h(
        'span',
        { className: 'text-theme-muted', style: { fontSize: 12 } },
        runtime.coreVersion ? `v${runtime.coreVersion}` : '未就绪',
      ),
    ),
    h(
      'div',
      { className: 'text-theme-secondary', style: { fontSize: 13 } },
      `已接入账号：${runtime.connectedBots ?? 0} · PID：${runtime.pid ?? '-'}`,
    ),
    runtime.lastError ? h('div', { style: ERROR_TEXT_STYLE }, runtime.lastError) : null,
    h(
      HashPageLink,
      { page: 'panel', style: { textAlign: 'center', marginTop: 4 } },
      '打开海豹管理面板',
    ),
  )
}

function CoreControlHeader({ runtime, stateLabel, isControlBusy, onControl }) {
  return h(
    'div',
    {
      className: 'card',
      style: {
        padding: 16,
        display: 'flex',
        flexWrap: 'wrap',
        justifyContent: 'space-between',
        alignItems: 'center',
        gap: 12,
      },
    },
    h(
      'div',
      { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
      h('strong', { className: 'text-theme', style: { fontSize: 16 } }, `海豹核心 · ${stateLabel}`),
      h(
        'span',
        { className: 'text-theme-muted', style: { fontSize: 13 } },
        `版本：${runtime.coreVersion || '-'} | PID：${runtime.pid || '-'} | IPC 端口：${runtime.ipcPort || '-'} | 账号数：${runtime.connectedBots ?? 0}`,
      ),
    ),
    h(
      'div',
      { style: ROW_WRAP_GAP_8_STYLE },
      CONTROL_ACTIONS.map(({ id, label, className }) =>
        h(
          'button',
          {
            key: id,
            type: 'button',
            className,
            disabled: isControlBusy,
            onClick: () => void onControl(id),
          },
          label,
        ),
      ),
    ),
  )
}

function PanelTabsBar({ activeTab, onSelectTab }) {
  return h(
    'div',
    { style: { display: 'flex', gap: 8 } },
    PANEL_TABS.map(([tabKey, label]) =>
      h(
        'button',
        {
          key: tabKey,
          type: 'button',
          className: activeTab === tabKey ? 'btn-primary' : 'btn-glass',
          onClick: () => onSelectTab(tabKey),
        },
        label,
      ),
    ),
  )
}

function QuickRollCard() {
  const ctx = usePluginContext()
  const [rollExpr, setRollExpr] = useState(DEFAULT_ROLL_EXPR)
  const [rollOutput, setRollOutput] = useState('')
  const [isRolling, setIsRolling] = useState(false)

  const runRoll = async () => {
    if (!rollExpr.trim() || isRolling) return
    setIsRolling(true)
    try {
      const response = await ctx.api(API_ROUTES.ROLL, {
        method: 'POST',
        body: { expr: rollExpr.trim() },
      })
      setRollOutput(
        response.isOk
          ? `${response.detail ? `${response.detail} => ` : ''}${response.result}`
          : `错误：${response.error || '执行失败'}`,
      )
    } catch (err) {
      setRollOutput(`调用失败：${formatError(err)}`)
    } finally {
      setIsRolling(false)
    }
  }

  return h(
    'div',
    { className: 'card', style: CARD_STACK_STYLE },
    h('h3', { className: 'text-theme', style: { margin: 0, fontSize: 15 } }, '快速掷骰测试 (ctx.sealdice.roll)'),
    h(
      'div',
      { style: { display: 'flex', gap: 8 } },
      h('input', {
        className: 'input-field',
        style: { flex: 1 },
        value: rollExpr,
        placeholder: '例如 1d100 或 3d6+2',
        onChange: (event) => setRollExpr(event.target.value),
      }),
      h(
        'button',
        {
          type: 'button',
          className: 'btn-primary',
          disabled: isRolling,
          onClick: () => void runRoll(),
        },
        isRolling ? '掷骰中…' : '掷骰',
      ),
    ),
    rollOutput ? h('pre', { className: 'text-theme-secondary', style: PRE_OUTPUT_STYLE }, rollOutput) : null,
  )
}

function SyncedEndpointsCard({ core }) {
  const endpoints = core?.endpoints ?? []
  return h(
    'div',
    { className: 'card', style: { padding: 16, display: 'flex', flexDirection: 'column', gap: 8 } },
    h('h3', { className: 'text-theme', style: { margin: 0, fontSize: 15 } }, '同步端点列表'),
    endpoints.length > 0
      ? endpoints.map((endpoint) =>
          h(
            'div',
            {
              key: endpoint.id || endpoint.botSid,
              className: 'text-theme-secondary',
              style: { fontSize: 13, display: 'flex', justifyContent: 'space-between' },
            },
            h('span', null, `${endpoint.botSid} (${endpoint.nickname || endpoint.userId})`),
            h('span', { className: 'text-theme-muted' }, `指令数：${endpoint.cmdExecutedNum ?? 0}`),
          ),
        )
      : h('p', { className: 'text-theme-muted', style: { margin: 0, fontSize: 13 } }, '尚无已同步的 LLBot 账号端点'),
  )
}

function AiNarrationStatusHeader({ aiStatus }) {
  return h(
    'div',
    { style: { ...ROW_BETWEEN_STYLE, flexWrap: 'wrap', gap: 8 } },
    h('h3', { className: 'text-theme', style: { margin: 0, fontSize: 15 } }, 'AI 掷骰自定义文案状态与预览'),
    h(
      'div',
      { style: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' } },
      h('span', { className: 'text-theme-muted', style: { fontSize: 12 } }, formatAiStatusSummary(aiStatus)),
      aiStatus && !aiStatus.isEnabled
        ? h(
            HashPageLink,
            { page: 'settings', style: { fontSize: 12, padding: '4px 10px' } },
            '前往设置开启',
          )
        : null,
    ),
  )
}

function AiNarrationPreviewResult({ output }) {
  if (!output) return null
  const metaParts = [
    `执行引擎：${output.usedNarrator || '-'}`,
    ...(output.personaName ? [`同步人设：${output.personaName}`] : []),
    ...(output.hasPreservedGuardTriggered ? ['已触发原结果兜底保护'] : []),
    ...(output.fallbackReason ? [`回退原因：${output.fallbackReason}`] : []),
  ]
  return h(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: 4 } },
    h('span', { className: 'text-theme-muted', style: { fontSize: 12 } }, metaParts.join(' · ')),
    h('pre', { className: 'text-theme-secondary', style: PRE_OUTPUT_STYLE }, output.finalText || '(无输出)'),
  )
}

function AiNarrationPreviewCard({ aiStatus }) {
  const ctx = usePluginContext()
  const [aiSampleCmd, setAiSampleCmd] = useState(DEFAULT_AI_SAMPLE_CMD)
  const [aiSampleResult, setAiSampleResult] = useState(DEFAULT_AI_SAMPLE_RESULT)
  const [aiPreviewMode, setAiPreviewMode] = useState('')
  const [isAiPreviewBusy, setIsAiPreviewBusy] = useState(false)
  const [aiPreviewOutput, setAiPreviewOutput] = useState(null)

  const runAiPreview = async () => {
    if (!aiSampleResult.trim() || isAiPreviewBusy) return
    setIsAiPreviewBusy(true)
    try {
      const response = await ctx.api(API_ROUTES.AI_PREVIEW, {
        method: 'POST',
        body: {
          triggerCommand: aiSampleCmd.trim() || `.r ${DEFAULT_ROLL_EXPR}`,
          originalText: aiSampleResult.trim(),
          ...(aiPreviewMode ? { mode: aiPreviewMode } : {}),
        },
      })
      setAiPreviewOutput(response)
    } catch (err) {
      setAiPreviewOutput({
        finalText: '',
        fallbackReason: formatError(err),
        usedNarrator: 'error',
      })
    } finally {
      setIsAiPreviewBusy(false)
    }
  }

  return h(
    'div',
    { className: 'card', style: { ...CARD_STACK_STYLE, gridColumn: '1 / -1' } },
    h(AiNarrationStatusHeader, { aiStatus }),
    h(
      'div',
      { style: ROW_WRAP_GAP_8_STYLE },
      h('input', {
        className: 'input-field',
        style: { flex: '1 1 180px' },
        value: aiSampleCmd,
        placeholder: '模拟触发指令，如 .ra 侦察',
        onChange: (event) => setAiSampleCmd(event.target.value),
      }),
      h(
        'select',
        {
          className: 'input-field',
          style: { width: 190 },
          value: aiPreviewMode,
          onChange: (event) => setAiPreviewMode(event.target.value),
        },
        h('option', { value: '' }, '跟随插件设置模式'),
        h('option', { value: 'append' }, '保留结果 + 附带文案'),
        h('option', { value: 'rewrite' }, 'AI 融合改写'),
      ),
      h(
        'button',
        {
          type: 'button',
          className: 'btn-primary',
          disabled: isAiPreviewBusy,
          onClick: () => void runAiPreview(),
        },
        isAiPreviewBusy ? '生成中…' : '预览 AI 文案',
      ),
    ),
    h('input', {
      className: 'input-field',
      value: aiSampleResult,
      placeholder: '模拟海豹原始掷骰/检定结果',
      onChange: (event) => setAiSampleResult(event.target.value),
    }),
    h(AiNarrationPreviewResult, { output: aiPreviewOutput }),
  )
}

function NativeWebUITab({ isProxyEnabled, isCoreRunning, iframeSrc, iframeError, onReload }) {
  if (!isProxyEnabled) {
    return h(
      'div',
      { className: 'card', style: { padding: 20 } },
      h('p', { className: 'text-theme-muted', style: { margin: 0 } }, '已在设置中关闭海豹 WebUI 反向代理。'),
    )
  }

  if (!isCoreRunning) {
    return h(
      'div',
      { className: 'card', style: { padding: 20 } },
      h(
        'p',
        { className: 'text-theme-muted', style: { margin: 0 } },
        '海豹核心尚未进入运行状态，请先启动核心后再打开原生控制台。',
      ),
    )
  }

  return h(
    'div',
    { style: STACK_GAP_8_STYLE },
    iframeError ? h(StatusNotice, null, `加载原生控制台失败：${iframeError}`) : null,
    h(
      'div',
      { style: { display: 'flex', gap: 8, justifyContent: 'flex-end' } },
      h('button', { type: 'button', className: 'btn-glass', onClick: () => void onReload() }, '刷新控制台'),
      iframeSrc
        ? h(
            'a',
            {
              href: iframeSrc,
              target: '_blank',
              rel: 'noreferrer',
              className: 'btn-glass',
              style: { textDecoration: 'none' },
            },
            '新窗口打开',
          )
        : null,
    ),
    iframeSrc
      ? h('iframe', { src: iframeSrc, title: 'SealDice WebUI', style: IFRAME_STYLE })
      : h('p', { className: 'text-theme-muted' }, '正在初始化海豹控制台会话…'),
  )
}

function CoreLogsTab({ logs, logsError, onRefresh }) {
  return h(
    'div',
    { className: 'card', style: CARD_STACK_STYLE },
    logsError ? h(StatusNotice, null, `读取核心日志失败：${logsError}`) : null,
    h(
      'div',
      { style: ROW_BETWEEN_STYLE },
      h('strong', { className: 'text-theme' }, `最近输出（${logs.length} 条）`),
      h('button', { type: 'button', className: 'btn-glass', onClick: () => void onRefresh() }, '刷新日志'),
    ),
    h(
      'pre',
      { className: 'text-theme-secondary', style: LOG_PRE_STYLE },
      logs.length ? logs.join('\n') : '暂无核心日志输出',
    ),
  )
}

function SealDicePanelPage() {
  const controller = useSealDicePanelController()

  return h(
    'div',
    { style: STACK_GAP_16_STYLE },
    controller.errorMessage
      ? h(StatusNotice, null, `连接插件后端失败：${controller.errorMessage}`)
      : null,
    controller.runtime.lastError
      ? h(
          StatusNotice,
          { action: '前往设置', page: 'settings' },
          `海豹核心提示：${controller.runtime.lastError}`,
        )
      : null,
    h(CoreControlHeader, {
      runtime: controller.runtime,
      stateLabel: controller.stateLabel,
      isControlBusy: controller.isControlBusy,
      onControl: controller.runControlAction,
    }),
    h(PanelTabsBar, {
      activeTab: controller.activeTab,
      onSelectTab: controller.setActiveTab,
    }),
    controller.activeTab === 'overview'
      ? h(
          'div',
          { style: OVERVIEW_GRID_STYLE },
          h(QuickRollCard),
          h(SyncedEndpointsCard, { core: controller.core }),
          h(AiNarrationPreviewCard, { aiStatus: controller.aiStatus }),
        )
      : null,
    controller.activeTab === 'webui'
      ? h(NativeWebUITab, {
          isProxyEnabled: controller.isProxyEnabled,
          isCoreRunning: controller.isCoreRunning,
          iframeSrc: controller.iframeSrc,
          iframeError: controller.iframeError,
          onReload: controller.openNativeWebUI,
        })
      : null,
    controller.activeTab === 'logs'
      ? h(CoreLogsTab, {
          logs: controller.logs,
          logsError: controller.logsError,
          onRefresh: controller.loadLogs,
        })
      : null,
  )
}

/** @param {import('@luckylillia-dev/plugin-sdk/webui').WebUIContext} ctx */
export default function apply(ctx) {
  ctx.page({
    id: 'panel',
    title: '海豹骰',
    icon: 'dice-5',
    order: PANEL_PAGE_ORDER,
    component: SealDicePanelPage,
  })
  ctx.page({
    id: 'settings',
    title: '海豹骰设置',
    icon: 'settings',
    component: SchemaSettings,
    settings: true,
  })
  ctx.slot('dashboard.cards', {
    id: 'sealdice-status',
    title: '海豹骰核心',
    icon: 'dice-5',
    size: 'normal',
    order: DASHBOARD_CARD_ORDER,
    component: SealDiceDashboardCard,
  })
}
