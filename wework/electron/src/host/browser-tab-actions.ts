import { randomUUID } from 'node:crypto'
import { describeTab, tabDocumentId } from './browser-tab-directory.js'
import type { EmbeddedBrowserManager } from './embedded-browser-manager.js'

export type BrowserRoute =
  | string
  | {
      owner: string
      tabId: string
      documentId?: string
    }

export interface TabRequest {
  action: string
  browserSessionId?: string
  tabId?: string
  documentId?: string
  options?: Record<string, unknown>
}

export function staleTab() {
  return {
    ok: false,
    error: {
      code: 'stale_tab',
      message:
        'This tab is closed, belongs to another task, or has changed documents. List the tabs and ask which page to use.',
    },
  }
}

export function routeLabel(browser: EmbeddedBrowserManager, route: BrowserRoute) {
  if (typeof route === 'string') return browser.activeLabel(route)
  const record = browser.tabs.get(route.owner, route.tabId)
  if (!record || (route.documentId && route.documentId !== tabDocumentId(record.tab))) return ''
  return record.tab.label
}

export function resolveOwner(browser: EmbeddedBrowserManager, base: string) {
  if (base !== 'workspace-browser') return base
  if (browser.tabs?.foregroundOwner) return browser.tabs.foregroundOwner
  const guest = browser.guestIdentity(browser.activeLabel(base))
  return guest == null ? base : (browser.tabs.byGuest(guest)?.owner ?? base)
}

export function tabActions(
  browser: EmbeddedBrowserManager,
  owner: string,
  label: string,
  request: TabRequest
) {
  const { action, browserSessionId, options } = request
  const active = browser.activeLabel(owner)
  if (action === 'tabs') {
    const visible = browser.profile.readable(
      browser.tabs.list(owner),
      ({ tab }) => tab.contents.getURL(),
      true
    )
    return { ok: true, tabs: visible.map(tab => describeTab(tab, active)) }
  }
  if (action === 'finishTabs') {
    if (!browserSessionId) return staleTab()
    const retain = new Set(Array.isArray(options?.keep) ? options.keep : [])
    const owned = browser.tabs.temporaryTabs(owner, browserSessionId)
    const closed: string[] = []
    const retained: Array<{ tabId: string; reason: string }> = []
    for (const record of owned) {
      const tab = record.tab
      if (retain.has(tab.nativeLabel)) {
        browser.tabs.setPurpose(record, 'deliverable')
        retained.push({ tabId: tab.nativeLabel, reason: 'deliverable' })
        browser.publishTabState(tab.label)
      } else {
        const reason = browser.tabProtected(tab.label)
        if (reason) {
          retained.push({ tabId: tab.nativeLabel, reason })
          continue
        }
        closed.push(tab.nativeLabel)
        void browser.requestClose(tab.label, true)
      }
    }
    return { ok: true, closed, retained }
  }
  const id = browser.guestIdentity(label)
  const record = id == null ? undefined : browser.tabs.byGuest(id)
  if (!record || record.owner !== owner) return staleTab()
  if (action === 'present')
    return {
      ok: true,
      kind: 'browser.presentation',
      presentation: 'panel',
      reparent: false,
      ...describeTab(record, active),
    }
  if (action === 'selectTab' || action === 'handoff' || action === 'hidePanel') {
    if (action === 'handoff') {
      browser.startHandoff(label)
    }
    if (action !== 'hidePanel' || active === label) {
      browser.requestOpen({
        id: randomUUID(),
        url: '',
        baseLabel: owner,
        targetLabel: label,
        source: 'agent',
        disposition: action === 'hidePanel' ? 'hide-panel' : 'select-tab',
      })
    }
    return {
      ok: true,
      requested: action,
      ...(record.tab.handoff ? { handoff: record.tab.handoff.status } : {}),
      paused: browser.isAgentControlPaused(label),
      tabId: record.tab.nativeLabel,
    }
  }
  return { ok: true, ...describeTab(record, active), paused: browser.isAgentControlPaused(label) }
}
