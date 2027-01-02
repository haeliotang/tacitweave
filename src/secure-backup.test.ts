// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { describe, expect, it } from 'vitest'
import legacyVectors from './crypto/vectors/legacy-v0.1.5.json'
import { decryptBackup, encryptBackup, isEncryptedBackup } from './secure-backup'
import { localDatasetFromSnapshot, type LocalDataset } from './local-dataset'

const passphrase = 'correct horse battery'
const dataset: LocalDataset = localDatasetFromSnapshot({
  motifs: [],
  relationships: [],
  field: { version: 'field-layout-v1', positions: { 'motif:a': { x: 0.5, y: 0.5 } }, links: [] },
}, '2026-11-04T00:00:00.000Z')

describe('encrypted backup', () => {
  it('round-trips a dataset and tells wrong passphrase, damage and newer version apart', async () => {
    const text = await encryptBackup(dataset, passphrase)
    expect(text).not.toContain('motif')
    const backup = JSON.parse(text) as { version: number; payload: { ciphertext: string } }
    expect(backup).toMatchObject({ format: 'tacitweave-envelope', version: 2, purpose: 'portable-backup' })
    expect(isEncryptedBackup(backup)).toBe(true)
    expect((await decryptBackup(backup, passphrase)).field).toEqual(dataset.field)
    await expect(decryptBackup(backup, 'wrong passphrase')).rejects.toMatchObject({ code: 'wrong_secret' })
    const first = backup.payload.ciphertext[0] === 'A' ? 'B' : 'A'
    await expect(decryptBackup({ ...backup, payload: { ...backup.payload, ciphertext: first + backup.payload.ciphertext.slice(1) } }, passphrase)).rejects.toMatchObject({ code: 'corrupt' })
    await expect(decryptBackup({ ...backup, version: 3 }, passphrase)).rejects.toMatchObject({ code: 'unsupported' })
  }, 30_000)

  it('requires a passphrase of at least 15 characters', async () => {
    await expect(encryptBackup(dataset, 'fourteen chars')).rejects.toMatchObject({ code: 'weak_secret' })
  })

  it('opens a v0.1.5 backup', async () => {
    const { payload, secret } = legacyVectors.backup
    expect(isEncryptedBackup(payload)).toBe(true)
    expect((await decryptBackup(payload, secret)).field).toEqual(legacyVectors.snapshot.field)
    await expect(decryptBackup(payload, 'wrong passphrase')).rejects.toMatchObject({ code: 'wrong_secret' })
  })

  it('does not take other files for a backup', () => {
    for (const value of [null, [], { format: 'nope' }, dataset]) expect(isEncryptedBackup(value)).toBe(false)
  })
})
