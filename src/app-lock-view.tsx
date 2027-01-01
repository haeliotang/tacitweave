// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useId, useState } from 'react'
import { watchIdle } from './app-lock'
import { Dialog, ErrorLine, useAsk, useExport } from './dialogs'
import { getHostInfo } from './host'
import { useLanguage } from './i18n'
import type { LocalStore, ProblemReason, Source, StoreState, VaultSetup } from './local-store'
import { StoreError } from './store-error'

function PassphraseInput({ label, value, onChange, autoComplete, autoFocus, readOnly }: { label: string; value: string; onChange: (value: string) => void; autoComplete: string; autoFocus?: boolean; readOnly?: boolean }) {
  const id = useId()
  return <>
    <label htmlFor={id}>{label}</label>
    <input id={id} type="password" value={value} onChange={event => onChange(event.target.value)} autoComplete={autoComplete} autoFocus={autoFocus} readOnly={readOnly} />
  </>
}

const DerivingNote = () => {
  const { t } = useLanguage()
  return <p className="note" role="status">{t('正在从口令派生密钥（Argon2id），可能需要几秒。')}</p>
}

/** New passphrase, then the recovery key. Nothing is written until the last step succeeds. While `onBusy` is true this must stay mounted, or an error would not be seen. */
function VaultSetupSteps({ store, askCurrent, submitLabel, onDone, onCancel, onBusy }: { store: LocalStore; askCurrent: boolean; submitLabel: string; onDone: () => void; onCancel: () => void; onBusy?: (busy: boolean) => void }) {
  const { t } = useLanguage()
  const [current, setCurrent] = useState('')
  const [passphrase, setPassphrase] = useState('')
  const [repeat, setRepeat] = useState('')
  const [setup, setSetup] = useState<VaultSetup | null>(null)
  const [saved, setSaved] = useState(false)
  const [copied, setCopied] = useState<'yes' | 'failed' | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  useEffect(() => () => setup?.cancel(), [setup])

  const run = async (work: () => Promise<void>) => {
    setBusy(true)
    onBusy?.(true)
    setError(null)
    try { await work() } catch (cause) { setError(cause) } finally { setBusy(false); onBusy?.(false) }
  }
  const prepare = (event: React.FormEvent) => {
    event.preventDefault()
    void run(async () => {
      if (passphrase !== repeat) throw new StoreError('mismatch')
      setSetup(await store.prepareVault(passphrase, current))
      setCurrent(''); setPassphrase(''); setRepeat('')
    })
  }
  const commit = (event: React.FormEvent) => {
    event.preventDefault()
    void run(async () => { await setup!.commit(); onDone() })
  }

  if (setup) return <form onSubmit={commit}>
    <p>{t('这是恢复密钥。忘记口令时只能靠它打开数据。它只显示这一次，以前的恢复密钥随之失效。请离线保存，不要和这台电脑放在一起。')}</p>
    <output className="recovery-key" aria-label={t('恢复密钥')}>{setup.recoveryKey}</output>
    <button type="button" className="quiet" onClick={() => void navigator.clipboard.writeText(setup.recoveryKey).then(() => setCopied('yes'), () => setCopied('failed'))}>{t('复制恢复密钥')}</button>
    {copied && <p className="note" role="status">{copied === 'yes' ? t('已复制。保存后请清空剪贴板。') : t('无法复制，请手动抄写。')}</p>}
    <label className="dialog-check"><input type="checkbox" checked={saved} onChange={event => setSaved(event.target.checked)} /> {t('我已经保存恢复密钥')}</label>
    <ErrorLine error={error} />
    <div className="dialog-actions">
      <button type="button" className="quiet" disabled={busy} onClick={onCancel}>{t('取消')}</button>
      <button type="submit" className="primary-button" disabled={busy || !saved}>{busy ? t('正在写入…') : submitLabel}</button>
    </div>
  </form>

  return <form onSubmit={prepare}>
    {askCurrent && <PassphraseInput label={t('当前口令')} value={current} onChange={setCurrent} autoComplete="current-password" readOnly={busy} />}
    <PassphraseInput label={t('新口令（至少 8 个字符；纯数字至少 12 位）')} value={passphrase} onChange={setPassphrase} autoComplete="new-password" autoFocus={!askCurrent} readOnly={busy} />
    <PassphraseInput label={t('再次输入新口令')} value={repeat} onChange={setRepeat} autoComplete="new-password" readOnly={busy} />
    <p className="note">{t('如果有人复制了数据文件，保护强度取决于这个口令。建议使用几个不相关的词。')}</p>
    <ErrorLine error={error} />
    {busy && <DerivingNote />}
    <div className="dialog-actions">
      <button type="button" className="quiet" disabled={busy} onClick={onCancel}>{t('取消')}</button>
      <button type="submit" className="primary-button" disabled={busy || (askCurrent && !current) || !passphrase || !repeat}>{busy ? t('处理中…') : t('下一步')}</button>
    </div>
  </form>
}

