import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  isRestrictedSchemeUrl,
  siteAccessOrigin,
  type SitePermission,
  type SiteDecision,
} from '../shared/browser-profile.js'
import type { EmbeddedBrowserManager } from './embedded-browser-manager.js'
import { sameTargetPage } from './browser-approved-targets.js'
import { workspaceExportTarget } from './browser-workspace-export.js'
import { subtitleOptions } from './browser-subtitles.js'

interface AccessRequest {
  action: string
  url?: string
  options?: Record<string, unknown>
}

const localActions = new Set([
  'status',
  'tabs',
  'capabilities',
  'finishTabs',
  'hidePanel',
  'clearData',
  'batch',
  'nativeInputProbe',
])
const reads = new Set([
  'navigate',
  'newTab',
  'open',
  'back',
  'forward',
  'reload',
  'inspect',
  'locate',
  'evaluate',
  'waitFor',
  'screenshot',
  'console',
  'axProbe',
  'present',
  'assets',
  'pageState',
  'tab',
  'selectTab',
  'handoff',
  'resize',
])
const sensitive = new Set(['clipboard', 'webTools', 'history'])
export const fileActions = new Set(['saveAssets', 'export', 'exportDocument', 'exportSubtitles'])

function operation(request: AccessRequest): SitePermission {
  if (request.action === 'uploadFile') return 'upload'
  if (request.options?.expect === 'download' || fileActions.has(request.action)) return 'download'
  if (request.action === 'clipboard') return 'clipboard'
  if (request.action === 'webTools' || request.action === 'callWebTool') return 'webTools'
  if (request.action === 'history') return 'history'
  return reads.has(request.action) ? 'browse' : 'interact'
}

export function siteDenied(message = 'This website or operation is blocked by browser settings.') {
  return { ok: false, error: { code: 'site_denied', message, recoverable: false } }
}

export const MAX_WEB_TOOL_ARGUMENTS_CHARS = 4000

function serializeWebToolArguments(
  value: unknown
): { ok: true; text: string } | { ok: false; reason: 'invalid' | 'too_large' } {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, reason: 'invalid' }
  }
  try {
    const raw = JSON.stringify(value)
    if (!raw) return { ok: false, reason: 'invalid' }
    if (raw.length > MAX_WEB_TOOL_ARGUMENTS_CHARS) return { ok: false, reason: 'too_large' }
    return { ok: true, text: raw.replace(/[\p{Cc}\p{Cf}]/gu, ' ') }
  } catch {
    return { ok: false, reason: 'invalid' }
  }
}

const isEmptyBootstrapUrl = (url?: string | null) => !url || url === 'about:blank'

function siteAccessScope(url: string): string {
  const origin = siteAccessOrigin(url)
  if (origin) return origin
  try {
    const parsed = new URL(url)
    if (parsed.protocol === 'file:') {
      try {
        return pathToFileURL(fileURLToPath(parsed)).href
      } catch {
        return parsed.href
      }
    }
  } catch {
    // Fall through to the opaque wildcard scope.
  }
  return '*'
}

/** Bridge navigation accepts the browser's supported URL schemes. */
function isSafeBridgeNavigation(destination?: string): boolean {
  if (!destination || destination === 'about:blank') return true
  try {
    const protocol = new URL(destination).protocol
    return protocol === 'file:' || protocol === 'about:' || Boolean(siteAccessOrigin(destination))
  } catch {
    return false
  }
}

function approvalScopeLabel(origin: string | null, destination?: string): string | null {
  if (origin) return origin
  if (!destination || isEmptyBootstrapUrl(destination)) return null
  try {
    const parsed = new URL(destination)
    if (parsed.protocol === 'file:') return `file://${parsed.pathname.slice(0, 240)}`
    return parsed.protocol.replace(/:$/, '')
  } catch {
    return null
  }
}

