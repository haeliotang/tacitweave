// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { createEnvelope, envelopeFormat, isLegacyPayload, openEnvelope, openLegacy } from './crypto'
import { datasetToSnapshot, type LocalDataset, type LocalSnapshot } from './local-dataset'

const isEnvelope = (value: unknown) => Boolean(value) && typeof value === 'object' && (value as Record<string, unknown>).format === envelopeFormat

/** True for any backup that needs a passphrase, including one this build turns out not to support. */
export const isEncryptedBackup = (value: unknown) => isEnvelope(value) || isLegacyPayload(value, 'backup')

export async function encryptBackup(dataset: LocalDataset, passphrase: string): Promise<string> {
  const { envelope } = await createEnvelope(dataset, { purpose: 'portable-backup', passphrase, recovery: false })
  return JSON.stringify(envelope, null, 2)
}

export async function decryptBackup(value: unknown, passphrase: string): Promise<LocalSnapshot> {
  return datasetToSnapshot(isEnvelope(value)
    ? (await openEnvelope(value, { kind: 'passphrase', value: passphrase }, 'portable-backup')).value
    : await openLegacy(value, passphrase, 'backup'))
}
