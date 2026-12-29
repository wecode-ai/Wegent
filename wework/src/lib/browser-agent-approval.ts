import type { TFunction } from 'i18next'
import type { EmbeddedBrowserAgentApproval } from './embedded-browser'

const CLICK_REASON_PATTERN = /^AI wants to click "(.+)"\.$/
const NATIVE_CLICK_REASON_PATTERN = /^Click browser position \((\d+), (\d+)\)\?$/
const UPLOAD_FILE_REASON_PATTERN = /^Allow this page to access the local file (.+)\?$/
const CLEAR_DATA_REASON_PATTERN = /^Clear browser data: (.+)\?$/

export function formatBrowserAgentActionLabel(t: TFunction, action: string | null): string {
  switch (action) {
    case 'newTab':
    case 'open':
    case 'navigate':
      return t('workbench.browser_agent_action_open')
    case 'inspect':
      return t('workbench.browser_agent_action_inspect')
    case 'waitFor':
      return t('workbench.browser_agent_action_wait')
    case 'clipboard':
    case 'webTools':
    case 'callWebTool':
    case 'saveAssets':
    case 'export':
    case 'exportDocument':
    case 'exportSubtitles':
    case 'history':
    case 'pointer':
    case 'closeTab':
    case 'close':
      return t('workbench.browser_agent_action_' + action)
    case 'click':
    case 'nativeClick':
      return t('workbench.browser_agent_action_click')
    case 'typeText':
    case 'type':
    case 'fill':
      return t('workbench.browser_agent_action_fill')
    case 'hover':
      return t('workbench.browser_agent_action_hover')
    case 'press':
      return t('workbench.browser_agent_action_press')
    case 'scroll':
    case 'scrollIntoView':
      return t('workbench.browser_agent_action_scroll')
    case 'screenshot':
      return t('workbench.browser_agent_action_screenshot')
    case 'uploadFile':
      return t('workbench.browser_agent_action_upload')
    case 'clearData':
      return t('workbench.browser_agent_action_clear_data')
    default:
      return t('workbench.browser_agent_action_generic')
  }
}

function siteApprovalReason(t: TFunction, target: Record<string, unknown>) {
  const { origin, operation, permission, clipboardAction } = target
  const site = origin && origin !== '*' ? String(origin) : t('workbench.browser_approval_scope_all')
  if (operation === 'history')
    return t('workbench.browser_approval_history', { limit: target.limit })
  if (operation === 'webTools') return t('workbench.browser_approval_tools', { origin: site })
  if (operation === 'callWebTool') {
    const base = t('workbench.browser_approval_tool_call', { origin: site, name: target.name })
    const args =
      typeof target.arguments === 'string' && target.arguments.trim() ? target.arguments : null
    return args
      ? `${base}\n${t('workbench.browser_approval_tool_args', { arguments: args })}`
      : base
  }
  if (
    operation === 'clipboard' &&
    ['read', 'write', 'clear', 'copy', 'paste'].includes(String(clipboardAction))
  ) {
    return t('workbench.browser_approval_clipboard_' + clipboardAction, { origin: site })
  }
  if (operation === 'saveAssets' && Array.isArray(target.assetNames)) {
    const names = target.assetNames
    const summary = names.slice(0, 3).join('\n')
    const more =
      names.length > 3 ? t('workbench.browser_approval_more_files', { total: names.length }) : ''
    return [
      t('workbench.browser_approval_assets', { origin: site, total: target.requested }),
      summary,
      more,
    ]
      .filter(Boolean)
      .join('\n')
  }
  if (operation === 'exportDocument' || operation === 'exportSubtitles') {
    const format = String(target.format).toUpperCase()
    if (operation === 'exportDocument') {
      const sheet = format === 'CSV' || format === 'TSV'
      return t(
        sheet ? 'workbench.browser_approval_worksheet' : 'workbench.browser_approval_document',
        { origin: site, format }
      )
    }
    return t('workbench.browser_approval_subtitles', {
      origin: site,
      format,
      language: target.language ?? t('workbench.browser_approval_caption_default'),
    })
  }
  if (operation === 'export') return t('workbench.browser_approval_pdf', { origin: site })
  return t('workbench.browser_approval_site', {
    origin: site,
    operation: t('workbench.browser_perm_' + String(permission)),
  })
}

function pointerApprovalReason(t: TFunction, target: Record<string, unknown>) {
  const { button, gesture, modifiers } = target
  const start = target.start as { x: number; y: number } | undefined
  const end = target.end as { x: number; y: number } | undefined
  if (!start || !end || !gesture || !button) return null
  const keys = ['Alt', 'Control', 'Meta', 'Shift'].filter(
    (_, i) => (Number(modifiers) & (1 << i)) !== 0
  )
  const action = t('workbench.browser_pointer_' + gesture)
  const inputs = keys
    .concat(gesture === 'move' ? [] : [t('workbench.browser_pointer_' + button)])
    .join(' + ')
  const point = (p: typeof start) => `(${p.x}, ${p.y})`
  const location = gesture === 'drag' ? point(start) + ' → ' + point(end) : point(start)
  return t('workbench.browser_approval_pointer', {
    action,
    keys: inputs ? ' (' + inputs + ')' : '',
    location,
  })
}

