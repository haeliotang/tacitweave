// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { AttemptLimiter, lockoutStorageKey } from './app-lock'
import type { cryptoPolicy, EnvelopeSession, Secret } from './crypto'
import { clearWebData, hostBackend, isTauriRuntime } from './host'
import { addedIds, canonicalJson, completeSnapshot, mergeAdded, readSnapshot, snapshotContains, snapshotHasData, storedSnapshot, unreadableChange, type FullSnapshot } from './local-dataset'
import { webBackend, webStateKey, type CommitOptions, type CommitResult, type Residue, type StateBackend, type StoredState } from './state-backend'
import { rawOldWebState, readOldWebState, removeOldWebState, resetWebStorage, webTracesMarker, type StorageLike } from './storage-migration'
import { StoreError, toStoreError } from './store-error'

export type SaveState = { kind: 'saved' } | { kind: 'saving' } | { kind: 'failed'; error: StoreError }

/** One readable copy of the records. Several that differ are a conflict for the user to settle. */
export interface Source {
  place: 'main' | 'old-web'
  form: 'plain' | 'vault' | 'legacy'
  value: unknown
  /** Number of records, when it can be known without a passphrase. */
  count: number | null
}

export type ProblemReason = 'unsupported' | 'corrupt' | 'host-error' | 'conflict'

export type StoreState =
  | { kind: 'loading'; reason: 'starting' | 'locking' | 'clearing' }
  | {
    kind: 'open'
    residue: Residue
    mode: 'plain' | 'vault'
    snapshot: FullSnapshot
    save: SaveState
    /** Collection of the last change that was refused because it could not be read back. */
    rejected: string | null
    missed: boolean
    /** The file below localStorage may still hold deleted records of an earlier version. */
    webTraces: boolean
  }
  | {
    kind: 'locked'
    form: 'vault' | 'legacy'
    /** Changes that could not be saved are held encrypted in memory. */
    unsaved: boolean
    /** A record that arrived when the workspace closed was not kept. */
    missed: boolean
  }
  | { kind: 'problem'; reason: ProblemReason; error: StoreError | null; sources: Source[]; missed: boolean }

/** A new passphrase that is prepared but not in effect until commit() succeeds. */
export interface VaultSetup {
  recoveryKey: string
  commit(): Promise<void>
  cancel(): void
}

export type ClearResult = Pick<Residue, 'leftovers' | 'remnants'> & { webTraces?: true }

interface Pending { snapshot: FullSnapshot; previous?: Pick<EnvelopeSession, 'vaultId' | 'keyEpoch' | 'revision'> }

/** Records that could not be stored before locking, sealed with the key of that time. */
interface Held {
  envelope: string
  generation: number
  /** Envelopes that may have been stored although no reply arrived; null stands for a write without encryption. */
  uncertain: Array<string | null>
  /** Set when another window saved first: only these entries are missing from what is stored. */
  added: string[] | null
}

const residueOf = ({ leftovers = [], unimported = [], remnants = 'none' }: Partial<Residue>): Residue => ({ leftovers, unimported, remnants })

const loadCrypto = () => import('./crypto')

function parseText(text: string): unknown {
  try { return JSON.parse(text) } catch { throw new StoreError('corrupt', 'envelope') }
}

function problemReason(error: StoreError): ProblemReason {
  // `policy` means a known format with parameters this build does not allow.
  if (error.code === 'unsupported' || error.code === 'unsupported_envelope' || error.code === 'policy') return 'unsupported'
  return error.code === 'corrupt' || error.code === 'database_corrupt' ? 'corrupt' : 'host-error'
}

const countRecords = (value: unknown) => {
  try {
    const { snapshot } = readSnapshot(value)
    return snapshot.motifs.length + snapshot.relationships.length + snapshot.signals.length + snapshot.captures.length + snapshot.symbolicSessions.length + snapshot.spaces.length + snapshot.quarantine.length
  } catch { return null }
}

