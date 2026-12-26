// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { AttemptLimiter, loadAutoLockMs, lockoutDelayMs, lockoutRemainingMs, lockoutStorageKey, watchIdle } from './app-lock'

function memoryStorage(initial: Record<string, string> = {}) {
  const values = new Map(Object.entries(initial))
  return { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => { values.set(key, value) }, removeItem: (key: string) => { values.delete(key) } }
}

describe('attempt limit', () => {
  it('escalates from thirty seconds to an hour', () => {
    expect([1, 4, 5, 6, 7, 11, 12, 500].map(lockoutDelayMs)).toEqual([0, 0, 30_000, 60_000, 120_000, 1_920_000, 3_600_000, 3_600_000])
  })

  it('keeps counting after a delay and starts over only after success', () => {
    let now = 1_000
    const storage = memoryStorage()
    const limiter = new AttemptLimiter(storage, () => now)
    for (let attempt = 0; attempt < 5; attempt += 1) { limiter.assertAllowed(); limiter.fail() }
    expect(() => limiter.assertAllowed()).toThrow('blocked')
    // A restart does not reset it.
    expect(new AttemptLimiter(storage, () => now).remainingMs()).toBe(30_000)
    now += 30_000
    limiter.assertAllowed()
    limiter.fail()
    expect(limiter.remainingMs()).toBe(60_000)
    limiter.reset()
    limiter.fail()
    expect(limiter.remainingMs()).toBe(0)
  })

  it('ignores a damaged record and a clock that was moved back', () => {
    expect(new AttemptLimiter(memoryStorage({ [lockoutStorageKey]: '{"failed":"x"}' })).remainingMs()).toBe(0)
    expect(lockoutRemainingMs({ failed: 5, blockedUntil: 9e12 }, 1_000)).toBe(30_000)
  })
})

describe('auto-lock', () => {
  it('reads 0 as never and falls back on nonsense', () => {
    const read = (value?: string) => loadAutoLockMs(memoryStorage(value === undefined ? {} : { 'tacitweave.autolock-ms': value }))
    expect(['0', '60000', undefined, '', 'x', '-5', '3'].map(read)).toEqual([0, 60_000, 300_000, 300_000, 300_000, 300_000, 300_000])
  })

  beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date', 'performance'] }) })
  afterEach(() => { vi.useRealTimers() })
  const target = () => Object.assign(new EventTarget(), { document: new EventTarget() })
  const watch = (ms: number, window: ReturnType<typeof target>) => {
    const onIdle = vi.fn()
    return { onIdle, stop: watchIdle(ms, onIdle, window as unknown as Window) }
  }

  it('locks after the idle time, counted from the last input', () => {
    const window = target()
    const { onIdle } = watch(60_000, window)
    vi.advanceTimersByTime(50_000)
    window.dispatchEvent(new Event('keydown'))
    vi.advanceTimersByTime(59_999)
    expect(onIdle).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(onIdle).toHaveBeenCalledTimes(1)
  })

  it('never locks at 0', () => {
    const { onIdle } = watch(0, target())
    vi.advanceTimersByTime(1e9)
    expect(onIdle).not.toHaveBeenCalled()
  })

  it('locks on wake when only the wall clock moved, before input counts as activity', () => {
    for (const wake of ['focus', 'pointerdown', 'visibilitychange']) {
      const window = target()
      const { onIdle } = watch(60_000, window)
      vi.setSystemTime(Date.now() + 3_600_000)
      expect(onIdle).not.toHaveBeenCalled()
      ;(wake === 'visibilitychange' ? window.document : window).dispatchEvent(new Event(wake))
      expect(onIdle, wake).toHaveBeenCalledTimes(1)
    }
  })

  it('does nothing after it is stopped', () => {
    const window = target()
    const { onIdle, stop } = watch(60_000, window)
    stop()
    vi.advanceTimersByTime(120_000)
    window.dispatchEvent(new Event('focus'))
    expect(onIdle).not.toHaveBeenCalled()
  })
})
