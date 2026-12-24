// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react'

export type Language = 'zh' | 'en'

let en: Record<string, string> = {}
let englishReady = false

/** Loads the English dictionary once; a failed load can be retried. */
export async function loadEnglish() {
  if (englishReady) return
  en = (await import('./i18n-en')).en
  englishReady = true
}

export function translate(lang: Language, zh: string) {
  return lang === 'en' ? (en[zh] ?? zh) : zh
}

export function initialLanguage(): Language {
  if (typeof window === 'undefined') return 'en'
  const saved = window.localStorage.getItem('tacitweave.lang')
  if (saved === 'zh' || saved === 'en') return saved
  return navigator.language.startsWith('zh') ? 'zh' : 'en'
}

type LanguageContextValue = {
  lang: Language
  setLang: (lang: Language) => void
  t: (zh: string) => string
}

const LanguageContext = createContext<LanguageContextValue | null>(null)

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [lang, setLangState] = useState<Language>(initialLanguage)
  useEffect(() => { document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN' }, [lang])

  const value = useMemo(() => ({
    lang,
    setLang: (next: Language) => {
      if (typeof window !== 'undefined') window.localStorage.setItem('tacitweave.lang', next)
      if (next === 'zh') { setLangState(next); return }
      // Switch only once the dictionary is there, so the UI never shows a half-translated state.
      loadEnglish().then(() => setLangState(next), error => console.error('English dictionary failed to load', error))
    },
    t: (zh: string) => translate(lang, zh),
  }), [lang])
  return <LanguageContext.Provider value={value}>{children}</LanguageContext.Provider>
}

export function useLanguage() {
  const value = useContext(LanguageContext)
  if (!value) throw new Error('useLanguage must be used inside LanguageProvider')
  return value
}
