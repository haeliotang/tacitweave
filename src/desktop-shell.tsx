// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { lazy, Suspense, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { Encounter, SymbolicAgencyEvent } from './encounter'
import { createInnerCaptureEncounter } from './inner-encounter'
import { innerPlanFromCapture } from './inner'
import { createMotif, type MotifEntry } from './motif-journal'
import { createRevisit, symbolicFromSpaceChanges, type RevisitInput } from './continuity'
import type { DetailTab } from './motif-detail'
import { dateLabel, localizedLabel, WorkspaceHeader } from './shell-parts'
// Kept in the main stylesheet: loading it with a lazy view would change the cascade order.
import './continuity.css'
import { createRelationshipTrigger, type RelationshipInput } from './relationship'
import { createRelationshipRevisit, type RelationshipRevisitInput } from './relationship-continuity'
import { createLocalStore, type ClearResult, type LocalStore, type StoreState } from './local-store'
import { completeSnapshot, snapshotHasData } from './local-dataset'
import { useLanguage, type Language } from './i18n'
import { sourceUrl } from './source-link'
import { useTheme } from './theme'
import { autoLockStorageKey, loadAutoLockMs, watchIdle } from './app-lock'
import { getDbStatus, getHostInfo, isTauriRuntime, type DbStatus, type HostInfo } from './host'
import { fragments, regions, sensations, breaths } from './somatic'
import { addFieldLink, attachFieldNode, emptyFieldLayout, fieldNodeKey, removeFieldNode, type FieldLayout, type FieldLens, type FieldRange } from './field'
import type { ExperienceSpaceV2 } from './experience-space'
import { removeSignalSession, type SignalSession } from './signal-session'
import { addCaptureProvenance, removeCaptureProvenance } from './capture-ledger'
import { createSymbolicSession, removeSymbolicSession } from './symbolic-session'

const SceneView = lazy(() => import('./scene-loader').then(module => ({ default: module.SceneView })))
const MotifDetail = lazy(() => import('./motif-detail').then(module => ({ default: module.MotifDetail })))
const FieldView = lazy(() => import('./field-view').then(module => ({ default: module.FieldView })))
const TimelineRail = lazy(() => import('./field-view').then(module => ({ default: module.TimelineRail })))
const LockScreen = lazy(() => import('./app-lock-view').then(module => ({ default: module.LockScreen })))
const StorageNotices = lazy(() => import('./storage-notices').then(module => ({ default: module.StorageNotices })))
const ClearedNotice = lazy(() => import('./storage-notices').then(module => ({ default: module.ClearedNotice })))
const ProblemScreen = lazy(() => import('./app-lock-view').then(module => ({ default: module.ProblemScreen })))
const AppLockSettings = lazy(() => import('./app-lock-view').then(module => ({ default: module.AppLockSettings })))
const SomaticEntry = lazy(() => import('./somatic-entry').then(module => ({ default: module.SomaticEntry })))
const InnerEntry = lazy(() => import('./inner-entry').then(module => ({ default: module.InnerEntry })))
const MotifJournal = lazy(() => import('./motif-journal-view').then(module => ({ default: module.MotifJournal })))
const ContinuityView = lazy(() => import('./continuity-view').then(module => ({ default: module.ContinuityView })))
const RelationshipJournal = lazy(() => import('./relationship-map').then(module => ({ default: module.RelationshipJournal })))
const SignalSimulator = lazy(() => import('./signal-simulator').then(module => ({ default: module.SignalSimulator })))
const DeviceSignalPanel = lazy(() => import('./device-signal-panel').then(module => ({ default: module.DeviceSignalPanel })))
const LocalDataPanel = lazy(() => import('./local-data-panel').then(module => ({ default: module.LocalDataPanel })))
const UpdatePanel = lazy(() => import('./update-panel').then(module => ({ default: module.UpdatePanel })))
const ExplorationView = lazy(() => import('./exploration-view').then(module => ({ default: module.ExplorationView })))

type View = 'field' | 'explore' | 'new' | 'motif' | 'journal' | 'continuity' | 'relationship' | 'settings' | 'research' | 'space'

