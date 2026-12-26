// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { exportFile } from './export-file'
import { useLanguage } from './i18n'
import { describeError } from './store-messages'

/** In-app replacement for confirm() and prompt(), which the macOS WebView does not implement. */
export function Dialog({ title, onCancel, danger = false, children }: { title: string; onCancel: (() => void) | null; danger?: boolean; children: ReactNode }) {
  const titleId = useId()
  const panel = useRef<HTMLDivElement>(null)
  const cancel = useRef(onCancel)
  cancel.current = onCancel

  useEffect(() => {
    const previous = document.activeElement as HTMLElement | null
    const root = document.getElementById('root')
    const focusable = () => [...panel.current!.querySelectorAll<HTMLElement>('button, input, select, textarea, a[href], [tabindex="0"]')].filter(element => !element.matches(':disabled'))
    if (root) root.inert = true
    ;(panel.current!.querySelector<HTMLElement>('input') ?? focusable()[0] ?? panel.current!).focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        cancel.current?.()
      } else if (event.key === 'Tab') {
        const items = focusable()
        const index = items.indexOf(document.activeElement as HTMLElement)
        const leaving = event.shiftKey ? index <= 0 : index === items.length - 1 || index < 0
        if (leaving) {
          event.preventDefault()
          ;(items.at(event.shiftKey ? -1 : 0) ?? panel.current!).focus()
        }
      }
    }
    document.addEventListener('keydown', onKeyDown)
    return () => {
      document.removeEventListener('keydown', onKeyDown)
      if (root) root.inert = false
      previous?.focus?.()
    }
  }, [])

  return createPortal(<div className="dialog-backdrop">
    <div ref={panel} className="app-dialog" role={danger ? 'alertdialog' : 'dialog'} aria-modal="true" aria-labelledby={titleId} tabIndex={-1}>
      <h2 id={titleId}>{title}</h2>
      {children}
    </div>
  </div>, document.body)
}

export function ErrorLine({ error }: { error: unknown }) {
  const { t } = useLanguage()
  if (!error) return null
  const { text, detail } = describeError(error)
  return <p className="error-inline" role="alert">{t(text)}{detail && <> <code>{detail}</code></>}</p>
}

/** Exports a file and shows where it went, or why it did not. */
export function useExport() {
  const { t } = useLanguage()
  const [result, setResult] = useState<{ path: string | null; note: string } | { error: unknown } | null>(null)
  const save = async (name: string, contents: string | Promise<string>, note = '') => {
    setResult(null)
    try { setResult({ path: await exportFile(name, await contents), note }) } catch (error) { setResult({ error }) }
  }
  return { save, result: result && ('error' in result ? <ErrorLine error={result.error} /> : <p className="note" role="status">{result.path ? `${t('已导出到')} ${result.path}` : t('已开始下载。')} {result.note}</p>) }
}

/** With `options` the field is a choice, and the first one is preselected. */
export interface AskField { name: string; label: string; password?: boolean; autoComplete?: string; options?: Array<{ value: string; label: string }> }

export interface AskOptions<T> {
  title: string
  body?: ReactNode
  fields?: AskField[]
  confirm: string
  danger?: boolean
  /** Label while `run` is working. */
  busy?: string
  /** A rejection is shown in the dialog, which stays open for another attempt. */
  run?: (values: Record<string, string>) => Promise<T>
}

function AskDialog<T>({ options, onDone }: { options: AskOptions<T>; onDone: (result: { value: T | undefined } | null) => void }) {
  const { t } = useLanguage()
  const id = useId()
  const fields = options.fields ?? []
  const [values, setValues] = useState<Record<string, string>>(() => Object.fromEntries(fields.map(field => [field.name, field.options?.[0].value ?? ''])))
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<unknown>(null)
  const change = (name: string) => (event: { target: { value: string } }) => setValues(current => ({ ...current, [name]: event.target.value }))
  const submit = async (event: React.FormEvent) => {
    event.preventDefault()
    setBusy(true)
    setError(null)
    try { onDone({ value: await options.run?.(values) }) } catch (cause) { setError(cause); setBusy(false) }
  }
  return <Dialog title={options.title} danger={options.danger} onCancel={busy ? null : () => onDone(null)}>
    <form onSubmit={submit}>
      {options.body && <div className="dialog-body">{options.body}</div>}
      {fields.map(field => <div key={field.name} className="dialog-field">
        <label htmlFor={`${id}-${field.name}`}>{field.label}</label>
        {field.options
          ? <select id={`${id}-${field.name}`} value={values[field.name]} disabled={busy} onChange={change(field.name)}>{field.options.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}</select>
          : <input id={`${id}-${field.name}`} type={field.password ? 'password' : 'text'} autoComplete={field.autoComplete ?? 'off'} value={values[field.name]} readOnly={busy} onChange={change(field.name)} />}
      </div>)}
      <ErrorLine error={error} />
      <div className="dialog-actions">
        <button type="button" className="quiet" disabled={busy} onClick={() => onDone(null)}>{t('取消')}</button>
        <button type="submit" className={options.danger ? 'danger-button' : 'primary-button'} disabled={busy || fields.some(field => !values[field.name])}>{busy ? options.busy ?? t('处理中…') : options.confirm}</button>
      </div>
      {busy && options.busy && <p className="note" role="status">{t('正在从口令派生密钥（Argon2id），可能需要几秒。')}</p>}
    </form>
  </Dialog>
}

/** Returns the dialog to render and `ask`, which resolves to null when the user cancels. */
export function useAsk() {
  const [current, setCurrent] = useState<{ key: number; options: AskOptions<unknown>; done: (result: { value: unknown } | null) => void } | null>(null)
  const count = useRef(0)
  const ask = <T,>(options: AskOptions<T>) => new Promise<{ value: T | undefined } | null>(resolve => {
    count.current += 1
    setCurrent({
      key: count.current,
      options: options as AskOptions<unknown>,
      done: result => { setCurrent(null); resolve(result as { value: T | undefined } | null) },
    })
  })
  return { ask, dialog: current && <AskDialog key={current.key} options={current.options} onDone={current.done} /> }
}
