import type { TFunction } from 'i18next'
import type { EmbeddedBrowserAgentApproval } from './embedded-browser'

const CLICK_REASON_PATTERN = /^AI wants to click "(.+)"\.$/
const NATIVE_CLICK_REASON_PATTERN = /^Click browser position \((\d+), (\d+)\)\?$/
const UPLOAD_FILE_REASON_PATTERN = /^Allow this page to access the local file (.+)\?$/
const CLEAR_DATA_REASON_PATTERN = /^Clear browser data: (.+)\?$/

export function formatBrowserAgentActionLabel(t: TFunction, action: string | null): string {
  switch (action) {
    case 'open':
    case 'navigate':
      return t('workbench.browser_agent_action_open')
    case 'inspect':
      return t('workbench.browser_agent_action_inspect')
    case 'waitFor':
      return t('workbench.browser_agent_action_wait')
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

export function formatBrowserAgentApprovalReason(
  t: TFunction,
  approval: EmbeddedBrowserAgentApproval | null,
  fallbackMessage?: string | null
): string | null {
  if (!approval) return null
  const raw = approval.reason?.trim() ?? ''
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
