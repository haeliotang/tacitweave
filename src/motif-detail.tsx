// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useState } from 'react'
import type { Encounter } from './encounter'
import { useLanguage } from './i18n'
import type { MotifEntry } from './motif-journal'
import { dateLabel, localizedLabel, WorkspaceHeader } from './shell-parts'
import { breaths, fragments, regions, sensations } from './somatic'
import { SpaceComposer } from './space-composer'

export type DetailTab = 'overview' | 'body' | 'imagery' | 'relationship'

export function MotifDetail({ motif, tab, setTab, onEnter, onStart }: { motif: MotifEntry; tab: DetailTab; setTab: (tab: DetailTab) => void; onEnter: () => void; onStart: (encounter: Encounter) => void }) {
  const { lang, t } = useLanguage()
  const [composing, setComposing] = useState(false)
  const voice = motif.signals?.voice
  return <>
    <WorkspaceHeader
      eyebrow={t('片段')}
      title={motif.name || t('未命名')}
      meta={`${dateLabel(motif.createdAt, lang)} · ${t('本机保存')} · ${motif.capture.fragments.length} ${t('块意象')}`}
      action={<div className="actions"><button className="primary-button" onClick={onEnter}>{t('进入空间')}</button><button className="quiet" onClick={() => setComposing(value => !value)}>{composing ? t('关闭自定义') : t('自定义空间')}</button></div>}
    />
    {composing && <SpaceComposer capture={motif.capture} motifId={motif.id} initial={motif.symbolic} onStart={onStart} onCancel={() => setComposing(false)} />}
    {tab === 'overview' && <div className="detail-grid">
      <section className="paper-card span-2">
        <p className="card-label">{t('身体线索')}</p>
        <h2>{localizedLabel(regions, motif.capture.region, lang)} · {localizedLabel(sensations, motif.capture.sensation, lang)}</h2>
        <p className="muted">{t('强度')} {motif.capture.intensity}/5 · {localizedLabel(breaths, motif.capture.breath, lang)} {t('呼吸')}</p>
      </section>
      <section className="paper-card">
        <p className="card-label">{t('意象碎片')}</p>
        <p>{motif.capture.fragments.map(id => { const fragment = fragments.find(item => item.id === id); return fragment ? fragment[lang === 'en' ? 'labelEn' : 'label'] : id }).join(' / ')}</p>
      </section>
      <section className="paper-card">
        <p className="card-label">{t('可选声音摘要')}</p>
        <p>{voice ? `${t('音量均值')} ${voice.rmsMean.toFixed(3)} · ${t('停顿比例')} ${voice.pauseRatio.toFixed(2)}` : t('这次没有声音摘要')}</p>
      </section>
      {motif.symbolic && <section className="paper-card">
        <p className="card-label">{t('空间形式')}</p>
        <p>{motif.symbolic.motifs.join(' / ')} · {motif.symbolic.figure}</p>
        <p className="muted">{t('由捕获生成，仅用于本机回看与研究导出；不是解释。')}</p>
      </section>}
      <section className="paper-card span-2">
        <p className="card-label">{t('可以做什么')}</p>
        <p className="muted">{t('进入一段 75 秒象征空间；系统不解释这个片段，也不替它命名。离开随时可用。')}</p>
      </section>
    </div>}
    {tab === 'body' && <section className="paper-card">
      <p className="card-label">{t('身体线索')}</p>
      <div className="detail-rows">
        <div><span>{t('位置')}</span><strong>{localizedLabel(regions, motif.capture.region, lang)}</strong></div>
        <div><span>{t('感觉')}</span><strong>{localizedLabel(sensations, motif.capture.sensation, lang)}</strong></div>
        <div><span>{t('强度')}</span><strong>{motif.capture.intensity} / 5</strong></div>
        <div><span>{t('呼吸')}</span><strong>{localizedLabel(breaths, motif.capture.breath, lang)}</strong></div>
        {motif.capture.certainty && <div><span>{t('确定程度')}</span><strong>{motif.capture.certainty === 'clear' ? t('比较确定') : motif.capture.certainty === 'mixed' ? t('有些矛盾') : t('说不清')}</strong></div>}
      </div>
    </section>}
    {tab === 'imagery' && <section className="paper-card">
      <p className="card-label">{t('意象碎片')}</p>
      <div className="imagery-list">{motif.capture.fragments.map(id => {
        const fragment = fragments.find(item => item.id === id)
        return <div className="imagery-tile" key={id}><span className={`imagery-swatch palette-${fragment?.palette}`} /><span>{fragment ? fragment[lang === 'en' ? 'labelEn' : 'label'] : id}</span></div>
      })}</div>
    </section>}
    {tab === 'relationship' && <section className="paper-card">
      <p className="card-label">{t('关系')}</p>
      <p>{t('关系瞬间单独保存在「关系瞬间」里；这里不推断它们与当前片段的因果关系。')}</p>
      <p className="muted">{t('这是有意的边界：并列可以，解释不行。')}</p>
    </section>}
  </>
}