/** A read approval belongs only to its original site. Recheck redirects before returning any data. */
export function canReadSite(
  browser: EmbeddedBrowserManager,
  label: string,
  granted?: string | null
) {
  if (browser.handoff?.(label)) return false
  const currentUrl = browser.approvalPage(label)?.url ?? ''
  const current = siteAccessOrigin(currentUrl)
  if (!current && isRestrictedSchemeUrl(currentUrl)) return false
  if (!current && isEmptyBootstrapUrl(currentUrl)) return true
  if (siteAccessScope(currentUrl) === granted) return true
  try {
    return !['ask', 'block'].includes(browser.profile.rule(current ?? '*', 'browse'))
  } catch {
    return false
  }
}

export async function checkSiteAccess(
  browser: EmbeddedBrowserManager,
  label: string,
  request: AccessRequest,
  signal: AbortSignal,
  deadline?: number,
  assetNames?: string[]
) {
  if (localActions.has(request.action)) return { forceApproval: false }
  const page = browser.approvalPage(label)
  const destination = ['newTab', 'open', 'navigate'].includes(request.action)
    ? request.url
    : request.action === 'back' || request.action === 'forward'
      ? (browser.historyTargetUrl(label, request.action) ?? undefined)
      : page?.url
  const origin = request.action === 'history' ? '*' : siteAccessOrigin(destination ?? '')
  const permission = operation(request)
  if (!origin && isRestrictedSchemeUrl(destination ?? '')) return { failure: siteDenied() }
  if (!origin && fileActions.has(request.action)) return { failure: siteDenied() }
  if (
    ['open', 'navigate', 'newTab', 'back', 'forward'].includes(request.action) &&
    !isSafeBridgeNavigation(destination)
  ) {
    return {
      failure: siteDenied('Browser automation cannot open local files or unsafe URL schemes.'),
    }
  }
  if (
    ['open', 'navigate', 'back', 'forward'].includes(request.action) &&
    page?.url &&
    !isEmptyBootstrapUrl(page.url)
  ) {
    const currentOrigin = siteAccessOrigin(page.url)
    if (!currentOrigin && isRestrictedSchemeUrl(page.url)) return { failure: siteDenied() }
    try {
      const currentEffective = currentOrigin ?? '*'
      const currentBrowse = browser.profile.rule(currentEffective, 'browse')
      if (
        currentBrowse === 'block' ||
        (currentBrowse === 'ask' && currentEffective !== (origin ?? '*'))
      ) {
        return { failure: siteDenied() }
      }
    } catch {
      return {
        failure: siteDenied(
          'Browser permissions could not be read. Repair the local settings before using automation.'
        ),
      }
    }
  }
  if (!origin && !sensitive.has(permission) && isEmptyBootstrapUrl(destination)) {
    const version = browser.profile.version
    return {
      forceApproval: false,
      canRead: (target = label) =>
        browser.profile.version === version && canReadSite(browser, target, null),
    }
  }
  const effectiveOrigin = origin ?? '*'
  const grantScope = origin ?? siteAccessScope(destination ?? '')
  const profile = browser.profile
  const version = profile.version
  let permissionDecision, browseDecision
  let interaction: SiteDecision = 'inherit'
  try {
    browseDecision = permission === 'history' ? 'allow' : profile.rule(effectiveOrigin, 'browse')
    permissionDecision =
      permission === 'browse' ? browseDecision : profile.rule(effectiveOrigin, permission)
    if (
      (permission === 'download' && request.action === 'click') ||
      request.action === 'callWebTool' ||
      (request.action === 'clipboard' && request.options?.operation === 'paste')
    ) {
      interaction = profile.rule(effectiveOrigin, 'interact')
    }
  } catch {
    return {
      failure: siteDenied(
        'Browser permissions could not be read. Repair the local settings before using automation.'
      ),
    }
  }
  if (browseDecision === 'block' || permissionDecision === 'block' || interaction === 'block')
    return { failure: siteDenied() }
  let serializedWebToolArgs: string | undefined
  if (request.action === 'callWebTool') {
    const serialized = serializeWebToolArguments(request.options?.arguments)
    if (!serialized.ok) {
      return {
        failure: {
          ok: false,
          error: {
            code: 'invalid_arguments',
            message:
              serialized.reason === 'too_large'
                ? `Web tool arguments exceed the reviewable approval limit (${MAX_WEB_TOOL_ARGUMENTS_CHARS} characters).`
                : 'Web tool arguments must be a JSON object.',
            recoverable: false,
          },
        },
      }
    }
    serializedWebToolArgs = serialized.text
  }
  const plan =
    request.action === 'exportDocument'
      ? workspaceExportTarget(page?.url ?? '', request.options?.format)
      : request.action === 'exportSubtitles'
        ? subtitleOptions(request.options?.format, request.options?.language)
        : null
  if (plan && !plan.ok) return { failure: plan }
  const requireSitePrompt =
    (interaction === 'ask' && request.action !== 'click') ||
    browseDecision === 'ask' ||
    (permissionDecision === 'ask' && !['upload', 'interact'].includes(permission)) ||
    (sensitive.has(permission) && permissionDecision !== 'allow') ||
    request.action === 'callWebTool' ||
    (fileActions.has(request.action) && permissionDecision !== 'allow')
  const forceApproval =
    interaction === 'ask' ||
    (permissionDecision === 'ask' && ['upload', 'interact'].includes(permission)) ||
    (request.options?.expect === 'dialog' && request.options.accept === true) ||
    (!requireSitePrompt && (sensitive.has(permission) || fileActions.has(request.action)))
  if (requireSitePrompt) {
    const target = {
      permission,
      origin: approvalScopeLabel(origin, destination),
      operation: request.action,
      ...(plan
        ? { format: plan.format, ...('language' in plan ? { language: plan.language } : {}) }
        : {}),
      ...(request.action === 'callWebTool'
        ? {
            name: String(request.options?.name ?? '').slice(0, 160),
            ...(serializedWebToolArgs ? { arguments: serializedWebToolArgs } : {}),
          }
        : {}),
      ...(request.action === 'clipboard'
        ? { clipboardAction: String(request.options?.operation ?? '').slice(0, 32) }
        : {}),
      ...(request.action === 'saveAssets'
        ? {
            assetNames,
            requested: Array.isArray(request.options?.assetIds)
              ? request.options.assetIds.length
              : 0,
          }
        : {}),
      ...(request.action === 'history'
        ? { limit: Math.min(100, Math.max(1, Number(request.options?.limit) || 25)) }
        : {}),
    }
    const approval = browser.registerAgentApproval(
      label,
      request.action,
      {
        ok: false,
        error: { code: 'approval_required' },
        approval: { risk: 'high', actionKind: request.action, reason: 'Site access', target },
      },
      {
        pageUrl: origin ?? (isEmptyBootstrapUrl(destination) ? undefined : destination),
        pageTitle: page?.title,
      },
      deadline
    )
    if (!approval) return { failure: siteDenied() }
    const decision = browser.waitForAgentApproval(label, approval.approvalId, signal)
    browser.emitAgentState(label, 'needs_user', {
      action: request.action,
      errorCode: 'approval_required',
    })
    const response = await decision
    if (response !== 'approved' || signal.aborted)
      return {
        failure: {
          ok: false,
          error: {
            code: 'approval_' + response,
            message: 'Website access was not approved.',
            recoverable: false,
          },
        },
      }
    browser.emitAgentState(label, 'running', { action: request.action })
  }
  const valid = () => {
    if (profile.version !== version || browser.handoff?.(label)) return false
    const current = browser.approvalPage(label)
    return page ? !!current && sameTargetPage(page, current) : !current
  }
  if (!valid()) return { failure: siteDenied('The website or permissions changed before access.') }
  return {
    forceApproval,
    valid,
    permission,
    origin: grantScope,
    canRead: (target = label) =>
      profile.version === version && canReadSite(browser, target, grantScope),
    allowUpload: permission === 'upload' && permissionDecision === 'allow',
  }
}