const navItems: Array<{ id: Exclude<View, 'motif' | 'space' | 'research'>; label: string; icon: string }> = [
  { id: 'field', label: '场域', icon: '◌' },
  { id: 'explore', label: '探索', icon: '✦' },
  { id: 'journal', label: '片段', icon: '◫' },
  { id: 'continuity', label: '连续性', icon: '⟲' },
  { id: 'relationship', label: '关系', icon: '◇' },
  { id: 'settings', label: '设置', icon: '⚙' },
]

function hostLabel(host: HostInfo | null, db: DbStatus | null, lang: Language) {
  if (!host) return lang === 'en' ? 'Web preview · localStorage' : 'Web 预览 · localStorage'
  const database = db?.ready ? (lang === 'en' ? `SQLite ${db.tables} tables · schema v${db.schema_version}` : `SQLite ${db.tables} 表 · schema v${db.schema_version}`) : (lang === 'en' ? 'SQLite ready' : 'SQLite 已就绪')
  return `${host.platform} · Tauri 2 · ${database}`
}

function checkItem(label: string, present: boolean, detail?: string) {
  return <li key={label} className={`check-item ${present ? 'present' : 'absent'}`}>
    <span className="check-mark">{present ? '✓' : '—'}</span>
    <span><strong>{label}</strong>{detail && <small>{detail}</small>}</span>
  </li>
}

function ContextPanel({ motif, encounter, onEnter, onBack, onDetail }: { motif: MotifEntry | null; encounter: Encounter | null; onEnter: () => void; onBack: () => void; onDetail: () => void }) {
  const { lang, t } = useLanguage()
  if (encounter) {
    return <aside className="context-panel">
      <div className="context-heading"><span>{t('当前空间')}</span><span className="local-badge">{t('本地')}</span></div>
      <p className="context-lead">{t('空间在中间运行。你可以靠近、停留或离开；离开也是体验的一部分。')}</p>
      <button className="primary-button wide" onClick={onBack}>{t('返回工作台')}</button>
      <div className="context-section">
        <p className="card-label">{t('这次的空间')}</p>
        <p className="muted">{encounter.innerPlan?.format === 'open' ? t('开放空间') : encounter.innerPlan?.format === 'space' ? t('180 秒空间') : t('75 秒相遇')} · {t('无声')} · symbolic</p>
      </div>
      <div className="context-note">
        <p className="card-label">{t('不解释')}</p>
        <p>{t('空间不提供梦的字典，也不声称知道它“意味着什么”。')}</p>
      </div>
    </aside>
  }
  const voice = motif?.signals?.voice
  return <aside className="context-panel">
    <div className="context-heading"><span>{t('空间将收到的内容')}</span><span className="local-badge">{t('不上传')}</span></div>
    <ul className="check-list">
      {checkItem(t('身体位置'), Boolean(motif), motif ? localizedLabel(regions, motif.capture.region, lang) : t('先选择一个片段'))}
      {checkItem(t('感觉与强度'), Boolean(motif), motif ? `${localizedLabel(sensations, motif.capture.sensation, lang)} · ${motif.capture.intensity}/5` : undefined)}
      {checkItem(t('意象碎片'), Boolean(motif), motif ? `${motif.capture.fragments.length} ${t('块')}` : undefined)}
      {checkItem(t('可选声音摘要'), Boolean(voice), voice ? t('仅摘要，不含原始音频') : t('这次没有'))}
      {checkItem(t('关系瞬间'), false, t('不进入空间；保持独立'))}
    </ul>
    <button className="primary-button wide" disabled={!motif} onClick={onEnter}>{t('进入 75 秒空间')}</button>
    {motif && <button className="quiet-button wide" onClick={onDetail}>{t('打开片段详情')}</button>}
    <div className="context-section">
      <p className="card-label">{t('事件流')}</p>
      <p className="muted">{t('还没有活动。进入空间后，这里会显示当前会话。')}</p>
    </div>
    <div className="context-note">
      <p className="card-label">{t('下一步')}</p>
      <p>{motif ? t('进入空间，看看它如何变化；也可以回到片段日记继续记录。') : t('先从身体开始，选一个最明显的位置。')}</p>
    </div>
    <p className="context-privacy">{t('不解释、不诊断、默认不上传。所有片段与关系记录只在本机。')}</p>
  </aside>
}

type OpenState = Extract<StoreState, { kind: 'open' }>

