import { BrowserWindow, dialog, type MessageBoxOptions } from 'electron'
import { readNativeDialogCopy } from './native-dialog-copy.js'

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid assistant calendar preview')
  }
  return value as Record<string, unknown>
}

// Keep untrusted labels and instructions visibly quoted, including line breaks
// and direction controls that could otherwise impersonate a permission notice.
function literal(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid assistant calendar text')
  return JSON.stringify(value).replace(
    /[\u0085\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/g,
    character => '\\u' + character.charCodeAt(0).toString(16).padStart(4, '0')
  )
}

type Translate = (key: string) => string

const maxReviewHours = 24

function timing(preview: Record<string, unknown>, text: Translate): string {
  const schedule = object(preview.schedule)
  const timezone = literal(preview.timezone)
  if (schedule.type === 'one_time') return literal(schedule.execute_at) + ' · ' + timezone
  if (schedule.type === 'cron') {
    const filter = schedule.workdayOnly === true ? ' · ' + text('workdays') : ''
    return 'Cron ' + literal(schedule.expression) + ' · ' + timezone + filter
  }
  if (
    schedule.type === 'interval' &&
    Number.isSafeInteger(schedule.value) &&
    ['minutes', 'hours', 'days'].includes(String(schedule.unit))
  ) {
    return (
      text('interval') +
      ' ' +
      String(schedule.value) +
      ' ' +
      text(String(schedule.unit)) +
      ' · ' +
      timezone
    )
  }
  throw new Error('Unknown assistant calendar trigger')
}

function reviewDestination(preview: Record<string, unknown>, text: Translate): string[] {
  const project = preview.reviewProjectId
  const profile = preview.reviewProfile
  const locale = preview.reviewLocale
  const rule = preview.reviewAutomationId
  if (
    typeof project !== 'string' ||
    !/^[1-9][0-9]{0,18}$/.test(project) ||
    BigInt(project) > 9223372036854775807n ||
    typeof profile !== 'string' ||
    typeof locale !== 'string' ||
    (rule !== undefined && (typeof rule !== 'string' || !/^[A-Za-z0-9_-]{1,64}$/.test(rule)))
  ) {
    throw new Error('Invalid assistant calendar review destination')
  }
  const destination = [text('project') + ' · ' + project]
  if (typeof preview.reviewProjectName === 'string' && preview.reviewProjectName.trim()) {
    destination.unshift(text('project_name') + ' · ' + literal(preview.reviewProjectName))
  }
  destination.push(text('profile') + ' · ' + text('profile_' + profile))
  destination.push(text('locale') + ' · ' + text('locale_' + locale))
  if (rule !== undefined) destination.push(text('rule') + ' · ' + rule)
  return [...destination, text('share')]
}

function history(preview: Record<string, unknown>, text: Translate): string[] {
  const selected = preview.historyConversations
  if (!Array.isArray(selected)) throw new Error('Invalid assistant calendar history')
  const project = preview.reviewProjectId
  const hours = preview.historyWindowHours
  if (
    project === null &&
    ['reviewProfile', 'reviewLocale', 'reviewAutomationId'].some(key => key in preview)
  ) {
    throw new Error('Missing assistant calendar review project')
  }
  if (hours !== null) {
    if (
      typeof hours !== 'number' ||
      !Number.isSafeInteger(hours) ||
      hours < 1 ||
      hours > maxReviewHours ||
      selected.length
    ) {
      throw new Error('Invalid assistant calendar review window')
    }
    const template = text('rolling')
    if (!template.includes('{{hours}}')) throw new Error('Missing assistant calendar review window')
    const rolling = template.replace('{{hours}}', String(hours))
    return project === null
      ? [rolling, text('private')]
      : [rolling, ...reviewDestination(preview, text)]
  }
  if (project !== null) throw new Error('Missing assistant calendar review window')
  if (!selected.length) return [text('none')]
  return [
    text('selected'),
    ...selected.map(item => {
      if (item === null && preview.enabled === false) return text('unavailable')
      const conversation = object(item)
      return literal(conversation.title) + ' · ' + literal(conversation.conversationId)
    }),
  ]
}

// Native alert detail can extend past the visible screen. Preserve every
// character, and offer the write action only on the last page.
function pages(lines: string[]): string[] {
  const result: string[] = []
  let page = ''
  for (const line of lines) {
    const parts = line.match(/[\s\S]{1,320}/gu) ?? []
    for (const part of parts) {
      if (page && page.length + part.length > 320) {
        result.push(page)
        page = ''
      }
      page = page ? page + '\n' + part : part
    }
  }
  if (page) result.push(page)
  return result
}

export function assistantScheduleDialogs(
  preview: Record<string, unknown>,
  copy: Record<string, string>
): MessageBoxOptions[] {
  const text = (key: string) => {
    const value = copy['assistant_schedule_native_' + key]
    if (!value) throw new Error('Missing native assistant schedule translation')
    return value
  }
  const action = preview.operation
  if (
    (action !== 'create' && action !== 'update') ||
    !copy.cancel ||
    ['enabled', 'assistantEnabled', 'automatic', 'askBeforeAct'].some(
      key => typeof preview[key] !== 'boolean'
    )
  ) {
    throw new Error('Invalid assistant calendar action')
  }
  const details = pages([
    text('assistant') + ' · ' + literal(preview.roleName) + ' (' + literal(preview.roleId) + ')',
    text('purpose') + ' · ' + literal(preview.title),
    timing(preview, text),
    text(preview.enabled ? 'active' : 'paused'),
    ...(!preview.assistantEnabled || !preview.automatic ? [text('inactive')] : []),
    ...(preview.askBeforeAct ? [text('ask')] : []),
    ...history(preview, text),
    text('task') + ' · ' + literal(preview.message),
  ])
  return details.map((detail, index) => ({
    type: 'warning',
    message:
      text(action + '_title') +
      (details.length > 1 ? ' (' + (index + 1) + '/' + details.length + ')' : ''),
    detail,
    buttons: [copy.cancel, text(index < details.length - 1 ? 'next' : action)],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  }))
}

export async function confirmAssistantSchedule(raw: unknown, connection: AbortSignal) {
  const preview = object(raw)
  const remaining = preview.remainingMs
  if (
    typeof remaining !== 'number' ||
    !Number.isSafeInteger(remaining) ||
    remaining <= 0 ||
    remaining > 45_000
  )
    return false
  const signal = AbortSignal.any([connection, AbortSignal.timeout(remaining)])
  const options = assistantScheduleDialogs(preview, await readNativeDialogCopy())
  // An unparented message box runs synchronously on macOS and cannot be
  // withdrawn on expiry, account invalidation or socket loss.
  const parent =
    BrowserWindow.getFocusedWindow() ??
    BrowserWindow.getAllWindows().find(window => !window.isDestroyed() && window.isVisible())
  if (!parent) return false
  for (const page of options) {
    if (signal.aborted || parent.isDestroyed()) return false
    const result = await dialog.showMessageBox(parent, { ...page, signal })
    if (result.response !== 1) return false
  }
  return !signal.aborted
}