function useRemaining(store: LocalStore, attempt: unknown) {
  const [remaining, setRemaining] = useState(() => store.limiter.remainingMs())
  useEffect(() => {
    const update = () => setRemaining(store.limiter.remainingMs())
    update()
    const timer = window.setInterval(update, 500)
    return () => window.clearInterval(timer)
  }, [store, attempt])
  return remaining
}

/** What earlier versions left on disk; empty where there is no host to ask. */
export const oldPlaces = async () => (await getHostInfo())?.old_places ?? []

const Paths = ({ paths }: { paths: string[] }) => <ul>{paths.map(path => <li key={path}><code>{path}</code></li>)}</ul>

export function OldPlacesWarning({ places }: { places: string[] }) {
  const { t } = useLanguage()
  return places.length > 0 && <><p>{t('旧版本留下的这些数据也会一并删除。应用导出的文件不包含它们；需要保留时，请先取消并自行复制：')}</p><Paths paths={places} /></>
}

/** Actions that stay possible while the records cannot be opened. */
function RawActions({ store, onClear }: { store: LocalStore; onClear: () => void }) {
  const { t } = useLanguage()
  const { ask, dialog } = useAsk()
  const { save, result } = useExport()
  const [unread, setUnread] = useState<string | null>(null)
  const exportRaw = async () => {
    const raw = store.exportRaw()
    await save('tacitweave-raw-state.json', raw)
    const { main } = JSON.parse(await raw) as { main: { error?: string } }
    // In the browser the raw text is in the file even then. After a failed import
    // the current database is empty; ProblemScreen names the places to copy.
    setUnread(main.error === undefined || main.error.startsWith(importFailed) ? null : (await getHostInfo())?.database_path ?? null)
  }
  const clear = async () => {
    const places = await oldPlaces()
    const body = <>
      <p>{t('没有口令和恢复密钥时，已删除的数据无法恢复。建议先导出原始数据。')}</p>
      <OldPlacesWarning places={places} />
    </>
    if (await ask({ title: t('删除本机全部数据？此操作不可撤销。'), body, confirm: t('确认删除'), danger: true })) onClear()
  }
  return <>
    <button className="quiet-button wide" type="button" onClick={() => void exportRaw()}>{t('导出原始数据（不解密）')}</button>
    <button className="quiet-button wide" type="button" onClick={() => void clear()}>{t('删除全部本机数据')}</button>
    {result}
    {unread && <p className="error-inline" role="alert">{t('数据库无法读取，导出的文件里没有其中的记录。删除前请先退出应用并复制这个文件：')} <code>{unread}</code></p>}
    {dialog}
  </>
}

