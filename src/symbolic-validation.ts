// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import type { Encounter } from './encounter'

export function validateSymbolic(encounter: Encounter) {
  const plan = encounter.innerPlan
  if (!plan) return '这次相遇没有内在景观计划，暂时无法进入。'
  if (plan.format !== 'encounter' && plan.format !== 'space' && plan.format !== 'open') return '这次内在景观的形式暂不支持。'
  if (!Number.isFinite(plan.durationSec) || plan.durationSec <= 0) return '这次内在景观的时长无效。'
  return undefined
}
