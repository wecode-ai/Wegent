import type { NormalizedRuntimeMessage } from '@wegent/chat-core/runtime'
import { parseChangeRequestUrl } from '../../../../packages/collaboration/src/changeRequestUrl'
import { standInState } from '../notifications/standInTaskState'
import type { RuntimeTaskReminderItem } from '../workbench/runtimeTaskLifecycle/types'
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

// Status and actions come from the run record. Only remove duplicated display tags.
export function progressPreview(content: string) {
  return content
    .trim()
    .slice(0, 480)
    .replace(
      /^【(?:AI处理中|等待对方|等待结果|等待(?:回复|事件)：[^】\r\n]{1,64})】|^\[(?:AI in progress|Waiting for reply|Awaiting result|Awaiting (?:reply|event): [^\]\r\n]{1,64})\]/u,
      ''
    )
    .trimStart()
}

export const handoffTextLimit = 4096

type ReportMessage = Pick<
  NormalizedRuntimeMessage,
  'role' | 'content' | 'createdAt' | 'contentTruncated' | 'content_truncated'
> & { created_at?: string | number | null }

export function reportReply(
  messages: readonly ReportMessage[],
  start: number | undefined,
  end: number
) {
  for (let index = messages.length - 1; start != null && index >= 0; index--) {
    const message = messages[index]
    if (message.role !== 'assistant' || !message.content?.trim()) continue
    const at = new Date(message.createdAt ?? message.created_at ?? 0).getTime()
    if (at >= start && at <= end)
      return {
        text: message.content.slice(0, handoffTextLimit),
        truncated: Boolean(
          message.contentTruncated ||
          message.content_truncated ||
          message.content.length > handoffTextLimit
        ),
      }
  }
  return { text: '', truncated: false }
}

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

function lastRunEnd(item: RuntimeTaskReminderItem) {
  const run = item.task.runtimeHandle?.standInLastRun
  return Array.isArray(run) && Number.isSafeInteger(run[1]) ? Number(run[1]) : 0
}

// A receipt without a stamp must never authorize a run that ended after it arrived.
export function receiptRun(item: RuntimeTaskReminderItem, stamp: unknown, createdAt: string) {
  if (stamp != null) return typeof stamp === 'number' && Number.isSafeInteger(stamp) ? stamp : 0
  const ended = lastRunEnd(item)
  return Date.parse(createdAt) >= ended ? ended : 0
}

export function handoffState(item: RuntimeTaskReminderItem, expected?: number) {
  const state = standInState(item)
  const run = item.task.runtimeHandle?.standInLastRun
  const ended = lastRunEnd(item)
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