export function LockScreen({ store, state, autoLockMs, onClear }: { store: LocalStore; state: Extract<StoreState, { kind: 'locked' }>; autoLockMs: number; onClear: () => void }) {
  const { t } = useLanguage()
  const [kind, setKind] = useState<'passphrase' | 'recovery'>('passphrase')
  const [value, setValue] = useState('')
  const [error, setError] = useState<unknown>(null)
  const [busy, setBusy] = useState(false)
  const [step, setStep] = useState<'unlock' | 'new-passphrase'>('unlock')
  const remaining = useRemaining(store, error)
  const legacy = state.form === 'legacy'

  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    if (!value || busy || remaining > 0) return
    setBusy(true)
    setError(null)
    try {
      if (await store.unlock({ kind, value }) === 'new-passphrase') setStep('new-passphrase')
    } catch (cause) { setError(cause) }
    setValue('')
    setBusy(false)
  }
  const cancelSetup = () => { void store.lock(); setStep('unlock') }
  // From here on the records are decrypted in memory, so the idle limit applies.
  useEffect(() => {
    if (step === 'new-passphrase') return watchIdle(autoLockMs, () => { void store.lock(); setStep('unlock') })
  }, [autoLockMs, step, store])

  return <main className="lock-overlay" aria-label={t('应用锁')}>
    <div className="lock-card">
      <p className="eyebrow">{t('本机隐私')}</p>
      <h1>{step === 'unlock' ? t('应用已锁定') : t('设置新口令')}</h1>
      {state.unsaved && <p className="error-inline" role="alert">{t('有修改没能写入存储，现在加密保留在内存中。解锁后会再次保存；关闭应用会丢失这些修改。')}</p>}
      {state.missed && <p className="error-inline" role="alert">{t('锁定后到达的一条记录没有保存。')}</p>}
      {step === 'new-passphrase'
        ? <>
          <p className="muted">{legacy ? t('旧版 PIN 已通过。4 位 PIN 不能保护被复制的文件，请设置新口令。完成前旧数据保持不变。') : kind === 'recovery' ? t('恢复密钥已通过。请设置新口令；完成前数据保持不变。') : t('口令已通过，但现在的密钥只能读取，不能再写入。请设置新口令；完成前数据保持不变。')}</p>
          <VaultSetupSteps store={store} askCurrent={false} submitLabel={t('启用新口令并打开')} onDone={() => {}} onCancel={cancelSetup} />
        </>
        : <>
          <p className="muted">{legacy ? t('这份数据由旧版本加密。输入原来的 PIN；通过后需要设置新口令。') : t('输入解锁口令。它用来解密本机数据；应用锁不是系统锁屏。')}</p>
          <form onSubmit={submit}>
            {kind === 'passphrase'
              ? <PassphraseInput key="passphrase" label={legacy ? t('原来的 PIN') : t('解锁口令')} value={value} onChange={setValue} autoComplete="current-password" autoFocus readOnly={busy} />
              : <PassphraseInput key="recovery" label={t('恢复密钥')} value={value} onChange={setValue} autoComplete="off" autoFocus readOnly={busy} />}
            {remaining > 0 && <p className="error-inline" role="alert">{t('尝试次数过多，请稍后再试')} · {Math.ceil(remaining / 1000)}s</p>}
            {remaining === 0 && <ErrorLine error={error} />}
            {Boolean(error) && legacy && remaining === 0 && <p className="note">{t('旧格式无法区分 PIN 错误和数据损坏。')}</p>}
            {busy && <DerivingNote />}
            <button className="primary-button wide" disabled={busy || !value || remaining > 0} type="submit">{busy ? t('解锁中…') : t('解锁')}</button>
          </form>
          {!legacy && <button className="quiet-button wide" type="button" disabled={busy} onClick={() => { setKind(kind === 'recovery' ? 'passphrase' : 'recovery'); setValue(''); setError(null) }}>{kind === 'recovery' ? t('改用解锁口令') : t('忘记口令？使用恢复密钥')}</button>}
          <RawActions store={store} onClear={onClear} />
          <p className="context-privacy">{t('口令只在本机使用，没有找回服务。口令和恢复密钥都丢失时，数据无法恢复。重试等待只能阻挡在这台电脑上猜口令的人。')}</p>
        </>}
    </div>
  </main>
}

