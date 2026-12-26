// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useRef, useState } from 'react'
import { grantLocalSignalConsent } from './somatic-signal'
import { bridgeUrl } from './bci3-packet'
import { WebSocketSignalSource, type DeviceSourceState } from './device-signal-source'
import { summarizeTimeline, traceToTimeline, type SignalTimeline } from './signal-source'
import { exportFile } from './export-file'
import { useLanguage } from './i18n'
import { createSignalSession, type SignalSession } from './signal-session'

export function DeviceSignalPanel({ onSession, onRetract }: { onSession?: (session: SignalSession) => void; onRetract?: (sessionId: string) => void }) {
  const { t } = useLanguage()
  const [url, setUrl] = useState(bridgeUrl())
  const [token, setToken] = useState('')
  const [consent, setConsent] = useState(false)
  const [state, setState] = useState<DeviceSourceState>('idle')
  const [message, setMessage] = useState('')
  const [sampleCount, setSampleCount] = useState(0)
  const [timeline, setTimeline] = useState<SignalTimeline | null>(null)
  const [lastSession, setLastSession] = useState<SignalSession | null>(null)
  const [health, setHealth] = useState<ReturnType<WebSocketSignalSource['health']> | null>(null)
  const source = useRef<WebSocketSignalSource | null>(null)
  const latestOnSession = useRef(onSession)
  useEffect(() => { latestOnSession.current = onSession })

  const describe = (reason: string) => {
    switch (reason) {
      case 'local_bridge_url_required': return t('地址必须是 ws://127.0.0.1:端口/bci。')
      case 'bridge_token_invalid': return t('token 格式不对：应为桥接启动时打印的 43 个字符。')
      case 'bridge_auth_failed': return t('未通过验证：token 不符，或该端口上不是你的桥接。已停止连接。')
      case 'bridge_frame_rejected': return t('收到未通过验证的数据，已断开；此前的样本已保留。')
      case 'bridge_reconnect_exhausted': return t('多次重连失败，已停止；此前的样本已保留。')
      case 'bridge_sample_limit': return t('已达到单次采集的样本上限，已停止并保留样本。')
      case 'bridge_duration_limit': return t('已达到单次采集的时长上限，已停止并保留样本。')
      case 'signal_identity_conflict': return t('信号身份冲突，未生成摘要。')
      default: return `${t('采集出错')} (${reason})`
    }
  }

  const stop = () => {
    const current = source.current
    if (!current) return
    source.current = null
    try {
      const trace = current.stop()
      setSampleCount(trace.samples.length)
      setHealth(current.health())
      if (!trace.samples.length) return
      const nextTimeline = traceToTimeline(trace)
      setTimeline(nextTimeline)
      const session = createSignalSession(nextTimeline)
      setLastSession(session)
      latestOnSession.current?.(session)
    } catch (error) {
      setMessage(describe(error instanceof Error ? error.message : String(error)))
    }
  }

  useEffect(() => () => stop(), [])

  const running = state === 'connecting' || state === 'connected' || state === 'reconnecting'
  useEffect(() => {
    if (!running) return
    const timer = window.setInterval(() => setSampleCount(source.current?.sampleCount ?? 0), 250)
    return () => window.clearInterval(timer)
  }, [running])

  const start = () => {
    if (!consent) return
    stop()
    setSampleCount(0)
    setTimeline(null)
    setLastSession(null)
    setHealth(null)
    setMessage('')
    try {
      const next = new WebSocketSignalSource(url.trim(), token.trim(), (nextState, reason) => {
        setState(nextState)
        if (!reason) return
        setMessage(describe(reason))
        stop()
      })
      source.current = next
      next.start(grantLocalSignalConsent())
    } catch (error) {
      setState('error')
      setMessage(error instanceof Error ? describe(error.message) : t('无法连接本机桥接'))
    }
  }

  const exportTimeline = async () => {
    if (!timeline) return
    try {
      const path = await exportFile('tacitweave-device-timeline.json', JSON.stringify(timeline, null, 2))
      setMessage(path ? `${t('已导出')}: ${path}` : t('已导出'))
    } catch { setMessage(t('导出失败')) }
  }

  const summary = timeline ? summarizeTimeline(timeline) : null
  const originLabel = timeline?.origin === 'hardware' ? t('硬件') : timeline?.origin === 'simulated' ? t('模拟') : t('未说明')
  const retract = () => {
    if (!lastSession) return
    onRetract?.(lastSession.id)
    setLastSession(null)
    setTimeline(null)
    setSampleCount(0)
    setMessage(t('已撤回本次信号摘要'))
  }
  const stateLabel = state === 'reconnecting' ? t('重连中…') : state
  return <section className="device-lab" aria-labelledby="device-lab-title">
    <h2 id="device-lab-title">{t('设备桥接（可选，实验）')}</h2>
    <p className="note">{t('连接')}<strong>{t('本机')}</strong>{t(' WebSocket 桥接，接收 JSON 样本。浏览器不直接读 LSL，也不上传数据；原始信号默认不保存。')}</p>
    <label className="device-url">{t('本机桥接地址')}
      <input value={url} onChange={event => setUrl(event.target.value)} placeholder={bridgeUrl()} />
    </label>
    <label className="device-url">{t('桥接 token')}
      <input type="password" value={token} onChange={event => setToken(event.target.value)} placeholder={t('由本机 bridge 启动时打印')} autoComplete="off" />
    </label>
    <label className="remember-line"><input type="checkbox" checked={consent} onChange={event => setConsent(event.target.checked)} /> {t('我同意连接本机设备桥接，并理解这不是临床数据')}</label>
    <div className="actions">
      <button type="button" disabled={!consent || running} onClick={start}>{state === 'connecting' ? t('连接中…') : t('连接桥接')}</button>
      <button type="button" className="quiet" disabled={!running} onClick={stop}>{t('断开')}</button>
      {timeline && <button type="button" className="quiet" onClick={() => void exportTimeline()}>{t('导出设备时间轴')}</button>}
      {lastSession && <button type="button" className="quiet" onClick={retract}>{t('撤回本次信号摘要')}</button>}
    </div>
    <div className="signal-readout">
      <span>{t('状态')}：{stateLabel}</span>
      <span>{t('样本')}：{summary?.sampleCount ?? sampleCount}</span>
      {timeline && <span>{t('来源标记')}：{originLabel} · {t('桥接自报，未核实')}</span>}
      {message && <span role="status">{message}</span>}
    </div>
    {health && <p className="note">{t('重连')} {health.reconnects} · {t('拒绝')} {health.rejected} · {t('最大间隔')} {health.maxGapMs ?? '—'} ms · {t('抖动')} {health.jitterPercent ?? '—'}%</p>}
    {running && <p className="note">{t('双方用 token 相互验证后才接收样本；断线会自动重连，不会保存原始信号。')}</p>}
  </section>
}