const starting: StoreState = { kind: 'loading', reason: 'starting' }

export function DesktopShell() {
  const { t } = useLanguage()
  const [store] = useState(() => typeof window === 'undefined' ? null : createLocalStore())
  const state = useSyncExternalStore(store?.subscribe ?? (() => () => {}), store?.getState ?? (() => starting))
  const [autoLockMs, setAutoLockMs] = useState(() => typeof window === 'undefined' ? 0 : loadAutoLockMs(window.localStorage))
  const [host, setHost] = useState<HostInfo | null>(null)
  const [db, setDb] = useState<DbStatus | null>(null)
  const [cleared, setCleared] = useState<ClearResult | null>(null)

  useEffect(() => { void store?.load() }, [store])
  useEffect(() => {
    void (async () => {
      const info = await getHostInfo()
      setHost(info)
      if (info) setDb(await getDbStatus())
    })()
  }, [])

  const unlocked = state.kind === 'open' && state.mode === 'vault'
  useEffect(() => {
    if (unlocked && store) return watchIdle(autoLockMs, () => void store.lock())
  }, [autoLockMs, store, unlocked])

  if (!store) return null
  const updateAutoLock = (value: number) => {
    try { window.localStorage.setItem(autoLockStorageKey, String(value)) } catch { /* applies until the next start */ }
    setAutoLockMs(value)
  }
  const clear = () => {
    setCleared(null)
    void store.clear().then(setCleared)
  }
  const loading = <div className="store-loading" role="status"><p>{state.kind === 'loading' && state.reason === 'locking' ? t('正在保存并锁定…') : state.kind === 'loading' && state.reason === 'clearing' ? t('正在删除…') : t('正在读取本机数据…')}</p></div>

  return <>
    {cleared && <Suspense fallback={null}><ClearedNotice result={cleared} onClose={() => setCleared(null)} /></Suspense>}
    {state.kind === 'open'
      ? <Workspace store={store} state={state} host={host} db={db} autoLockMs={autoLockMs} onAutoLockChange={updateAutoLock} onClear={clear} />
      : state.kind === 'loading' ? loading
      : <Suspense fallback={loading}>{state.kind === 'locked'
        ? <LockScreen store={store} state={state} autoLockMs={autoLockMs} onClear={clear} />
        : <ProblemScreen store={store} state={state} onClear={clear} />}</Suspense>}
  </>
}

