// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { invoke } from '@tauri-apps/api/core'
import { rawOldWebState, settingKeys, webTracesMarker, type StorageLike } from './storage-migration'

/** Everything the WebView stores, localStorage included. Records are not kept there. */
const clearData = () => invoke<void>('clear_web_data')

/**
 * A deleted value stays readable in the free pages of the file that WebKit keeps
 * localStorage in, and the page cannot make WebKit compact it. So the host lets
 * the WebView delete all its data, and the settings are written again.
 *
 * It must never run while an old copy is still there: that may be the only one.
 * True only if the marker was seen to disappear.
 */
export async function resetWebStorage(storage: StorageLike, clearWebData: () => Promise<void> = clearData, wait = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms) })): Promise<boolean> {
  if (Object.keys(rawOldWebState(storage)).length) return false
  const kept = settingKeys().flatMap(key => { const value = storage.getItem(key); return value === null ? [] : [[key, value]] })
  try {
    storage.setItem(webTracesMarker, '1')
    await clearWebData()
    // The WebView does not tell the host when it is done.
    for (let waited = 0; storage.getItem(webTracesMarker) !== null && waited < 5_000; waited += 50) await wait(50)
    const done = storage.getItem(webTracesMarker) === null
    // A setting changed in the meantime is newer.
    for (const [key, value] of kept) if (storage.getItem(key) === null) storage.setItem(key, value)
    return done
  } catch { return false }
}
