// SPDX-FileCopyrightText: 2026 Inceptless <support@inceptless.com>
// SPDX-License-Identifier: AGPL-3.0-or-later
import { toStoreError } from './store-error'

const messages: Record<string, string> = {
  wrong_secret: '口令或恢复密钥不正确。',
  too_short: '口令太短。',
  too_long: '口令太长（最多 256 个字符）。',
  digits_only: '纯数字口令至少需要 12 位。',
  repetitive: '口令重复太多，请换一个。',
  sequence: '口令是连续字符，请换一个。',
  common: '这是常见口令，请换一个。',
  mismatch: '两次输入的口令不一致。',
  blocked: '尝试次数过多，请稍后再试。',
  corrupt: '数据已损坏，无法读取。原始内容没有改动。',
  unsupported: '数据由较新或未知的版本写入，这个版本不能打开。原始内容没有改动。',
  generation_conflict: '另一个窗口已经修改了数据。',
  state_conflict: '当前状态不允许这个操作，请重新读取数据。',
  quota: '浏览器存储空间不足。',
  quota_old_copy: '旧版数据仍占用浏览器空间，重试也无法写入。请先导出，再删除全部本机数据，然后导入刚才的文件。',
  held_lost: '锁定期间，另一个窗口更换了口令，一条还没写入的记录无法取回。请再次解锁。',
  legacy_migration_failed: '旧版本的数据库没能导入。原文件没有改动。',
  disk_full: '磁盘空间不足。',
  no_records: '这个文件里没有可以读取的记录。',
  too_large: '数据超过大小上限。',
  database_busy: '数据库正被另一个窗口使用，请稍后重试。',
  rng_failure: '系统随机数不可用，没有加密任何内容。',
  not_confirmed: '写入后无法确认内容一致。请不要关闭应用，重试或导出。',
}
const aliases: Record<string, string> = {
  policy: 'unsupported', unsupported_envelope: 'unsupported', database_corrupt: 'corrupt', payload_too_large: 'too_large',
  revision_rollback: 'generation_conflict', vault_present: 'state_conflict', retry: 'generation_conflict', cancelled: 'state_conflict', locked: 'state_conflict',
}

/** Chinese source text for t(). `detail` is the technical part, shown as it is. */
export function describeError(cause: unknown): { text: string; detail: string } {
  const { code, detail } = toStoreError(cause)
  const key = code === 'weak_secret' || (code === 'policy' && detail === 'too_large') ? detail : aliases[code] ?? code
  return key in messages ? { text: messages[key], detail: '' } : { text: '操作没有完成。', detail: detail ? `${code}: ${detail}` : code }
}