/** Mounted only while the records are readable. All record state comes from the store. */
function Workspace({ store, state, host, db, autoLockMs, onAutoLockChange, onClear }: { store: LocalStore; state: OpenState; host: HostInfo | null; db: DbStatus | null; autoLockMs: number; onAutoLockChange: (value: number) => void; onClear: () => void }) {
  const { lang, setLang, t } = useLanguage()
  const { theme, toggleTheme } = useTheme()
  const { motifs, relationships, field: fieldLayout, symbolicSessions, spaces } = state.snapshot
  const [view, setView] = useState<View>('field')
  const [fieldLens, setFieldLens] = useState<FieldLens>('juxtaposition')
  const [fieldRange, setFieldRange] = useState<FieldRange>('all')
  const [detailTab, setDetailTab] = useState<DetailTab>('overview')
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [encounter, setEncounter] = useState<Encounter | null>(null)
  const [replay, setReplay] = useState(0)
  const [textMode, setTextMode] = useState(false)
  const [search, setSearch] = useState('')

  const rangeDays = fieldRange === 'all' ? Infinity : fieldRange === '90d' ? 90 : 30
  const rangeStart = Number.isFinite(rangeDays) ? Date.now() - rangeDays * 86_400_000 : 0
  const visibleMotifs = rangeStart ? motifs.filter(motif => Date.parse(motif.createdAt) >= rangeStart) : motifs
  const visibleRelationships = rangeStart ? relationships.filter(entry => Date.parse(entry.createdAt) >= rangeStart) : relationships
  const selected = motifs.find(motif => motif.id === selectedId) ?? null
  const filtered = useMemo(() => motifs.filter(motif => !search.trim() || (motif.name || '未命名').includes(search.trim())), [motifs, search])

  const openNew = () => { setEncounter(null); setSelectedId(null); setView('new'); setDetailTab('overview') }
  const openMotif = (id: string) => { setSelectedId(id); setEncounter(null); setView('field'); setDetailTab('overview') }
  const recordAgency = (event: SymbolicAgencyEvent) => {
    setEncounter(current => current ? { ...current, durationSec: event.durationSec ?? current.durationSec, agency: [...(current.agency ?? []), event] } : current)
  }
  const recordEncounter = (visited: Encounter) => {
    const session = createSymbolicSession(visited)
    store.update(snapshot => ({ ...snapshot, symbolicSessions: [session, ...snapshot.symbolicSessions] }))
  }
  // Locking unmounts the workspace; a visit in progress is recorded as if the user had left.
  const openEncounter = useRef(encounter)
  openEncounter.current = encounter
  useEffect(() => () => { if (openEncounter.current) recordEncounter(openEncounter.current) }, [])

  const start = (next: Encounter) => {
    setEncounter(next)
    setView('space')
    const { capture } = next
    if (capture) store.update(snapshot => ({ ...snapshot, captures: addCaptureProvenance(snapshot.captures, capture) }))
  }
  const enterMotif = (id: string) => {
    const motif = motifs.find(entry => entry.id === id)
    if (!motif) return
    setSelectedId(motif.id)
    start(createInnerCaptureEncounter(motif.capture, motif.id, motif.symbolic))
  }
  const enterSelected = () => { if (selected) enterMotif(selected.id) }
  const backFromSpace = () => {
    if (encounter) recordEncounter(encounter)
    setEncounter(null)
    setView(selected ? 'field' : 'new')
  }
  const addRevisit = (sourceId: string, input: RevisitInput, visited?: Encounter) => {
    const entry = createRevisit(store.current().motifs, sourceId, input)
    const accepted = store.update(snapshot => ({
      ...snapshot,
      motifs: [entry, ...snapshot.motifs],
      field: attachFieldNode(snapshot.field, fieldNodeKey('motif', sourceId), fieldNodeKey('motif', entry.id)),
      symbolicSessions: visited ? [createSymbolicSession({ ...visited, motifId: entry.id }), ...snapshot.symbolicSessions] : snapshot.symbolicSessions,
    }))
    if (accepted) setSelectedId(entry.id)
    return accepted
  }
  const saveSpaceRevision = () => {
    if (!encounter?.motifId || !encounter.innerPlan || !motifs.some(entry => entry.id === encounter.motifId)) return
    const plan = encounter.innerPlan
    const symbolic = symbolicFromSpaceChanges({ format: plan.format, motifs: plan.motifs, figure: plan.figure }, encounter.agency ?? [])
    if (!addRevisit(encounter.motifId, { symbolic, note: t('从空间保存的调整') }, encounter)) return
    setEncounter(null)
    setView('continuity')
  }
  const remember = (capture: Parameters<typeof createMotif>[0]['capture'], name: string, signals?: Parameters<typeof createMotif>[0]['signals']) => {
    const plan = innerPlanFromCapture(capture)
    const entry = createMotif({ capture, name, signals, symbolic: { format: plan.format, motifs: plan.motifs, figure: plan.figure } })
    if (store.update(snapshot => ({ ...snapshot, motifs: [entry, ...snapshot.motifs] }))) setSelectedId(entry.id)
  }
  const remove = (id: string) => {
    store.update(snapshot => ({ ...snapshot, motifs: snapshot.motifs.filter(motif => motif.id !== id), field: removeFieldNode(snapshot.field, fieldNodeKey('motif', id)) }))
  }
  const addRelationship = (input: RelationshipInput) => {
    const entry = createRelationshipTrigger(input)
    store.update(snapshot => ({ ...snapshot, relationships: [entry, ...snapshot.relationships] }))
  }
  const revisitRelationship = (sourceId: string, input: RelationshipRevisitInput) => {
    const entry = createRelationshipRevisit(store.current().relationships, sourceId, input)
    store.update(snapshot => ({
      ...snapshot,
      relationships: [entry, ...snapshot.relationships],
      field: attachFieldNode(snapshot.field, fieldNodeKey('relationship', sourceId), fieldNodeKey('relationship', entry.id)),
    }))
  }
  const removeRelationship = (id: string) => {
    store.update(snapshot => ({ ...snapshot, relationships: snapshot.relationships.filter(entry => entry.id !== id), field: removeFieldNode(snapshot.field, fieldNodeKey('relationship', id)) }))
  }
  const updateSpaces = (spaces: ExperienceSpaceV2[]) => store.update(snapshot => ({ ...snapshot, spaces }))
    ? store.save().then(() => true, () => false /* a notice gives the reason */)
    : Promise.resolve(false)
  const updateFieldLayout = (change: (layout: FieldLayout) => FieldLayout) => {
    store.update(snapshot => ({ ...snapshot, field: change(snapshot.field) }))
  }
  const recordSignalSession = (session: SignalSession) => {
    store.update(snapshot => ({ ...snapshot, signals: [session, ...snapshot.signals] }))
  }
  const retractSignalSession = (id: string) => {
    store.update(snapshot => ({ ...snapshot, signals: removeSignalSession(snapshot.signals, id) }))
  }
  const retractCapture = (captureId: string) => {
    store.update(snapshot => ({ ...snapshot, captures: removeCaptureProvenance(snapshot.captures, captureId) }))
  }
  const retractSymbolicSession = (id: string) => {
    store.update(snapshot => ({ ...snapshot, symbolicSessions: removeSymbolicSession(snapshot.symbolicSessions, id) }))
  }

  const loadDemo = () => {
    const demoMotifs = [
      createMotif({ name: lang === 'en' ? 'Demo · door in the chest' : '示例 · 胸口的旧门', capture: { region: 'chest', sensation: 'pressure', intensity: 4, breath: 'held', fragments: ['wet-corridor', 'dusk-stairs'] } }),
      createMotif({ name: lang === 'en' ? 'Demo · empty platform' : '示例 · 空站台', capture: { region: 'stomach', sensation: 'hollowness', intensity: 3, breath: 'shallow', fragments: ['empty-platform'] } }),
    ]
    const demoRelationship = createRelationshipTrigger({ role: lang === 'en' ? 'Someone busy' : '一个总在忙的人', situation: lang === 'en' ? 'No reply for days' : '很久没有回复', cue: lang === 'en' ? 'The screen goes dark' : '屏幕暗下去', region: 'chest', sensation: 'tightness', intensity: 3, breath: 'shallow', response: 'freeze' })
    const layout = { ...emptyFieldLayout(), positions: {
      [fieldNodeKey('motif', demoMotifs[0].id)]: { x: 0.34, y: 0.38 },
      [fieldNodeKey('motif', demoMotifs[1].id)]: { x: 0.68, y: 0.68 },
      [fieldNodeKey('relationship', demoRelationship.id)]: { x: 0.46, y: 0.7 },
    } }
    const linked = addFieldLink(addFieldLink(layout, fieldNodeKey('motif', demoMotifs[0].id), fieldNodeKey('motif', demoMotifs[1].id)), fieldNodeKey('motif', demoMotifs[1].id), fieldNodeKey('relationship', demoRelationship.id))
    if (snapshotHasData(store.current())) return
    store.update(snapshot => ({ ...snapshot, motifs: demoMotifs, relationships: [demoRelationship], field: linked }))
    setSelectedId(demoMotifs[0].id)
    setFieldLens('relations')
  }

  const { leftovers, unimported, remnants } = state.residue
  const hasResidue = leftovers.length + unimported.length > 0 || remnants !== 'none' || state.webTraces
  const hasNotice = state.save.kind === 'failed' || state.rejected !== null || state.missed || hasResidue || state.snapshot.quarantine.length > 0
  const navView = view === 'motif' || view === 'space' ? 'field' : view === 'research' ? 'settings' : view

  const topTabs = view === 'field'
    ? (['juxtaposition', 'body', 'imagery', 'relations'] as FieldLens[]).map(lens => ({ id: lens, label: t(lens === 'juxtaposition' ? '并置' : lens === 'body' ? '身体' : lens === 'imagery' ? '意象' : '关系'), active: fieldLens === lens, onClick: () => setFieldLens(lens) }))
    : view === 'new'
    ? [
        { id: 'somatic', label: t('从身体开始'), active: !textMode, onClick: () => setTextMode(false) },
        { id: 'text', label: t('用文字'), active: textMode, onClick: () => setTextMode(true) },
      ]
    : view === 'motif' && selected
      ? ([['overview', t('总览')], ['body', t('身体')], ['imagery', t('意象')], ['relationship', t('关系')]] as Array<[DetailTab, string]>).map(([id, label]) => ({ id, label, active: detailTab === id, onClick: () => setDetailTab(id) }))
      : []

  return <div className="desktop-shell">
    <div className="shell-body">
      <aside className="sidebar">
        <div className="sidebar-top" data-tauri-drag-region>
          {!isTauriRuntime() && <div className="traffic-lights" aria-hidden="true"><span /><span /><span /></div>}
          <div className="sidebar-brand">Tacitweave</div>
          <label className="search-box"><span>⌕</span><input value={search} onChange={event => setSearch(event.target.value)} placeholder={t('搜索片段')} /></label>
          <button className="new-button" onClick={openNew}><span>＋</span> {t('新建内在片段')}</button>
        </div>
        <nav className="sidebar-nav">
          {navItems.map(item => <button key={item.id} className={navView === item.id ? 'active' : ''} onClick={() => { if (item.id === 'new') openNew(); else { setEncounter(null); setView(item.id) } }}>
            <span className="nav-icon">{item.icon}</span>{t(item.label)}
          </button>)}
        </nav>
        <div className="sidebar-recent">
          <p className="section-label">{t('最近片段')}</p>
          {filtered.length === 0
            ? <p className="empty-copy">{t('还没有片段。从身体开始，留下第一个名字。')}</p>
            : filtered.map(motif => <button key={motif.id} className={`recent-item ${selectedId === motif.id && view === 'motif' ? 'active' : ''}`} onClick={() => openMotif(motif.id)}>
              <span className="recent-title">{motif.name || t('未命名')}</span>
              <span className="recent-meta">{dateLabel(motif.createdAt, lang)} · {localizedLabel(regions, motif.capture.region, lang)}</span>
            </button>)}
        </div>
        <div className="sidebar-footer">
          <span className={`host-dot ${host ? 'native' : ''}`} />
          <div><strong>{hostLabel(host, db, lang)}</strong><small>{host ? t('文件与 SQLite 位于 app data，文件 API 仅限该目录') : t('数据只存于浏览器 localStorage')}</small></div>
        </div>
      </aside>

      <main className="workspace">
        <div className="workspace-topbar" data-tauri-drag-region>
          <div className="workspace-tabs" {...(topTabs.length ? { role: 'tablist' } : {})}>
            {topTabs.length
              ? topTabs.map(tab => <button key={tab.id} role="tab" aria-selected={tab.active} className={tab.active ? 'active' : ''} onClick={tab.onClick}>{tab.label}</button>)
              : <span className="top-label">{view === 'space' ? (encounter?.innerPlan?.format === 'space' || encounter?.innerPlan?.format === 'open' ? t('空间') : t('相遇')) : view === 'research' ? t('研究工具') : t(navItems.find(item => item.id === navView)?.label ?? '')}</span>}
          </div>
          <div className="ui-controls">
            {state.mode === 'vault' && <button className="ui-toggle" onClick={() => void store.lock()} aria-label={t('立即锁定')} title={t('立即锁定')}>🔒</button>}
            <button className="ui-toggle" onClick={toggleTheme} aria-label={theme === 'dark' ? t('切换到浅色') : t('切换到深色')} title={theme === 'dark' ? t('切换到浅色') : t('切换到深色')}>{theme === 'dark' ? '☀' : '☾'}</button>
            <button className="lang-toggle" onClick={() => setLang(lang === 'en' ? 'zh' : 'en')}>{lang === 'en' ? '中文' : 'EN'}</button>
          </div>
          <span className="workspace-path">{view === 'space' ? t('内在景观') : view === 'motif' ? (selected?.name || t('未命名')) : t('本地研究原型')}</span>
        </div>
        {hasNotice && <Suspense fallback={null}><StorageNotices store={store} state={state} onSettings={() => setView('settings')} /></Suspense>}
        <div className="workspace-scroll">
          {view === 'space' && encounter
            ? <div className="scene-workspace">
              <div className="scene-toolbar"><button className="text-button" onClick={backFromSpace}>← {t('返回工作台')}</button>{encounter.motifId && <button type="button" className="quiet small" onClick={saveSpaceRevision}>{t('保存为新的进入')}</button>}<span>{encounter.innerPlan?.format === 'space' || encounter.innerPlan?.format === 'open' ? `${t('内在景观')} · ${t('空间')}` : `${t('内在景观')} · ${t('相遇')}`}</span><span className="local-badge">{t('无声 · 本地')}</span></div>
              <Suspense fallback={<div className="scene-placeholder" role="status">{t('正在打开场景…')}</div>}><SceneView encounter={encounter} replay={replay} onAgency={recordAgency} /></Suspense>
              <div className="scene-footer"><span>{t('不解释、不诊断；离开随时可用。')}</span><button className="quiet-button" onClick={() => setReplay(value => value + 1)}>{t('重新进入')}</button></div>
            </div>
            : <>
              {view === 'field' && <Suspense fallback={<div className="field-empty"><p>{t('正在加载场域…')}</p></div>}><FieldView motifs={visibleMotifs} relationships={visibleRelationships} hiddenByRange={motifs.length + relationships.length > 0} selectedId={selectedId} lens={fieldLens} range={fieldRange} layout={fieldLayout} onChange={updateFieldLayout} onSelect={openMotif} onNew={openNew} onDemo={snapshotHasData(state.snapshot) ? undefined : loadDemo} onRangeChange={setFieldRange} /></Suspense>}
              {(view === 'new' || view === 'motif') && <>
                {view === 'new' && <WorkspaceHeader eyebrow={t('内在工作台')} title={t('先感觉，不用急着命名。')} meta={t('从身体、意象与关系开始；不解释，也不替你下结论。')} action={<span className="status-pill">{t('本地研究原型')}</span>} />}
                {view === 'new' && (textMode
                  ? <div className="capture-wrap"><Suspense fallback={null}><InnerEntry onStart={start} /></Suspense></div>
                  : <div className="capture-wrap"><Suspense fallback={null}><SomaticEntry onStart={start} onRemember={remember} /></Suspense></div>)}
                {view === 'motif' && selected && <Suspense fallback={null}><MotifDetail motif={selected} tab={detailTab} setTab={setDetailTab} onEnter={enterSelected} onStart={start} /></Suspense>}
                {view === 'motif' && !selected && <div className="empty-state"><h2>{t('这个片段不在了')}</h2><p>{t('它可能已被删除。可以从左侧新建一个片段。')}</p><button className="primary-button" onClick={openNew}>{t('新建片段')}</button></div>}
              </>}
              {view === 'explore' && <>
                <Suspense fallback={<div className="field-empty"><p>{t('正在打开探索空间…')}</p></div>}><ExplorationView spaces={spaces} onChange={updateSpaces} /></Suspense>
              </>}
              {view === 'journal' && <>
                <WorkspaceHeader eyebrow={t('本机片段日记')} title={t('反复出现的东西，先放在一起。')} meta={t('不推断因果，只做并列、回看与导出。')} />
                <Suspense fallback={null}><MotifJournal entries={motifs} onRemove={remove} onClear={() => { store.update(snapshot => ({ ...snapshot, motifs: [], field: snapshot.motifs.reduce((layout, motif) => removeFieldNode(layout, fieldNodeKey('motif', motif.id)), snapshot.field) })) }} /></Suspense>
              </>}
              {view === 'continuity' && <>
                <Suspense fallback={null}><ContinuityView motifs={motifs} sessions={symbolicSessions} focusId={selectedId} onRevisit={addRevisit} onOpen={openMotif} onEnter={enterMotif} onNew={openNew} /></Suspense>
              </>}
              {view === 'relationship' && <>
                <WorkspaceHeader eyebrow={t('关系瞬间')} title={t('只画你自己的地图。')} meta={t('不推断对方，不做匹配，也不把关系变成评分。')} />
                <Suspense fallback={null}><RelationshipJournal entries={relationships} onAdd={addRelationship} onRevisit={revisitRelationship} onRemove={removeRelationship} onClear={() => { store.update(snapshot => ({ ...snapshot, relationships: [], field: snapshot.relationships.reduce((layout, entry) => removeFieldNode(layout, fieldNodeKey('relationship', entry.id)), snapshot.field) })) }} /></Suspense>
              </>}
              {view === 'research' && <>
                <WorkspaceHeader eyebrow={t('研究工具')} title={t('可选信号')} meta={t('模拟数据和设备桥接都明确标注；没有真实神经数据。')} action={<button type="button" className="quiet-button" onClick={() => setView('settings')}>← {t('返回设置')}</button>} />
                <Suspense fallback={null}><SignalSimulator onSession={recordSignalSession} onRetract={retractSignalSession} /></Suspense>
                <Suspense fallback={null}><DeviceSignalPanel onSession={recordSignalSession} onRetract={retractSignalSession} /></Suspense>
              </>}
              {view === 'settings' && <>
                <WorkspaceHeader eyebrow={t('本机与设置')} title={t('数据留在本机。')} meta={host ? `${host.platform} · ${host.app_data_dir}` : t('浏览器预览：数据在 localStorage')} />
                <div className="paper-card host-card">
                  <p className="card-label">{t('宿主')}</p>
                  <p>{host ? `Tauri 2 · ${host.platform} · ${t('文件 API')} ${host.sandbox}` : t('Web 预览 · 没有 Tauri 宿主')}</p>
                  <p className="muted">{host ? `SQLite: ${host.database_path}${db ? ` · schema v${db.schema_version}` : ''}` : t('启动 Tauri 外壳后，文件与数据库句柄由 Rust 宿主管理。')}</p>
                </div>
                <div className="paper-card host-card">
                  <p className="card-label">{t('研究工具')}</p>
                  <p className="muted">{t('可选信号与设备桥接；研究导出在本机数据中。')}</p>
                  <div className="actions"><button type="button" className="quiet" onClick={() => setView('research')}>{t('打开研究工具')}</button></div>
                </div>
                <div className="paper-card host-card">
                  <p className="card-label">{t('源码')}</p>
                  <p className="muted">{t('运行版本的源代码。')}</p>
                  <p className="muted">{t('许可')}：{t('GNU Affero 通用公共许可证第 3 版或更高版本')}</p>
                  <div className="actions"><a className="quiet" href={sourceUrl} target="_blank" rel="noreferrer">{t('查看源码')}</a></div>
                </div>
                <Suspense fallback={null}><UpdatePanel hostVersion={host?.app_version ?? null} /></Suspense>
                <Suspense fallback={null}><AppLockSettings store={store} state={state} autoLockMs={autoLockMs} onAutoLockChange={onAutoLockChange} /></Suspense>
                <Suspense fallback={null}><LocalDataPanel snapshot={state.snapshot} onImport={next => store.replace(completeSnapshot(next))} onClear={onClear} onRetractSignal={retractSignalSession} onRetractCapture={retractCapture} onRetractSymbolic={retractSymbolicSession} /></Suspense>
              </>}
            </>}
        </div>
        {view !== 'space' && view !== 'settings' && view !== 'research' && <Suspense fallback={null}><TimelineRail motifs={visibleMotifs} relationships={visibleRelationships} onSelect={openMotif} /></Suspense>}
      </main>

      {view === 'explore'
        ? <aside className="context-panel">
          <div className="context-heading"><span>{t('探索空间')}</span><span className="local-badge">{t('本地')}</span></div>
          <p className="context-lead">{t('对象、位置和距离都由你改变；系统不解释它们的含义。')}</p>
          <div className="context-note"><p className="card-label">{t('边界')}</p><p>{t('这里只记录你做的操作，不推断心理意义。')}</p></div>
        </aside>
        : view === 'settings' || view === 'research'
        ? <aside className="context-panel">
          <div className="context-heading"><span>{t(view === 'research' ? '研究工具' : '本机设置')}</span><span className="local-badge">{t('本地')}</span></div>
          <p className="context-lead">{view === 'research' ? t('可选信号与设备桥接是研究工具，不会进入象征空间。') : t('数据、应用锁与研究工具都在这里；所有记录默认留在本机。')}</p>
          <div className="paper-card context-note"><p className="card-label">{t('下一步')}</p><p>{view === 'research' ? t('模拟信号或连接设备；数据仍只留在本机。') : t('需要可选信号时，打开研究工具。')}</p></div>
        </aside>
        : <ContextPanel motif={selected} encounter={encounter} onEnter={enterSelected} onBack={backFromSpace} onDetail={() => setView('motif')} />}
    </div>
  </div>

}
