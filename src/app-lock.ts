// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { StoreError } from './store-error'
import type { StorageLike } from './storage-migration'

/**
 * Delay after wrong passphrases, shared by unlock, disable and rotate. This only
 * deters someone at the keyboard: whoever can copy or edit files is not affected.
 */
export interface LockoutState {
  failed: number
  blockedUntil: number
}

export const lockoutStorageKey = 'tacitweave.app-lock-lockout.v1'
export const freeAttempts = 5
const firstDelayMs = 30_000
const maxDelayMs = 3_600_000

export function lockoutDelayMs(failed: number) {
  return failed < freeAttempts ? 0 : Math.min(maxDelayMs, firstDelayMs * 2 ** Math.min(failed - freeAttempts, 20))
}

function isLockoutState(value: unknown): value is LockoutState {
  if (!value || typeof value !== 'object') return false
  const state = value as Partial<LockoutState>
  return Number.isSafeInteger(state.failed) && state.failed! >= 0
    && typeof state.blockedUntil === 'number' && Number.isFinite(state.blockedUntil) && state.blockedUntil >= 0
}

export function loadLockout(storage: Pick<StorageLike, 'getItem'>): LockoutState {
  try {
    const parsed: unknown = JSON.parse(storage.getItem(lockoutStorageKey) ?? 'null')
    if (isLockoutState(parsed)) return parsed
  } catch { /* treated as no record */ }
  return { failed: 0, blockedUntil: 0 }
}

/** Never longer than the delay that was set, even if the clock was moved back. */
export function lockoutRemainingMs(state: LockoutState, now = Date.now()) {
  return Math.min(Math.max(0, state.blockedUntil - now), lockoutDelayMs(state.failed))
}

export class AttemptLimiter {
  constructor(private readonly storage: StorageLike, private readonly now: () => number = Date.now) {}

  remainingMs() { return lockoutRemainingMs(loadLockout(this.storage), this.now()) }

  assertAllowed() {
    if (this.remainingMs() > 0) throw new StoreError('blocked')
  }

  fail() {
    const failed = loadLockout(this.storage).failed + 1
    try { this.storage.setItem(lockoutStorageKey, JSON.stringify({ failed, blockedUntil: this.now() + lockoutDelayMs(failed) })) } catch { /* only a deterrent */ }
  }

  reset() { this.storage.removeItem(lockoutStorageKey) }
}

export const autoLockStorageKey = 'tacitweave.autolock-ms'
const defaultAutoLockMs = 300_000

/** 0 means never. */
export function loadAutoLockMs(storage: Pick<StorageLike, 'getItem'>): number {
  const raw = storage.getItem(autoLockStorageKey)
  const value = raw === null || !raw.trim() ? Number.NaN : Number(raw)
  return value === 0 || (Number.isFinite(value) && value >= 1_000) ? value : defaultAutoLockMs
}

const activityEvents = ['pointerdown', 'keydown', 'wheel', 'touchstart'] as const
const wakeEvents = ['visibilitychange', 'focus', 'pageshow'] as const

/**
 * Calls onIdle after timeoutMs without input. Timers stop while a computer
 * sleeps, so the clock is compared again on wake, and before input counts.
 */
export function watchIdle(timeoutMs: number, onIdle: () => void, target: Window = window): () => void {
  if (timeoutMs === 0) return () => {}
  const clocks = () => [Date.now(), performance.now()]
  let last = clocks()
  let timer: ReturnType<typeof setTimeout> | undefined
  const idleMs = () => Math.max(...clocks().map((value, index) => value - last[index]))
  const check = () => {
    clearTimeout(timer)
    const remaining = timeoutMs - idleMs()
    if (remaining <= 0) { stop(); onIdle(); return false }
    timer = setTimeout(check, remaining)
    return true
  }
  const onActivity = () => { if (check()) last = clocks() }
  const stop = () => {
    clearTimeout(timer)
    for (const event of activityEvents) target.removeEventListener(event, onActivity, true)
    for (const event of wakeEvents) (event === 'visibilitychange' ? target.document : target).removeEventListener(event, check)
  }
  for (const event of activityEvents) target.addEventListener(event, onActivity, { capture: true, passive: true })
  for (const event of wakeEvents) (event === 'visibilitychange' ? target.document : target).addEventListener(event, check)
  check()
  return stop
}
