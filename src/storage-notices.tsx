// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useAsk } from './dialogs'
import { useLanguage } from './i18n'
import type { LocalStore, StoreState } from './local-store'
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
  return <>
    {failure && <div className="storage-notice failed" role="alert">
      <p>{t('最近的修改没有保存，目前只在内存中。')} {t(text)} {detail && <code>{detail}</code>}</p>
      {failure.code === 'quota_old_copy' ? null : outdated
        ? <button type="button" className="quiet small" onClick={() => void reload()}>{t('重新读取')}</button>
        : <button type="button" className="quiet small" onClick={() => void store.save().catch(() => { /* the notice stays */ })}>{t('重试保存')}</button>}
      <button type="button" className="quiet small" onClick={onSettings}>{t('去设置导出')}</button>
    </div>}
    {state.rejected && <div className="storage-notice failed" role="alert"><p>{t('一条修改的格式无效，没有接受。')} <code>{state.rejected}</code></p></div>}
    {state.leftovers.length > 0 && <div className="storage-notice" role="alert"><p>{t('加密已生效，但这些旧的未加密副本没能删除，请手动删除：')} <code>{state.leftovers.join(' · ')}</code></p></div>}
    {state.unimported.length > 0 && <div className="storage-notice" role="alert"><p>{t('发现旧版本留下的数据，内容没有导入，或无法与当前数据核对。应用不会自动删除它们，它们也没有被加密。请自行检查：')} <code>{state.unimported.join(' · ')}</code></p></div>}
    {state.snapshot.quarantine.length > 0 && <div className="storage-notice" role="status">
      <p>{state.snapshot.quarantine.length} {t('条内容无法识别，已原样单独保留，不会丢弃。')}</p>
      <button type="button" className="quiet small" onClick={onSettings}>{t('查看')}</button>
    </div>}
    {dialog}
  </>
}
