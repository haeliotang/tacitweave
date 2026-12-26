// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { CaptureProvenance } from './capture'

/** Deduplicate by captureId with the newest record first. */
export function addCaptureProvenance(captures: CaptureProvenance[], capture: CaptureProvenance): CaptureProvenance[] {
  return [capture, ...captures.filter(item => item.captureId !== capture.captureId)]
    .sort((left, right) => Date.parse(right.createdAt) - Date.parse(left.createdAt))
}

export function removeCaptureProvenance(captures: CaptureProvenance[], captureId: string): CaptureProvenance[] {
  return captures.filter(item => item.captureId !== captureId)
}
