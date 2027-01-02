// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useAsk } from './dialogs'
import { useLanguage } from './i18n'
import type { ClearResult, LocalStore, StoreState } from './local-store'
import { describeError } from './store-messages'

/** What storage has to say while the workspace is open. */
export function StorageNotices({ store, state, onSettings }: { store: LocalStore; state: Extract<StoreState, { kind: 'open' }>; onSettings: () => void }) {
  const { t } = useLanguage()
  const { ask, dialog } = useAsk()
  const failure = state.save.kind === 'failed' ? state.save.error : null
  const outdated = failure !== null && ['generation_conflict', 'revision_rollback', 'state_conflict', 'vault_present'].includes(failure.code)
  const reload = async () => {
    if (await ask({ title: t('放弃没有保存的修改？'), body: <p>{t('重新读取会丢弃这个窗口里没有保存的修改。需要保留时，请先在设置中导出。')}</p>, confirm: t('放弃并重新读取'), danger: true })) await store.load()
  }
  const { text, detail } = describeError(failure ?? 'none')
  const { leftovers, unimported, remnants } = state.residue
  return <>
    {failure && <div className="storage-notice failed" role="alert">
      <p>{t('最近的修改没有保存，目前只在内存中。')} {t(text)} {detail && <code>{detail}</code>}</p>
      {failure.code === 'quota_old_copy' ? null : outdated
        ? <button type="button" className="quiet small" onClick={() => void reload()}>{t('重新读取')}</button>
        : <button type="button" className="quiet small" onClick={() => void store.save().catch(() => { /* the notice stays */ })}>{t('重试保存')}</button>}
      <button type="button" className="quiet small" onClick={onSettings}>{t('去设置导出')}</button>
    </div>}
    {state.rejected && <div className="storage-notice failed" role="alert"><p>{t('一条修改的格式无效，没有接受。')} <code>{state.rejected}</code></p></div>}
    {state.missed && <div className="storage-notice failed" role="alert"><p>{t('另一个窗口改动了存储，这里刚结束的一条记录没有保存。')}</p></div>}
    {/* Only paths of old copies whose records the host compared. */}
    {leftovers.length > 0 && <div className="storage-notice" role="alert"><p>{t('这些旧位置没有加密，应用没能自动删除。其中的记录已经与当前数据核对过。请先确认里面没有别的文件，再手动删除：')} <code>{leftovers.join(' · ')}</code></p></div>}
    {remnants === 'traces' && state.mode === 'vault' && <div className="storage-notice" role="status"><p>{t('加密已生效。但数据库文件里可能还留有旧明文的残片，这次没能清理；应用会在下次保存或启动时重试。这个文件保存着你的当前数据，请不要删除它。')}</p></div>}
    {state.webTraces && state.mode === 'vault' && <div className="storage-notice" role="status"><p>{t('加密已生效。但旧版本的记录从浏览器存储中删除后，文件里可能还留有残片；应用正在清除它们，没有成功时会在下次启动时重试。')}</p></div>}
    {unimported.length > 0 && <div className="storage-notice" role="alert"><p>{t('发现旧版本留下的数据，内容没有导入，或无法与当前数据核对。应用不会自动删除它们，它们也没有被加密。里面可能有当前数据中没有的记录，请先检查。确认不需要后，可以按路径手动删除；“删除全部本机数据”也会删除它们，但会同时删除当前数据：')} <code>{unimported.join(' · ')}</code></p></div>}
    {state.snapshot.quarantine.length > 0 && <div className="storage-notice" role="status">
      <p>{state.snapshot.quarantine.length} {t('条内容无法识别，已原样单独保留，不会丢弃。')}</p>
      <button type="button" className="quiet small" onClick={onSettings}>{t('查看')}</button>
    </div>}
    {dialog}
  </>
}

/** The outcome of "delete everything". It never names the current database: what is in it may be the only copy. */
export function ClearedNotice({ result: { leftovers, remnants, webTraces }, onClose }: { result: ClearResult; onClose: () => void }) {
  const { t } = useLanguage()
  const failed = leftovers.length > 0 || remnants !== 'none' || webTraces === true
  return <div className={`storage-notice global ${failed ? 'failed' : ''}`} role={failed ? 'alert' : 'status'}>
    <div>
      {!failed && <p>{t('已删除全部本机数据')}</p>}
      {remnants === 'records' && <p>{t('当前数据没有删除，记录仍在。请关闭应用的其他窗口，然后再删除一次。')}</p>}
      {remnants === 'linked' && <p>{t('当前数据没有删除：数据库是一个链接，应用不会删除它指向的文件。需要删除时，请退出应用，自行处理这个链接和它指向的文件。')}</p>}
      {remnants === 'traces' && <p>{t('记录已删除，但数据库文件里可能还留有残片。应用会在下次启动时重试清理。')}</p>}
      {webTraces && <p>{t('旧版本的记录已从浏览器存储中删除，但文件里可能还留有残片。应用会在下次启动时重试清理。')}</p>}
      {leftovers.length > 0 && <p>{t('没有完全删除。这些位置仍有数据：')} <code>{leftovers.join(' · ')}</code></p>}
    </div>
    <button type="button" className="quiet small" onClick={onClose}>{t('关闭')}</button>
  </div>
}