const sameStored = (stored: StoredState, form: 'plain' | 'vault', written: unknown) => {
  if (stored.mode !== form) return false
  if (form === 'vault') return stored.envelope === written
  try {
    const [left, right] = [readSnapshot(stored.snapshot).snapshot, readSnapshot(written).snapshot]
    return snapshotContains(left, right) && snapshotContains(right, left)
  } catch { return false }
}

/**
 * The single owner of the records. Every operation that touches storage runs in
 * one queue; the UI changes the latest snapshot through update() and never
 * writes by itself. See security/CRYPTO-ARCHITECTURE.md sections 1 and 3.
 */
export class LocalStore {
  readonly limiter: AttemptLimiter
  private state: StoreState = { kind: 'loading', reason: 'starting' }
  private readonly listeners = new Set<() => void>()
  private queue: Promise<unknown> = Promise.resolve()

  private generation = 0
  /** Null unless the records are readable; locking and clearing drop it. */
  private snapshot: FullSnapshot | null = null
  private version = 0
  private savedVersion = 0
  private saveScheduled = false
  private session: EnvelopeSession | null = null
  private pending: Pending | null = null
  private setup: VaultSetup | null = null
  private held: Held | null = null
  /** Writes whose outcome could not be checked, in case one did take effect. */
  private uncertain: Array<{ form: 'plain' | 'vault'; written: unknown; session: EnvelopeSession | null }> = []
  private source: Source | null = null
  private resolving = false
  /** Part of the state until the records are opened again or storage is read anew. */
  private missed = false
  /** Another window changed what is stored while a setup was prepared here. */
  private behind = false
  private residue = residueOf({})
  private webTraces = false
  /** Counts removals of old browser copies, so that one during a reset is followed by another. */
  private webRemovals = 0
  private resetting: Promise<void> | null = null
  /** Counts calls of lock(), so that an operation that was already running still ends locked. */
  private lockRequests = 0

  constructor(private readonly options: { backend: StateBackend; storage: StorageLike; policy?: typeof cryptoPolicy; now?: () => number; resetWeb?: (storage: StorageLike) => Promise<boolean> }) {
    this.limiter = new AttemptLimiter(options.storage, options.now)
  }

  readonly getState = () => this.state
  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  get hasUnsavedChanges() { return this.held !== null || (this.snapshot !== null && this.version !== this.savedVersion) }

  /** The latest records. Throws while they are not readable. */
  current(): FullSnapshot {
    if (!this.snapshot) throw new StoreError('locked')
    return this.snapshot
  }

  private emit(state: StoreState) {
    this.state = state
    for (const listener of this.listeners) listener()
  }

  private emitOpen(save: SaveState, rejected: string | null = null) {
    // While locking or clearing, the workspace must stay unmounted.
    if (!this.snapshot || (this.state.kind === 'loading' && this.state.reason !== 'starting')) return
    this.emit({ kind: 'open', mode: this.session ? 'vault' : 'plain', snapshot: this.snapshot, save, residue: this.residue, rejected, missed: this.missed, webTraces: this.webTraces })
  }

  /** Back to the workspace after a lock that did not happen. */
  private reopen(save: SaveState) {
    this.state = { kind: 'loading', reason: 'starting' }
    this.emitOpen(save)
  }

  private emitProblem(error: StoreError) {
    this.drop()
    this.emit({ kind: 'problem', reason: problemReason(error), error, sources: [], missed: this.missed })
  }