const importFailed = 'legacy_migration_failed'

/** The current database is empty in this state, so only the old places matter. */
function FailedImport() {
  const { t } = useLanguage()
  const [places, setPlaces] = useState<string[]>([])
  useEffect(() => { void oldPlaces().then(setPlaces) }, [])
  return <div className="error-inline" role="alert">
    <p>{t('旧版本的数据库没能导入，原文件没有改动。应用没有打开空的数据库，以免看起来像数据丢失。')}</p>
    {places.length > 0 && <><p>{t('旧数据在这些位置。删除任何内容之前，请先退出应用并全部复制；导出的原始数据不包含它们：')}</p><Paths paths={places} /></>}
    <p>{t('如果下面指出的数据库文件无法修复，可以把它移到其他文件夹保存，再重新读取；应用会导入其余的旧数据库，没有时从空白开始。')}</p>
  </div>
}

const problemTitles: Record<ProblemReason, string> = {
  unsupported: '这个版本不能打开数据',
  corrupt: '数据已损坏',
  'host-error': '无法读取存储',
  conflict: '发现两份不同的数据',
}
const problemTexts: Record<ProblemReason, string> = {
  unsupported: '数据由较新或未知的版本写入。请更新应用，或换回写入它的版本。',
  corrupt: '存储的内容不完整或被改动过。',
  'host-error': '存储没有响应或拒绝访问。数据可能完好，请重试。',
  conflict: '应用不会替你选择，也不会合并。请先导出原始数据，再选择保留哪一份。',
}

export function ProblemScreen({ store, state, onClear }: { store: LocalStore; state: Extract<StoreState, { kind: 'problem' }>; onClear: () => void }) {
  const { t } = useLanguage()
  const { ask, dialog } = useAsk()
  const name = (source: Source) => `${t(source.place === 'main' ? '当前存储' : '浏览器里的旧副本')} · ${source.form === 'plain' ? `${t('未加密')} · ${source.count ?? '?'} ${t('条记录')}` : t('已加密')}`
  const keep = async (source: Source) => {
    if (await ask({ title: t('保留这一份？'), body: <><p>{name(source)}</p><p>{t('打开并确认写入后，另一份会被删除。')}</p></>, confirm: t('保留这一份'), danger: true })) await store.keepSource(source)
  }
  const isImport = state.error?.code === importFailed
  return <main className="lock-overlay" aria-label={t('存储问题')}>
    <div className="lock-card">
      <p className="eyebrow">{t('本机数据')}</p>
      <h1>{t(isImport ? '旧数据没能导入' : problemTitles[state.reason])}</h1>
      {/* Every attempt mounts this screen again, so the list is current. */}
      {isImport && <FailedImport />}
      <p className="muted">{!isImport && t(problemTexts[state.reason])} {t('在你选择之前，应用不会写入任何内容。')}</p>
      {state.error && <p className="note"><code>{state.error.message}</code></p>}
      {state.missed && <p className="error-inline" role="alert">{t('另一个窗口改动了存储，这里刚结束的一条记录没有保存。')}</p>}
      {state.sources.map(source => <button key={`${source.place}-${source.form}`} type="button" className="quiet-button wide" onClick={() => void keep(source)}>{t('保留')}：{name(source)}</button>)}
      <button className="primary-button wide" type="button" onClick={() => void store.load()}>{t('重新读取')}</button>
      <RawActions store={store} onClear={onClear} />
      {dialog}
    </div>
  </main>
}

