import { createElement as h, useCallback, useEffect, useState } from 'react'
import {
  SchemaSettings,
  StatusNotice,
  usePluginContext,
} from '@luckylillia-dev/plugin-sdk/webui'

const STATE_LABELS = {
  stopped: '已停止',
  'resolving-binary': '正在获取核心二进制',
  starting: '正在启动',
  running: '运行中',
  restarting: '异常重启中',
  error: '启动异常',
}

function useSealDiceStatus(intervalMs = 5000) {
  const ctx = usePluginContext()
  const [data, setData] = useState(null)
  const [error, setError] = useState(null)

  const refresh = useCallback(async () => {
    try {
      const res = await ctx.api('/api/lucky-sealdice/status')
      setData(res)
      setError(null)
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err))
    }
  }, [ctx])

  useEffect(() => {
    void refresh()
    const timer = setInterval(() => void refresh(), intervalMs)
    return () => clearInterval(timer)
  }, [refresh, intervalMs])

  return { data, error, refresh }
}

function SealDiceDashboardCard() {
  const ctx = usePluginContext()
  const { data, error } = useSealDiceStatus(6000)

  if (error) {
    return h('p', { className: 'text-theme-muted' }, `状态获取失败：${error}`)
  }
  if (!data) {
    return h('p', { className: 'text-theme-muted' }, '正在读取海豹骰状态…')
  }

  const runtime = data.runtime || {}
  const stateLabel = STATE_LABELS[runtime.state] || runtime.state || '未知'
  const panelHref = ctx.pageHref('panel')

  return h(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
    h(
      'div',
      { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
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
    runtime.lastError
      ? h('div', { style: { color: '#ef4444', fontSize: 12 } }, runtime.lastError)
      : null,
    h(
      'a',
      {
        href: panelHref,
        className: 'btn-glass',
        style: { textAlign: 'center', textDecoration: 'none', marginTop: 4 },
        onClick: (e) => {
          if (panelHref && panelHref.includes('#')) {
            e.preventDefault()
            window.location.hash = panelHref.slice(panelHref.indexOf('#'))
          }
        },
      },
      '打开海豹管理面板',
    ),
  )
}

function SealDicePanelPage() {
  const ctx = usePluginContext()
  const { data, error, refresh } = useSealDiceStatus(5000)
  const [busy, setBusy] = useState(false)
  const [tab, setTab] = useState('overview')
  const [rollExpr, setRollExpr] = useState('1d100')
  const [rollOutput, setRollOutput] = useState('')
  const [logs, setLogs] = useState([])
  const [iframeSrc, setIframeSrc] = useState('')
  const [iframeErr, setIframeErr] = useState('')

  const control = async (action) => {
    setBusy(true)
    try {
      await ctx.api(`/api/lucky-sealdice/control/${action}`, { method: 'POST' })
      ctx.toast(`已执行 ${action}`, 'success')
      setIframeSrc('')
      await refresh()
    } catch (err) {
      ctx.toast(err instanceof Error ? err.message : String(err), 'error')
    } finally {
      setBusy(false)
    }
  }

  const runRoll = async () => {
    if (!rollExpr.trim()) return
    try {
      const res = await ctx.api('/api/lucky-sealdice/roll', {
        method: 'POST',
        body: { expr: rollExpr.trim() },
      })
      setRollOutput(
        res.ok
          ? `${res.detail ? `${res.detail} => ` : ''}${res.result}`
          : `错误：${res.error || '执行失败'}`,
      )
    } catch (err) {
      setRollOutput(`调用失败：${err instanceof Error ? err.message : String(err)}`)
    }
  }

  const loadLogs = useCallback(async () => {
    try {
      const res = await ctx.api('/api/lucky-sealdice/logs')
      setLogs(Array.isArray(res?.lines) ? res.lines : [])
    } catch {
      // ignore
    }
  }, [ctx])

  const openNativeWebUI = useCallback(async () => {
    setIframeErr('')
    try {
      const res = await ctx.api('/api/lucky-sealdice/ui-session', { method: 'POST' })
      const resolved = ctx.url ? ctx.url(res.authPath) : res.authPath
      setIframeSrc(resolved)
    } catch (err) {
      setIframeErr(err instanceof Error ? err.message : String(err))
    }
  }, [ctx])

  useEffect(() => {
    if (tab === 'logs') void loadLogs()
  }, [tab, loadLogs])

  const runtime = data?.runtime || {}
  const core = data?.core || null
  const proxyEnabled = Boolean(data?.proxyEnabled)
  const stateLabel = STATE_LABELS[runtime.state] || runtime.state || '读取中'

  useEffect(() => {
    if (tab === 'webui' && proxyEnabled && runtime.state === 'running' && !iframeSrc) {
      void openNativeWebUI()
    }
  }, [tab, proxyEnabled, runtime.state, iframeSrc, openNativeWebUI])

  return h(
    'div',
    { style: { display: 'flex', flexDirection: 'column', gap: 16 } },
    error
      ? h(StatusNotice, null, `连接插件后端失败：${error}`)
      : null,
    runtime.lastError
      ? h(
          StatusNotice,
          { action: '前往设置', page: 'settings' },
          `海豹核心提示：${runtime.lastError}`,
        )
      : null,
    h(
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
        { style: { display: 'flex', gap: 8, flexWrap: 'wrap' } },
        h(
          'button',
          {
            type: 'button',
            className: 'btn-primary',
            disabled: busy,
            onClick: () => void control('start'),
          },
          '启动',
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'btn-glass',
            disabled: busy,
            onClick: () => void control('restart'),
          },
          '重启',
        ),
        h(
          'button',
          {
            type: 'button',
            className: 'btn-glass',
            disabled: busy,
            onClick: () => void control('stop'),
          },
          '停止',
        ),
      ),
    ),
    h(
      'div',
      { style: { display: 'flex', gap: 8 } },
      [
        ['overview', '概览与测试'],
        ['webui', '海豹原生控制台'],
        ['logs', '核心日志'],
      ].map(([key, label]) =>
        h(
          'button',
          {
            key,
            type: 'button',
            className: tab === key ? 'btn-primary' : 'btn-glass',
            onClick: () => setTab(key),
          },
          label,
        ),
      ),
    ),
    tab === 'overview'
      ? h(
          'div',
          { style: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(300px, 1fr))', gap: 16 } },
          h(
            'div',
            { className: 'card', style: { padding: 16, display: 'flex', flexDirection: 'column', gap: 10 } },
            h('h3', { className: 'text-theme', style: { margin: 0, fontSize: 15 } }, '快速掷骰测试 (ctx.sealdice.roll)'),
            h(
              'div',
              { style: { display: 'flex', gap: 8 } },
              h('input', {
                className: 'input-field',
                style: { flex: 1 },
                value: rollExpr,
                placeholder: '例如 1d100 或 3d6+2',
                onChange: (e) => setRollExpr(e.target.value),
              }),
              h(
                'button',
                { type: 'button', className: 'btn-primary', onClick: () => void runRoll() },
                '掷骰',
              ),
            ),
            rollOutput
              ? h('pre', { className: 'text-theme-secondary', style: { margin: 0, whiteSpace: 'pre-wrap', fontSize: 13 } }, rollOutput)
              : null,
          ),
          h(
            'div',
            { className: 'card', style: { padding: 16, display: 'flex', flexDirection: 'column', gap: 8 } },
            h('h3', { className: 'text-theme', style: { margin: 0, fontSize: 15 } }, '同步端点列表'),
            core?.endpoints?.length
              ? core.endpoints.map((ep) =>
                  h(
                    'div',
                    {
                      key: ep.id || ep.botSid,
                      className: 'text-theme-secondary',
                      style: { fontSize: 13, display: 'flex', justifyContent: 'space-between' },
                    },
                    h('span', null, `${ep.botSid} (${ep.nickname || ep.userId})`),
                    h('span', { className: 'text-theme-muted' }, `指令数：${ep.cmdExecutedNum ?? 0}`),
                  ),
                )
              : h('p', { className: 'text-theme-muted', style: { margin: 0, fontSize: 13 } }, '尚无已同步的 LLBot 账号端点'),
          ),
        )
      : null,
    tab === 'webui'
      ? proxyEnabled && runtime.state === 'running'
        ? h(
            'div',
            { style: { display: 'flex', flexDirection: 'column', gap: 8 } },
            iframeErr
              ? h(StatusNotice, null, `加载原生控制台失败：${iframeErr}`)
              : null,
            h(
              'div',
              { style: { display: 'flex', gap: 8, justifyContent: 'flex-end' } },
              h(
                'button',
                { type: 'button', className: 'btn-glass', onClick: () => void openNativeWebUI() },
                '刷新控制台',
              ),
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
              ? h('iframe', {
                  src: iframeSrc,
                  title: 'SealDice WebUI',
                  style: {
                    width: '100%',
                    height: '72vh',
                    border: '1px solid rgba(128,128,128,0.2)',
                    borderRadius: 12,
                    background: '#fff',
                  },
                })
              : h('p', { className: 'text-theme-muted' }, '正在初始化海豹控制台会话…'),
          )
        : h(
            'div',
            { className: 'card', style: { padding: 20 } },
            h(
              'p',
              { className: 'text-theme-muted', style: { margin: 0 } },
              proxyEnabled
                ? '海豹核心尚未进入运行状态，请先启动核心后再打开原生控制台。'
                : '已在设置中关闭海豹 WebUI 反向代理。',
            ),
          )
      : null,
    tab === 'logs'
      ? h(
          'div',
          { className: 'card', style: { padding: 16, display: 'flex', flexDirection: 'column', gap: 10 } },
          h(
            'div',
            { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'center' } },
            h('strong', { className: 'text-theme' }, `最近输出（${logs.length} 条）`),
            h('button', { type: 'button', className: 'btn-glass', onClick: () => void loadLogs() }, '刷新日志'),
          ),
          h(
            'pre',
            {
              className: 'text-theme-secondary',
              style: {
                margin: 0,
                maxHeight: '55vh',
                overflow: 'auto',
                fontSize: 12,
                lineHeight: 1.5,
                whiteSpace: 'pre-wrap',
                wordBreak: 'break-all',
              },
            },
            logs.length ? logs.join('\n') : '暂无核心日志输出',
          ),
        )
      : null,
  )
}

/** @param {import('@luckylillia-dev/plugin-sdk/webui').WebUIContext} ctx */
export default function apply(ctx) {
  ctx.page({
    id: 'panel',
    title: '海豹骰',
    icon: 'dice-5',
    order: 45,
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
    order: 60,
    component: SealDiceDashboardCard,
  })
}