  private run<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.queue.then(operation)
    this.queue = result.catch(() => {})
    return result
  }

  private drop() {
    this.snapshot = null
    this.session = null
    this.pending = null
    this.setup = null
    this.uncertain = []
  }

  // Loading

  /** Reads storage again and forgets unsaved changes. */
  load(): Promise<void> {
    return this.run(() => this.loadNow())
  }

  private async loadNow(missed = false) {
    this.drop()
    this.held = null
    this.missed = missed
    this.resolving = false
    this.residue = residueOf({})
    this.emit({ kind: 'loading', reason: 'starting' })
    try {
      const stored = await this.options.backend.load()
      if (stored.unreadableKeys.length) throw new StoreError('corrupt', stored.unreadableKeys.join(', '))
      this.generation = stored.generation
      this.residue = residueOf(stored)
      const sources = this.findSources(stored)
      if (sources.length > 1) {
        this.emit({ kind: 'problem', reason: 'conflict', error: null, sources, missed: this.missed })
        return
      }
      await this.openSource(sources[0] ?? null)
    } catch (cause) { this.emitProblem(toStoreError(cause)) }
  }

  private findSources(stored: StoredState): Source[] {
    const sources: Source[] = []
    const add = (place: Source['place'], form: Source['form'], value: unknown) => sources.push({ place, form, value, count: form === 'plain' ? countRecords(value) : null })
    if (stored.mode === 'plain' || (stored.mode === 'conflict' && stored.snapshot)) add('main', 'plain', stored.snapshot)
    if (stored.envelope !== null) add('main', 'vault', stored.envelope)
    if (stored.legacyEncrypted !== null) add('main', 'legacy', stored.legacyEncrypted)

    const { storage } = this.options
    const old = readOldWebState(storage)
    const main = sources.length === 1 ? sources[0] : null
    let redundant = true
    if (old.plain) {
      const copy = readSnapshot(old.plain).snapshot
      if (snapshotHasData(copy) && !(main?.form === 'plain' && snapshotContains(readSnapshot(main.value).snapshot, copy))) {
        redundant = false
        add('old-web', 'plain', old.plain)
      }
    }
    if (old.encrypted !== null && !(main?.form === 'legacy' && main.value === old.encrypted)) {
      redundant = false
      add('old-web', 'legacy', old.encrypted)
    }
    // Everything in the old copies was just read from the main store as well.
    if (redundant) this.removeOldWeb()
    this.removeTraces()
    // An empty main store has nothing to lose to the only copy with records.
    if (sources.length === 2 && main?.form === 'plain' && main.count === 0 && !snapshotHasData(readSnapshot(main.value).snapshot)) return [sources[1]]
    return sources
  }

  private removeOldWeb() {
    const { storage, resetWeb } = this.options
    const had = Object.keys(rawOldWebState(storage)).length > 0
    removeOldWebState(storage)
    if (!had || !resetWeb) return
    this.webTraces = true
    this.webRemovals += 1
    try { storage.setItem(webTracesMarker, '1') } catch { /* this run still tries */ }
  }

  /** Runs beside the queue, because it takes seconds. The marker stays until it succeeds, so the next start tries again. */
  private removeTraces() {
    const { storage, resetWeb } = this.options
    if (!resetWeb || this.resetting) return
    this.webTraces ||= storage.getItem(webTracesMarker) !== null
    if (!this.webTraces) return
    this.resetting = (async () => {
      for (let seen = -1; seen !== this.webRemovals;) {
        seen = this.webRemovals
        if (!await resetWeb(storage).catch(() => false) && seen === this.webRemovals) return
      }
      this.webTraces = false
      if (this.state.kind === 'open') this.emit({ ...this.state, webTraces: false })
    })().finally(() => { this.resetting = null })
  }

  /** Settles a conflict. The other copies are removed only once this one has been opened and written. */
  keepSource(source: Source): Promise<void> {
    return this.run(async () => {
      if (this.state.kind !== 'problem' || !this.state.sources.includes(source)) throw new StoreError('state_conflict')
      this.resolving = true
      try { await this.openSource(source) } catch (cause) { this.emitProblem(toStoreError(cause)) }
    })
  }

  private async openSource(source: Source | null) {
    this.source = source
    if (!source || source.form === 'plain') {
      this.snapshot = source ? readSnapshot(source.value).snapshot : completeSnapshot()
      this.savedVersion = this.version
      if (source && (source.place === 'old-web' || this.resolving)) {
        this.version += 1
        await this.flush().catch(() => { /* shown as an unsaved state; the old copy is untouched */ })
      } else this.emitOpen({ kind: 'saved' })
      return
    }
    const crypto = await loadCrypto()
    const value = parseText(source.value as string)
    if (source.form === 'vault') crypto.parseEnvelope(value, 'local-vault', this.options.policy)
    else if (!crypto.isLegacyPayload(value, 'state')) throw new StoreError('unsupported', 'envelope')
    this.emit({ kind: 'locked', form: source.form, unsaved: false, missed: this.missed })
  }

  /** Another tab or window changed what is stored. */
  externalChange(): Promise<void> {
    return this.run(async () => {
      if (this.pending || this.setup) { this.behind = true; return }
      if (this.hasUnsavedChanges || (this.state.kind !== 'open' && this.state.kind !== 'locked')) return
      const stored = await this.options.backend.load().catch(() => null)
      if (!stored) {
        if (this.state.kind === 'open') await this.reloadLocked(null)
        else await this.loadNow(this.missed)
        return
      }
      if (stored.generation === this.generation || this.hasUnsavedChanges) return
      const { state } = this
      if (state.kind === 'locked' && state.form === 'vault' && stored.mode === 'vault') {
        this.generation = stored.generation
      } else if (state.kind === 'open' && (stored.mode === 'plain' || stored.mode === 'empty')) {
        // In place, so that a running visit or capture goes on.
        try { this.snapshot = stored.mode === 'plain' ? readSnapshot(stored.snapshot).snapshot : completeSnapshot() } catch { await this.reloadLocked(stored); return }
        this.session = null
        this.generation = stored.generation
        this.emitOpen({ kind: 'saved' })
      } else if (state.kind === 'open') await this.reloadLocked(stored)
      else await this.loadNow(this.missed)
    })
  }

  /** What another window stored needs the passphrase. A visit or capture that ends here is kept for after unlocking. */
  private async reloadLocked(stored: StoredState | null) {
    const { snapshot: before, session } = this
    this.emit({ kind: 'loading', reason: 'locking' })
    // The workspace hands over its last records while it unmounts.
    await new Promise(resolve => setTimeout(resolve, 0))
    if (!before || !this.snapshot) return
    const changed = this.snapshot !== before
    const added = addedIds(before, this.snapshot)
    let held: Held | null = null
    if (added.length && session && stored && stored.envelope !== null) {
      try {
        const { vaultId, keyEpoch } = parseText(stored.envelope) as Partial<EnvelopeSession>
        // With another key the new passphrase could not open what is held.
        if (vaultId === session.vaultId && keyEpoch === session.keyEpoch) held = { envelope: await this.sealCurrent(), generation: stored.generation, uncertain: [], added }
      } catch { /* reported as missed */ }
    }
    await this.loadNow()
    if (held && this.state.kind === 'locked') {
      this.held = held
      this.emit({ ...this.state, unsaved: true })
    } else if (changed) this.reportMissed()
  }

  private reportMissed() {
    if (this.state.kind === 'loading') return
    this.missed = true
    this.emit({ ...this.state, missed: true })
  }

  // Saving

  /** Applies a change to the latest records and saves it. False if it was not accepted. */
  update(change: (snapshot: FullSnapshot) => FullSnapshot): boolean {
    if (!this.snapshot) {
      if (this.state.kind !== 'open') this.reportMissed()
      return false
    }
    const next = change(this.snapshot)
    if (next === this.snapshot) return true
    const rejected = unreadableChange(this.snapshot, next)
    if (rejected) {
      if (this.state.kind === 'open') this.emit({ ...this.state, rejected })
      return false
    }
    this.snapshot = next
    this.version += 1
    this.emitOpen({ kind: 'saving' })
    if (!this.saveScheduled) {
      this.saveScheduled = true
      void this.save().catch(() => { /* reported through the state */ })
    }
    return true
  }

  /** Resolves when the latest records are stored; rejects with the reason if they are not. */
  save(): Promise<void> {
    return this.run(() => { this.saveScheduled = false; return this.flush() })
  }

  private async flush() {
    try {
      while (this.snapshot && this.version !== this.savedVersion) {
        await this.write().catch((cause: unknown) => { if (toStoreError(cause).code !== 'retry') throw cause })
      }
    } catch (cause) {
      const error = toStoreError(cause)
      this.emitOpen({ kind: 'failed', error })
      throw error
    }
    this.emitOpen({ kind: 'saved' })
  }

  /** Repeats a write that found an earlier one of ours in effect and now continues from it. */
  private async retrying(write: () => Promise<void>) {
    for (;;) try { return await write() } catch (cause) { if (toStoreError(cause).code !== 'retry') throw cause }
  }

  /** Replaces all records. They change in memory only once the new ones are stored. */
  replace(next: FullSnapshot): Promise<void> {
    return this.run(async () => {
      const before = this.current()
      try { await this.retrying(() => this.write(next)) } catch (cause) {
        const error = toStoreError(cause)
        if (this.uncertain.length) {
          // The new records may be stored although no reply arrived, so the old ones must be written again.
          this.version += 1
          this.emitOpen({ kind: 'failed', error })
        }
        throw error
      }
      if (!this.snapshot) return
      // What arrived during the write is not part of what was replaced.
      const added = addedIds(before, this.snapshot)
      this.snapshot = mergeAdded(next, this.snapshot, added)
      this.savedVersion = this.version
      if (added.length) this.version += 1
      await this.flush().catch(() => { /* reported through the state */ })
    })
  }

  private async sealCurrent() {
    const { sealEnvelope } = await loadCrypto()
    return JSON.stringify((await sealEnvelope(this.session!, storedSnapshot(this.current()), this.options.policy)).envelope)
  }

  private async write(replacement?: FullSnapshot) {
    const { version } = this
    const content = storedSnapshot(replacement ?? this.current())
    if (this.session) {
      const { sealEnvelope } = await loadCrypto()
      const { envelope, session } = await sealEnvelope(this.session, content, this.options.policy)
      await this.commit('vault', JSON.stringify(envelope), session)
    } else await this.commit('plain', content, null)
    this.savedVersion = version
  }

  private get commitOptions(): CommitOptions { return { resolveConflict: this.resolving } }

  private async commit(form: 'plain' | 'vault', written: unknown, session: EnvelopeSession | null, leaveVault = this.resolving): Promise<void> {
    const { backend } = this.options
    const replacesOldCopy = this.resolving || this.source?.place === 'old-web'
    let result: CommitResult
    try {
      result = form === 'vault'
        ? await backend.commitVault(this.generation, written as string, this.commitOptions)
        : await backend.commitPlain(this.generation, written as Record<string, unknown>, { ...this.commitOptions, leaveVault })
    } catch (cause) {
      const error = toStoreError(cause)
      const stored = await backend.load().catch(() => null)
      const moved = stored !== null && stored.generation !== this.generation
      const earlier = moved ? this.uncertain.find(write => sameStored(stored, write.form, write.written)) : undefined
      if (moved && sameStored(stored, form, written)) {
        // The write took effect and only the reply was lost.
        result = stored
      } else if (moved && earlier) {
        // An earlier write took effect, and with it its key. Continue from it; the caller's retry writes the latest state.
        this.generation = stored.generation
        this.session = earlier.session
        this.uncertain = []
        throw new StoreError('retry')
      } else {
        if (!stored && error.code !== 'generation_conflict') this.uncertain.push({ form, written, session })
        // The old copy may only go after the new one is stored, so both would have to fit.
        if (error.code === 'quota' && this.source?.place === 'old-web') throw new StoreError('quota_old_copy')
        throw error
      }
    }
    this.generation = result.generation
    this.uncertain = []
    // The caller may have dropped the records while the write was running.
    if (this.snapshot) this.session = session
    this.residue = residueOf({ ...this.residue, ...result })
    this.resolving = false
    this.source = null
    if (replacesOldCopy) {
      const stored = await backend.load().catch(() => null)
      if (stored && sameStored(stored, form, written)) {
        this.removeOldWeb()
        this.removeTraces()
      }
    }
  }

  // Vault

  private async openStored(secret: Secret) {
    this.limiter.assertAllowed()
    const { openEnvelope, openLegacy } = await loadCrypto()
    try {
      const opened = await (async () => {
        if (this.held) return { replaced: false, ...await this.openHeld(this.held, secret), legacy: false }
        if (this.source?.form === 'legacy') return { value: await openLegacy(parseText(this.source.value as string), secret.value, 'state'), session: null, generation: this.generation, legacy: true, replaced: false }
        // Read again: another window may have saved or rotated since.
        const stored = await this.options.backend.load()
        if (stored.envelope === null) throw new StoreError('generation_conflict')
        return { ...await openEnvelope(parseText(stored.envelope), secret, 'local-vault', this.options.policy), generation: stored.generation, legacy: false, replaced: false }
      })()
      this.limiter.reset()
      return opened
    } catch (cause) {
      const error = toStoreError(cause)
      if (error.code === 'wrong_secret') this.limiter.fail()
      throw error
    }
  }

  private async openHeld(held: Held, secret: Secret): Promise<{ value: unknown; session: EnvelopeSession | null; generation: number; replaced?: boolean }> {
    const { openEnvelope } = await loadCrypto()
    const open = (text: string) => openEnvelope(parseText(text), secret, 'local-vault', this.options.policy)
    if (held.added) {
      const stored = await this.options.backend.load()
      // The other window may have turned encryption off or deleted everything since.
      const latest = stored.envelope === null ? { value: stored.snapshot ?? storedSnapshot(completeSnapshot()), session: null } : await open(stored.envelope)
      const own = await open(held.envelope).catch((cause: unknown) => { throw stored.envelope === null ? cause : new StoreError('held_lost') })
      return { ...latest, value: storedSnapshot(mergeAdded(readSnapshot(latest.value).snapshot, readSnapshot(own.value).snapshot, held.added)), generation: stored.generation }
    }
    const own = await open(held.envelope)
    if (held.uncertain.length) {
      const stored = await this.options.backend.load()
      if (stored.envelope !== null && held.uncertain.includes(stored.envelope)) {
        const { keyEpoch, revision } = parseText(stored.envelope) as EnvelopeSession
        return { ...own, session: { ...own.session, keyEpoch, revision }, generation: stored.generation, replaced: keyEpoch !== own.session.keyEpoch }
      }
      // An unconfirmed write without encryption: continue only if nothing in it would be lost.
      if (stored.mode === 'plain' && held.uncertain.includes(null) && snapshotContains(readSnapshot(own.value).snapshot, readSnapshot(stored.snapshot).snapshot)) return { ...own, generation: stored.generation }
    }
    return { ...own, generation: held.generation }
  }

  /** False for a retired suite, which may still be read. */
  private async mayWrite(session: EnvelopeSession) {
    const { cryptoPolicy } = await loadCrypto()
    return (this.options.policy ?? cryptoPolicy).suites.some(suite => suite.id === session.suite && suite.status === 'approved')
  }

  /**
   * Opens the vault. Resolves to 'new-passphrase' when the records may only be
   * shown after a new passphrase is set: after a recovery key or a v0.1.5 PIN,
   * or when the key may no longer be used for writing.
   */
  unlock(secret: Secret): Promise<'open' | 'new-passphrase'> {
    const { lockRequests } = this
    return this.run(async () => {
      if (this.state.kind !== 'locked') throw new StoreError('state_conflict')
      const { unsaved } = this.state
      try {
        const { value, session, generation, legacy, replaced } = await this.openStored(secret)
        const { snapshot } = readSnapshot(value)
        const needsNewKey = legacy || (session !== null && (secret.kind === 'recovery' || replaced || !await this.mayWrite(session)))
        if (this.lockRequests !== lockRequests) throw new StoreError('cancelled')
        this.generation = generation
        // A recovery that was not finished must not write its older records later.
        this.pending = null
        this.endSetup()
        if (needsNewKey) {
          this.pending = { snapshot, previous: session ?? undefined }
          return 'new-passphrase'
        }
        this.snapshot = snapshot
        this.session = session
        this.savedVersion = this.version
        this.held = null
        this.missed = false
        this.emitOpen({ kind: 'saved' })
        if (unsaved || this.resolving) {
          this.version += 1
          await this.flush().catch(() => { /* reported through the state */ })
        }
        return 'open'
      } catch (cause) {
        const error = toStoreError(cause)
        if (error.code === 'held_lost') {
          this.held = null
          this.emit({ ...this.state, unsaved: false } as StoreState)
        } else if (error.code === 'generation_conflict') await this.loadNow()
        // Held changes exist only in memory, so a problem elsewhere must not drop them.
        else if (!unsaved && ['corrupt', 'unsupported', 'policy'].includes(error.code)) this.emitProblem(error)
        throw error
      }
    })
  }

  /** Changes by other windows wait for the setup, which would be lost if they closed the workspace. */
  private endSetup() {
    this.setup = null
    if (!this.behind) return
    this.behind = false
    void this.externalChange()
  }

  /** Prepares a new passphrase and recovery key: to turn encryption on, to rotate (`current` required), or after unlock(). */
  prepareVault(passphrase: string, current?: string): Promise<VaultSetup> {
    return this.run(async () => {
      const pending = this.pending
      if (!pending && !this.snapshot) throw new StoreError('locked')
      if (this.session) await this.openStored({ kind: 'passphrase', value: current ?? '' })
      const { createEnvelope, openEnvelope } = await loadCrypto()
      const { policy } = this.options
      const created = await createEnvelope(null, { purpose: 'local-vault', passphrase, recovery: true, previous: pending?.previous ?? this.session ?? undefined, policy })
      const recoveryKey = created.recoveryKey!
      const locksAfter = !pending && !this.session
      let { revision } = created.session
      const setup: VaultSetup = {
        recoveryKey,
        cancel: () => { if (this.setup === setup) this.endSetup() },
        commit: () => {
          const { lockRequests } = this
          return this.run(async () => {
            if (this.setup !== setup) throw new StoreError('cancelled')
            const { sealEnvelope } = await loadCrypto()
            await this.retrying(async () => {
              const { version } = this
              const snapshot = pending?.snapshot ?? this.current()
              const content = storedSnapshot(snapshot)
              revision = Math.max(revision, this.session?.revision ?? 0)
              const sealed = await sealEnvelope({ ...created.session, revision }, content, policy)
              const text = JSON.stringify(sealed.envelope)
              // Prove that the new envelope opens before it replaces the old form.
              const { value } = await openEnvelope(parseText(text), { kind: 'recovery', value: recoveryKey }, 'local-vault', policy)
              if (canonicalJson(value) !== canonicalJson(JSON.parse(JSON.stringify(content)))) throw new StoreError('not_confirmed')
              this.snapshot ??= snapshot
              try { await this.commit('vault', text, sealed.session) } catch (cause) {
                // It may have found an earlier attempt of its own in place.
                revision = Math.max(revision, this.session?.revision ?? 0)
                if (pending) this.snapshot = this.session = null
                throw cause
              }
              this.savedVersion = version
            })
            this.setup = null
            this.pending = null
            this.held = null
            this.missed = false
            if (locksAfter || this.lockRequests !== lockRequests) await this.lockNow()
            else await this.flush().catch(() => { /* reported through the state */ })
          })
        },
      }
      this.setup = setup
      return setup
    })
  }

  /** Writes the records without encryption. The vault stays in effect until that write is confirmed. */
  disableVault(passphrase: string): Promise<void> {
    return this.run(async () => {
      if (!this.session || !this.snapshot) throw new StoreError('locked')
      await this.openStored({ kind: 'passphrase', value: passphrase })
      this.endSetup()
      await this.retrying(async () => {
        const { version } = this
        await this.commit('plain', storedSnapshot(this.current()), null, true)
        this.savedVersion = version
      })
      await this.flush().catch(() => { /* reported through the state */ })
    })
  }

  /** Unmounts the workspace, saves what is left, then drops the records and the key. */
  lock(): Promise<void> {
    this.lockRequests += 1
    if (this.state.kind === 'locked') {
      // Records opened with a recovery key or an old PIN, still waiting for a new passphrase.
      this.pending = null
      this.endSetup()
      return Promise.resolve()
    }
    if (!this.session || this.state.kind !== 'open') return Promise.resolve()
    this.setup = null
    this.emit({ kind: 'loading', reason: 'locking' })
    return this.run(() => this.lockNow())
  }

  private async lockNow() {
    if (!this.session || !this.snapshot) {
      // An operation ahead in the queue turned encryption off.
      if (this.snapshot) this.reopen({ kind: 'saved' })
      return
    }
    this.emit({ kind: 'loading', reason: 'locking' })
    // Capture panels hand over their last summary while they unmount.
    await new Promise(resolve => setTimeout(resolve, 0))
    const failure = await this.flush().then(() => null, toStoreError)
    if (failure) {
      try {
        this.held = {
          envelope: await this.sealCurrent(),
          generation: this.generation,
          uncertain: this.uncertain.map(({ form, written }) => form === 'vault' ? written as string : null),
          added: null,
        }
      } catch {
        // Neither storable nor sealable: staying open is the only way not to lose it.
        this.reopen({ kind: 'failed', error: failure })
        return
      }
    }
    this.drop()
    this.source = null
    this.emit({ kind: 'locked', form: 'vault', unsaved: this.held !== null, missed: this.missed })
  }

  // Deleting and exporting

  /** Deletes the records everywhere and reports each place that still holds some. */
  clear(): Promise<ClearResult> {
    // At once, so that no save still waiting in the queue writes them back.
    this.drop()
    this.held = null
    this.emit({ kind: 'loading', reason: 'clearing' })
    return this.run(async () => {
      this.drop()
      const { backend, storage } = this.options
      let { leftovers, remnants } = residueOf(await backend.clear().catch((cause: unknown) => ({ leftovers: [toStoreError(cause).message] })))
      try {
        this.removeOldWeb()
        storage.removeItem(lockoutStorageKey)
      } catch { /* checked below */ }
      leftovers.push(...Object.keys(rawOldWebState(storage)))
      await this.loadNow()
      if (!leftovers.length && !(this.snapshot && !snapshotHasData(this.snapshot)) && remnants !== 'linked') remnants = 'records'
      await this.resetting
      return { leftovers, remnants, ...(this.webTraces ? { webTraces: true as const } : {}) }
    })
  }

  /** Whatever is stored, unread and unchanged, for the user to keep when it cannot be opened. */
  async exportRaw(): Promise<string> {
    const { backend, storage } = this.options
    const main = await backend.load().catch((cause: unknown) => ({ error: toStoreError(cause).message }))
    const { held } = this
    const complete = held && 'generation' in main && (main.generation === held.generation || (main.envelope !== null && held.uncertain.includes(main.envelope)))
    // Ids: `unsaved` counts only for these, the rest is newer in `main`. Null: it holds everything. Absent: not known.
    const unsavedAdded = held?.added ?? (complete ? null : undefined)
    const state = storage.getItem(webStateKey)
    // Compact, because a full vault must stay below the size limit for exports.
    return JSON.stringify({ format: 'tacitweave-raw-state-v1', exportedAt: new Date().toISOString(), main, ...(held ? { unsaved: held.envelope, unsavedAdded } : {}), browser: { ...rawOldWebState(storage), ...(state === null ? {} : { [webStateKey]: state }) } })
  }
}

export function createLocalStore(): LocalStore {
  const storage = window.localStorage
  const desktop = isTauriRuntime()
  const store = new LocalStore({ storage, backend: desktop ? hostBackend : webBackend(storage), ...(desktop ? { resetWeb: place => resetWebStorage(place, clearWebData) } : {}) })
  if (!desktop) window.addEventListener('storage', event => { if (event.key === webStateKey || event.key === null) void store.externalChange() })
  window.addEventListener('beforeunload', event => { if (store.hasUnsavedChanges) event.preventDefault() })
  return store
}
