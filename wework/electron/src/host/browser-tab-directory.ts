import type { WebContents } from 'electron'

export const MAX_BROWSER_LABEL_LENGTH = 160

export type TabPurpose = 'user' | 'temporary' | 'deliverable' | 'handoff'
export type HandoffState = 'waiting' | 'site_changed' | 'cancelled'

export interface BrowserTab {
  handoff?: { origin: string | null; status: HandoffState; previous: TabPurpose }
  privacyRevision?: number
  label: string
  nativeLabel: string
  navigationRevision: number
  visible: boolean
  /** Targeted navigation preserves an explicit background request across task transfers. */
  openedInBackground?: boolean
  suspended?: boolean
  dirty?: boolean
  annotating?: boolean
  contents: WebContents
}

export interface BrowserTabRecord {
  owner: string
  tab: BrowserTab
  purpose: TabPurpose
  sessionId?: string
}

export function publicPageUrl(value: string): string {
  try {
    const url = new URL(value)
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return url.protocol
    url.username = ''
    url.password = ''
    url.hash = ''
    url.search = ''
    return url.href
  } catch {
    return ''
  }
}

export function tabDocumentId(tab: BrowserTab): string {
  return `${tab.nativeLabel}@${tab.navigationRevision}`
}

/** The renderer supplies a task owner explicitly. Task IDs can themselves end in "-2". */
export class BrowserTabDirectory {
  // A pane can own only background guests. Ownership must not depend on visibility.
  foregroundOwner?: string
  private readonly owners = new Map<string, Map<string, BrowserTabRecord>>()
  private readonly guests = new Map<number, BrowserTabRecord>()
  private readonly visibleApps = new Map<string, Set<BrowserTab>>()
  private readonly temporary = new Map<string, Set<BrowserTabRecord>>()
  private readonly active = new Map<string, string>()
  private readonly selectedBy = new Map<string, Set<string>>()

  select(owner: string, label?: string) {
    const previous = this.active.get(owner)
    if (previous === label) return
    if (previous) {
      const owners = this.selectedBy.get(previous)
      owners?.delete(owner)
      if (!owners?.size) this.selectedBy.delete(previous)
      this.active.delete(owner)
    }
    if (!label) return
    const owners = this.selectedBy.get(label) ?? new Set<string>()
    owners.add(owner)
    this.selectedBy.set(label, owners)
    this.active.set(owner, label)
  }

  selected(owner: string) {
    return this.active.get(owner) ?? owner
  }

  moveSelection(label: string, next?: string) {
    const owners = this.selectedBy.get(label)
    if (!owners) return
    for (const owner of [...owners]) this.select(owner, next)
  }

  setPurpose(record: BrowserTabRecord, purpose: TabPurpose, sessionId = record.sessionId) {
    this.forgetTemporary(record)
    record.purpose = purpose
    record.sessionId = sessionId
    if (sessionId && purpose === 'temporary') {
      const key = JSON.stringify([record.owner, sessionId])
      const group = this.temporary.get(key) ?? new Set<BrowserTabRecord>()
      group.add(record)
      this.temporary.set(key, group)
    }
  }

  private forgetTemporary(record: BrowserTabRecord) {
    if (!record.sessionId || record.purpose !== 'temporary') return
    const key = JSON.stringify([record.owner, record.sessionId])
    const group = this.temporary.get(key)
    group?.delete(record)
    if (!group?.size) this.temporary.delete(key)
  }

  temporaryTabs(owner: string, sessionId: string) {
    return this.temporary.get(JSON.stringify([owner, sessionId])) ?? []
  }

  add(tab: BrowserTab, owner: string) {
    const record: BrowserTabRecord = { tab, owner, purpose: 'user' }
    const tabs = this.owners.get(owner) ?? new Map<string, BrowserTabRecord>()
    tabs.set(tab.nativeLabel, record)
    this.owners.set(owner, tabs)
    this.guests.set(tab.contents.id, record)
    this.setVisible(tab, tab.visible)
    return record
  }

  setVisible(tab: BrowserTab, visible: boolean) {
    const record = this.guests.get(tab.contents.id)
    if (record?.tab !== tab || !record.owner.startsWith('smart-app:')) return
    const owner = record.owner
    const views = this.visibleApps.get(owner)
    if (visible) {
      if (views) views.add(tab)
      else this.visibleApps.set(owner, new Set([tab]))
    } else if (views?.delete(tab) && !views.size) this.visibleApps.delete(owner)
  }

  // One host pipe serves the installation. It cannot disambiguate two
  // simultaneously visible windows and must not guess which page to capture.
  visibleSmartApp(owner: string): BrowserTab | undefined {
    const views = this.visibleApps.get(owner)
    return views?.size === 1 ? views.values().next().value : undefined
  }

  remove(tab: BrowserTab) {
    const record = this.guests.get(tab.contents.id)
    if (record?.tab !== tab) return
    this.setVisible(tab, false)
    this.forgetTemporary(record)
    this.guests.delete(tab.contents.id)
    const tabs = this.owners.get(record.owner)
    tabs?.delete(tab.nativeLabel)
    if (!tabs?.size) this.owners.delete(record.owner)
  }

  move(tab: BrowserTab, owner: string) {
    const record = this.guests.get(tab.contents.id)
    if (record?.owner === owner) return
    const previousPurpose = record?.purpose ?? 'user'
    const previousSessionId = record?.sessionId
    this.remove(tab)
    const next = this.add(tab, owner)
    this.setPurpose(next, tab.handoff ? 'handoff' : previousPurpose, previousSessionId)
  }

  byGuest(id: number) {
    return this.guests.get(id)
  }

  get(owner: string, tabId: string) {
    const record = this.owners.get(owner)?.get(tabId)
    return record && !record.tab.contents.isDestroyed() ? record : undefined
  }

  list(owner: string) {
    return Array.from(this.owners.get(owner)?.values() ?? [])
  }
}

export function describeTab(record: BrowserTabRecord, active: string) {
  const { tab, purpose } = record
  const page = tab.contents
  if (tab.handoff)
    return {
      tabId: tab.nativeLabel,
      active: tab.label === active,
      purpose,
      paused: true,
      handoff: tab.handoff.status,
    }
  return {
    tabId: tab.nativeLabel,
    documentId: tabDocumentId(tab),
    active: tab.label === active,
    visible: tab.visible,
    suspended: tab.suspended === true,
    purpose,
    url: publicPageUrl(page.getURL()),
    title: page.getTitle().slice(0, 250),
    loading: page.isLoading(),
    canGoBack: page.navigationHistory.canGoBack(),
    canGoForward: page.navigationHistory.canGoForward(),
  }
}
