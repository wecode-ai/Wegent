import { parseChangeRequestUrl } from '@wegent/collaboration'
import { standInState } from '@/features/notifications/standInNotifications'
import type { RuntimeTaskReminderItem } from '@/features/workbench/runtimeTaskReminders'
import { activityOutcome } from './standInReportModel'

export function handoffPreview(content: string) {
  return content
    .slice(0, 512)
    .trim()
    .replace(/^【(?:需要接手|重大风险)】|^\[(?:Needs owner|Material risk)\]/, '')
    .trimStart()
    .split(/\r?\n/, 1)[0]
    .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
    .replace(/\*\*|`/g, '')
    .trim()
}

export const handoffTextLimit = 4096

// A clipped instruction can lose a restriction. Only offer complete lines,
// and never infer a unique PR link from a partial response.
export function handoffSuggestions(content: string, truncated = false) {
  const partial = truncated || content.length > handoffTextLimit
  const prefix = content.slice(0, handoffTextLimit)
  const text = partial ? prefix.slice(0, prefix.lastIndexOf('\n') + 1) : prefix
  const choices = new Map<string, string>()
  for (const line of text.split(/\r?\n/, 32)) {
    const match = /^(?:【建议操作】|\[Suggested action\])\s*([^|｜]+)[|｜](.+)$/u.exec(line)
    if (!match || /[\p{Cc}\p{Cf}]/u.test(line)) continue
    const label = match[1].trim()
    const draft = match[2].trim()
    if (label && label.length <= 40 && draft && draft.length <= 280 && !choices.has(label))
      choices.set(label, draft)
    if (choices.size === 3) break
  }
  let change: ReturnType<typeof parseChangeRequestUrl> = null
  const links = partial ? '' : text
  for (const [, url] of links.matchAll(/\]\((https:\/\/[^\s)]+)\)/gu)) {
    const target = parseChangeRequestUrl(url)
    if (!target) continue
    if (change && change.key !== target.key) {
      change = null
      break
    }
    change = target
  }
  return { choices: [...choices].map(([label, draft]) => ({ label, draft })), change }
}

export function handoffState(item: RuntimeTaskReminderItem, expected?: number) {
  const state = standInState(item)
  const handle = item.task.runtimeHandle
  const run = handle?.standInLastRun
  const ended = Array.isArray(run) && Number.isSafeInteger(run[1]) ? Number(run[1]) : 0
  const status = activityOutcome(item, state) ?? state.status
  const current = ended > 0 && (expected == null || expected === ended)
  const pending =
    current &&
    (status === 'needs_owner' ||
      status === 'risk' ||
      status === 'unconfirmed' ||
      (status === 'failed' && Array.isArray(run) && run[3] === 'failed'))
  return { status, ended, current, pending }
}