export function formatBrowserAgentApprovalReason(
  t: TFunction,
  approval: EmbeddedBrowserAgentApproval | null,
  fallbackMessage?: string | null
): string | null {
  if (!approval) return null
  const raw = approval.reason?.trim() ?? ''
  if (approval.target && typeof approval.target === 'object') {
    const target = approval.target as Record<string, unknown>
    if (Array.isArray(target.kinds) && typeof target.range === 'string') {
      const categories = target.kinds.map(kind => t('workbench.browser_data_' + String(kind)))
      return t('workbench.browser_approval_clear_range', {
        range: t('workbench.browser_range_' + target.range),
        categories: categories.join(' / '),
      })
    }
    if (raw === 'Site access') return siteApprovalReason(t, target)
    if (approval.actionKind === 'pointer') return pointerApprovalReason(t, target) ?? raw
  }
  if (raw === 'This website requires confirmation before interacting.')
    return t('workbench.browser_approval_write')
  if (raw === 'Close this browser tab?') return t('workbench.browser_approval_close')
  const dialogPrefix = 'Accept the matching page dialog after clicking? '
  if (raw.startsWith(dialogPrefix)) {
    const target =
      approval.target && typeof approval.target === 'object'
        ? (approval.target as Record<string, unknown>)
        : null
    const message =
      typeof target?.dialogText === 'string' ? target.dialogText : raw.slice(dialogPrefix.length)
    const base = t('workbench.browser_approval_dialog', { message })
    return typeof target?.promptText === 'string'
      ? `${base}\n${t('workbench.browser_approval_dialog_prompt', { text: target.promptText })}`
      : base
  }
  if (raw === 'AI is about to enter sensitive credentials or verification text.') {
    return t('workbench.browser_agent_approval_reason_sensitive_input')
  }
  if (raw === 'AI is about to change a sensitive form field.') {
    return t('workbench.browser_agent_approval_reason_sensitive_field')
  }
  const clickMatch = raw.match(CLICK_REASON_PATTERN)
  if (clickMatch?.[1]) {
    return t('workbench.browser_agent_approval_reason_click', { target: clickMatch[1] })
  }
  const nativeClickMatch = raw.match(NATIVE_CLICK_REASON_PATTERN)
  if (nativeClickMatch?.[1] && nativeClickMatch?.[2]) {
    return t('workbench.browser_agent_approval_reason_native_click', {
      x: nativeClickMatch[1],
      y: nativeClickMatch[2],
    })
  }
  const uploadMatch = raw.match(UPLOAD_FILE_REASON_PATTERN)
  if (uploadMatch?.[1]) {
    return t('workbench.browser_agent_approval_reason_upload', { path: uploadMatch[1] })
  }
  const clearDataMatch = raw.match(CLEAR_DATA_REASON_PATTERN)
  if (clearDataMatch?.[1]) {
    return t('workbench.browser_agent_approval_reason_clear_data', { kinds: clearDataMatch[1] })
  }
  return raw || fallbackMessage || t('workbench.browser_agent_approval_reason')
}

export function formatBrowserAgentApprovalTarget(target: unknown): string | null {
  if (!target || typeof target !== 'object' || Array.isArray(target)) return null
  const record = target as Record<string, unknown>
  if (typeof record.name === 'string' && record.name.trim()) {
    return record.name.trim()
  }
  if (typeof record.path === 'string' && record.path.trim()) {
    return record.path.trim()
  }
  if (Array.isArray(record.kinds)) {
    const kinds = record.kinds.filter(
      (item): item is string => typeof item === 'string' && item.length > 0
    )
    if (kinds.length > 0) return kinds.join(', ')
  }
  return null
}

export function formatBrowserAgentApprovalPage(approval: EmbeddedBrowserAgentApproval): {
  display: string
  fullUrl: string | null
} | null {
  const rawUrl = typeof approval.pageUrl === 'string' ? approval.pageUrl.trim() : ''
  const rawTitle = typeof approval.pageTitle === 'string' ? approval.pageTitle.trim() : ''
  if (rawUrl) {
    try {
      const parsed = new URL(rawUrl)
      if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
        const cleanPath = parsed.pathname === '/' ? '' : parsed.pathname
        return {
          display: `${parsed.host}${cleanPath}`,
          fullUrl: `${parsed.origin}${parsed.pathname}`,
        }
      }
    } catch {
      // Ignore malformed URLs and fall back to title if present.
    }
  }
  if (rawTitle) {
    return { display: rawTitle, fullUrl: null }
  }
  return null
}