export function AppLockSettings({ store, state, autoLockMs, onAutoLockChange }: { store: LocalStore; state: Extract<StoreState, { kind: 'open' }>; autoLockMs: number; onAutoLockChange: (value: number) => void }) {
  const { t } = useLanguage()
  const { ask, dialog } = useAsk()
  const enabled = state.mode === 'vault'
  const { leftovers, unimported, remnants } = state.residue
  const [setupOpen, setSetupOpen] = useState(false)
  const [setupBusy, setSetupBusy] = useState(false)
  const [status, setStatus] = useState('')
  const disable = async () => {
    const done = await ask({
      title: t('关闭应用锁'),
      body: <p>{t('关闭后，全部记录会以未加密的形式保存在本机。')}</p>,
      fields: [{ name: 'passphrase', label: t('当前口令'), password: true, autoComplete: 'current-password' }],
      confirm: t('关闭应用锁'),
      busy: t('处理中…'),
      danger: true,
      run: values => store.disableVault(values.passphrase),
    })
    if (done) setStatus(t('应用锁已关闭，数据现在未加密。'))
  }
  return <section className="paper-card app-lock-panel">
    <p className="card-label">{t('应用锁')}</p>
    {enabled
      ? <>
        <p>{t(leftovers.length + unimported.length > 0
          ? '已开启，但本机仍有未加密的数据：旧版本留下的内容没有加密，位置见页面上方的提示。只有当前数据以 AES-256-GCM 加密保存，密钥由口令经 Argon2id 派生。如果有人复制了数据文件，保护强度取决于口令；导出的明文文件不受保护。'
          : remnants !== 'none'
            ? '已开启。当前数据以 AES-256-GCM 加密保存，密钥由口令经 Argon2id 派生；但数据库文件里可能还留有旧明文的残片，应用会重试清理。如果有人复制了数据文件，保护强度取决于口令；导出的明文文件不受保护。'
            : state.webTraces
              ? '已开启。当前数据以 AES-256-GCM 加密保存，密钥由口令经 Argon2id 派生；但旧版本用过的浏览器存储文件里可能还留有旧明文的残片，应用正在清理。如果有人复制了数据文件，保护强度取决于口令；导出的明文文件不受保护。'
              : '已开启。本机数据以 AES-256-GCM 加密保存，密钥由口令经 Argon2id 派生。如果有人复制了数据文件，保护强度取决于口令；导出的明文文件不受保护。')}</p>
        <label className="app-lock-auto">{t('无操作自动锁定')}
          <select value={autoLockMs} onChange={event => onAutoLockChange(Number(event.target.value))}>
            {![60_000, 300_000, 900_000, 0].includes(autoLockMs) && <option value={autoLockMs}>{Math.round(autoLockMs / 1000)} s</option>}
            <option value={60_000}>{t('1 分钟')}</option>
            <option value={300_000}>{t('5 分钟')}</option>
            <option value={900_000}>{t('15 分钟')}</option>
            <option value={0}>{t('不自动锁定')}</option>
          </select>
        </label>
        <div className="actions">
          <button type="button" className="quiet" onClick={() => void store.lock()}>{t('立即锁定')}</button>
          <button type="button" className="quiet" onClick={() => { setStatus(''); setSetupOpen(true) }}>{t('更换口令')}</button>
          <button type="button" className="quiet" onClick={() => void disable()}>{t('关闭应用锁')}</button>
        </div>
        <p className="note">{t('更换口令会换掉数据密钥和恢复密钥。已经被复制走的旧文件仍可用旧口令打开。')}</p>
      </>
      : <>
        <p>{t('用口令加密本机数据，并在离开时锁定。它不是系统锁屏。口令和恢复密钥都丢失时，数据无法恢复。')}</p>
        <div className="actions"><button type="button" className="quiet" onClick={() => { setStatus(''); setSetupOpen(true) }}>{t('开启应用锁')}</button></div>
      </>}
    {status && <p className="note" role="status">{status}</p>}
    {setupOpen && <Dialog title={enabled ? t('更换口令') : t('开启应用锁')} onCancel={setupBusy ? null : () => setSetupOpen(false)}>
      <VaultSetupSteps store={store} onBusy={setSetupBusy} askCurrent={enabled} submitLabel={enabled ? t('更换口令') : t('开启并锁定')} onCancel={() => setSetupOpen(false)} onDone={() => { setSetupOpen(false); setStatus(t('口令已更换。')) }} />
    </Dialog>}
    {dialog}
  </section>
}
