// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useRef, useState, type ReactNode } from 'react'
import { completeSnapshot, datasetToSnapshot, localDatasetFromSnapshot, maxImportBytes, parseImportJson, snapshotHasData, type FullSnapshot, type LocalSnapshot } from './local-dataset'
import { exportLocalTimeline } from './local-timeline'
import { useLanguage } from './i18n'
import { decryptBackup, encryptBackup, isEncryptedBackup } from './secure-backup'
import { openRawPart, rawStateParts, type RawPart } from './raw-state'
import { datasetToLsm0Sessions } from './lsm0-dataset'
import { oldPlaces, OldPlacesWarning } from './app-lock-view'
import { ErrorLine, useAsk } from './dialogs'
import { exportFile } from './export-file'
import { StoreError } from './store-error'

/** `note` tells what the user should know about the file before it replaces the records. */
interface Incoming { snapshot: LocalSnapshot; note?: ReactNode }

const counts = (input: LocalSnapshot) => {
  const snapshot = completeSnapshot(input)
  return [
    ['片段', snapshot.motifs.length], ['关系瞬间', snapshot.relationships.length], ['探索空间', snapshot.spaces.length],
    ['象征空间会话', snapshot.symbolicSessions.length], ['信号会话', snapshot.signals.length], ['记录出处', snapshot.captures.length],
    ['无法识别的内容', snapshot.quarantine.length + Object.keys(snapshot.extras).length],
  ] as const
}

export function LocalDataPanel({ snapshot, onImport, onClear, onRetractSignal, onRetractCapture, onRetractSymbolic }: { snapshot: FullSnapshot; onImport: (snapshot: LocalSnapshot) => Promise<void>; onClear: () => void; onRetractSignal: (id: string) => void; onRetractCapture: (captureId: string) => void; onRetractSymbolic: (id: string) => void }) {
  const { t } = useLanguage()
  const { ask, dialog } = useAsk()
  const input = useRef<HTMLInputElement>(null)
  const [status, setStatus] = useState('')
  const [error, setError] = useState<unknown>(null)

  const save = async (name: string, contents: string, note = '') => {
    setError(null)
    try {
      const path = await exportFile(name, contents)
      setStatus([path ? `${t('已导出到')} ${path}` : t('已开始下载。'), note].filter(Boolean).join(' '))
    } catch (cause) { setStatus(''); setError(cause) }
  }
  const exportAll = () => save('tacitweave-local-dataset.json', JSON.stringify(localDatasetFromSnapshot(snapshot), null, 2), t('这个文件没有加密，任何拿到它的人都能读。'))
  const exportEncrypted = async () => {
    const result = await ask({
      title: t('导出加密备份'),
      body: <p>{t('备份单独使用一个口令。它没有恢复密钥，口令丢失后备份无法打开。')}</p>,
      fields: [
        { name: 'passphrase', label: t('备份口令（至少 15 个字符）'), password: true, autoComplete: 'new-password' },
        { name: 'repeat', label: t('再次输入备份口令'), password: true, autoComplete: 'new-password' },
      ],
      confirm: t('加密并导出'),
      busy: t('正在加密…'),
      run: async values => {
        if (values.passphrase !== values.repeat) throw new StoreError('mismatch')
        return encryptBackup(localDatasetFromSnapshot(snapshot), values.passphrase)
      },
    })
    if (result) await save('tacitweave-encrypted-backup.json', result.value!, t('已生成加密备份；口令无法找回。'))
  }
  const exportTimeline = () => save('tacitweave-local-timeline.json', exportLocalTimeline(localDatasetFromSnapshot(snapshot)))
  const exportLsm0 = async () => {
    const result = await ask({
      title: t('导出 LSM-0 会话'),
      fields: [{ name: 'participant', label: t('匿名参与者编号（例如 P01）') }],
      confirm: t('导出'),
      run: async values => datasetToLsm0Sessions(localDatasetFromSnapshot(snapshot), values.participant),
    })
    if (result) await save('tacitweave-lsm0-sessions.json', JSON.stringify(result.value!.records, null, 2), `${t('已导出 LSM-0 会话')} ${result.value!.records.length} · ${t('警告')} ${result.value!.warnings.length}`)
  }

  const readRawState = async (parts: RawPart[]): Promise<Incoming | null> => {
    if (!parts.length) throw new StoreError('no_records')
    const label = ({ place, form, newest, join }: RawPart) => `${place === 'unsaved' ? t(join ? '当前存储，加上锁定时没能写入的记录（最新）' : newest ? '锁定时没能写入的修改（最新）' : '锁定时没能写入的修改（可能缺少其他副本里的记录）') : place === 'main' ? t('当前存储') : t('浏览器里的旧副本')} · ${form === 'plain' ? t('未加密') : join?.unverified ? t('当前存储未加密、未经验证；只有加入的记录已加密') : t('已加密')}`
    const choice = parts.length === 1 ? { value: parts[0] } : await ask({
      title: t('这个文件里有几份数据'),
      fields: [{ name: 'part', label: t('打开哪一份'), options: parts.map((part, index) => ({ value: String(index), label: label(part) })) }],
      confirm: t('打开'),
      run: async values => parts[Number(values.part)],
    })
    const part = choice?.value
    if (!part) return null
    if (part.form === 'plain') return openRawPart(part, '')
    const result = await ask({
      title: t('打开导出的原始数据'),
      body: <>
        <p>{label(part)}</p>
        {part.join?.unverified && <p>{t('这个文件里的当前存储没有加密。口令只能证明加入的记录可信；其余记录可能被拿到过文件的人改动，应用无法发现。')}</p>}
      </>,
      fields: [{ name: 'secret', label: part.form === 'legacy' ? t('原来的 PIN') : t('导出时的口令或恢复密钥'), password: true }],
      confirm: t('打开'),
      busy: t('正在解密…'),
      run: values => openRawPart(part, values.secret),
    })
    if (!result) return null
    const { snapshot, missing } = result.value!
    if (!part.join) return { snapshot }
    return {
      snapshot,
      note: <>
        {part.join.unverified && <p>{t('除加入的记录外，这些内容来自未加密的当前存储，未经验证。')}</p>}
        <p>{t('用口令打开的加密记录中，不在结果里的条数：')}{missing}{missing > 0 && <>{t('。它们可能已在另一个窗口中改过或删除，也可能是文件被人改动。需要时，可用不依赖应用的恢复工具单独打开这一份。')}</>}</p>
      </>,
    }
  }
  const readFile = async (file: File): Promise<Incoming | null> => {
    if (file.size > maxImportBytes) throw new StoreError('too_large')
    const parsed = parseImportJson(await file.text())
    const parts = await rawStateParts(parsed)
    if (parts) return readRawState(parts)
    if (!isEncryptedBackup(parsed)) return { snapshot: datasetToSnapshot(parsed) }
    const result = await ask({
      title: t('打开加密备份'),
      fields: [{ name: 'passphrase', label: t('备份口令'), password: true }],
      confirm: t('打开'),
      busy: t('正在解密…'),
      run: values => decryptBackup(parsed, values.passphrase),
    })
    return result && { snapshot: result.value! }
  }
  const importFile = async (file: File | undefined) => {
    if (input.current) input.current.value = ''
    if (!file) return
    setStatus('')
    setError(null)
    let read: Incoming | null
    try { read = await readFile(file) } catch (cause) {
      if (cause instanceof StoreError) setError(cause)
      else setStatus(t('导入失败：需要 tacitweave 导出的 local-dataset-v1/v2、加密备份或原始数据 JSON。现有数据没有改动。'))
      return
    }
    if (!read) return
    const { snapshot: next, note } = read
    const incoming = counts(next)
    const confirmed = await ask({
      title: t('用这个文件替换本机数据？'),
      body: <>
        <table className="import-preview">
          <thead><tr><th scope="col">{t('内容')}</th><th scope="col">{t('现在')}</th><th scope="col">{t('文件中')}</th></tr></thead>
          <tbody>{counts(snapshot).map(([label, count], index) => <tr key={label}><th scope="row">{t(label)}</th><td>{count}</td><td>{incoming[index][1]}</td></tr>)}</tbody>
        </table>
        {note}
        {snapshotHasData(snapshot) && <p>{t('现有数据会被全部替换，不会合并，也不能撤销。需要保留时请先取消并导出。')}</p>}
      </>,
      confirm: t('替换'),
      danger: snapshotHasData(snapshot),
      run: () => onImport(next),
    })
    if (confirmed) setStatus(`${t('已导入')} ${next.motifs.length} ${t('个片段')}、${next.relationships.length} ${t('条关系瞬间')}。`)
  }
  const clear = async () => {
    const places = await oldPlaces()
    if (await ask({ title: t('删除本机全部数据？此操作不可撤销。'), body: <><p>{t('包括已加密的数据和旧副本。“下载”文件夹中的导出文件和系统备份不受影响；固态硬盘上的残留无法保证清除。')}</p><OldPlacesWarning places={places} /></>, confirm: t('确认删除'), danger: true })) onClear()
  }
  const unreadable = snapshot.quarantine.length

  return <section className="local-data-panel" aria-labelledby="local-data-title">
    <h2 id="local-data-title">{t('本机数据')}</h2>
    <p className="note">{t('片段、关系瞬间与可选声音摘要都保存在本机；不会上传。可以整体导出、导入或删除。')}</p>
    <p className="note">{t('记录出处')}：{snapshot.captures.length} · {t('信号会话')}：{snapshot.signals.length}</p>
    {unreadable > 0 && <div className="quarantine-note">
      <p className="note">{unreadable} {t('条内容无法识别，已原样单独保留，不会丢弃。整体导出也包含它们。')}</p>
      <button type="button" className="quiet small" onClick={() => void save('tacitweave-unreadable-entries.json', JSON.stringify(snapshot.quarantine, null, 2))}>{t('导出这些内容')}</button>
    </div>}
    {snapshot.symbolicSessions.length > 0 && <div className="signal-session-list">
      <h3>{t('象征空间会话')}</h3>
      {snapshot.symbolicSessions.slice(0, 5).map(session => <div className="signal-session-row" key={session.id}>
        <span>{new Date(session.createdAt).toLocaleString()} · {session.format} · {session.agency.length} {t('次选择')}{session.leftEarly ? ` · ${t('提前离开')}` : ''}</span>
        <button type="button" className="quiet small" onClick={() => onRetractSymbolic(session.id)}>{t('撤回')}</button>
      </div>)}
    </div>}
    {snapshot.captures.length > 0 && <div className="capture-list">
      <h3>{t('记录出处')}</h3>
      {snapshot.captures.slice(0, 5).map(capture => <div className="signal-session-row" key={capture.captureId}>
        <span>{new Date(capture.createdAt).toLocaleString()} · {capture.rendererKind} · {t('记录的指纹（未核对）')} {capture.sha256.slice(0, 12)}…</span>
        <button type="button" className="quiet small" onClick={() => onRetractCapture(capture.captureId)}>{t('撤回')}</button>
      </div>)}
    </div>}
    {snapshot.signals.length > 0 && <div className="signal-session-list">
      <h3>{t('信号摘要')}</h3>
      {snapshot.signals.slice(0, 5).map(session => <div className="signal-session-row" key={session.id}>
        <span>{new Date(session.createdAt).toLocaleString()} · {session.sourceIds.join(', ') || t('本机')} · {session.summary.sampleCount} {t('样本')}{session.summary.quality ? ` · ${t('最大间隔')} ${session.summary.quality.maxGapMs ?? '—'} ms` : ''}</span>
        <button type="button" className="quiet small" onClick={() => onRetractSignal(session.id)}>{t('撤回')}</button>
      </div>)}
    </div>}
    <div className="actions">
      <button type="button" className="quiet" onClick={() => void exportAll()}>{t('导出全部本机数据')}</button>
      <button type="button" className="quiet" onClick={() => void exportEncrypted()}>{t('导出加密备份')}</button>
      <button type="button" className="quiet" onClick={() => void exportTimeline()}>{t('导出本机时间轴')}</button>
      <button type="button" className="quiet" onClick={() => void exportLsm0()}>{t('导出 LSM-0 会话')}</button>
      <button type="button" className="quiet" onClick={() => input.current?.click()}>{t('导入本机数据')}</button>
      <button type="button" className="quiet" onClick={() => void clear()}>{t('删除全部本机数据')}</button>
      <input ref={input} type="file" accept="application/json,.json" hidden onChange={event => void importFile(event.target.files?.[0])} />
    </div>
    <p className="note">{t('除“加密备份”外，导出的文件都没有加密。')}</p>
    {status && <p className="note" role="status">{status}</p>}
    <ErrorLine error={error} />
    {dialog}
  </section>
}
