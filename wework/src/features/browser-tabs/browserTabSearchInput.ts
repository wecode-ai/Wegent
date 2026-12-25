import type {
  RightWorkspaceBrowserState,
  RightWorkspacePanelProps,
} from '@/components/layout/workspace-panels/RightWorkspacePanel.types'

type BrowserStatesMap = RightWorkspacePanelProps['browserStates']
type BrowserTabKey = keyof BrowserStatesMap
export type SearchMode = 'mention' | 'switch'

export type TabSearchInput = { current: BrowserStatesMap }

interface SearchRevision {
  current: BrowserStatesMap
  version: symbol
  except?: { key: string; version: symbol }
}

const searchRevisions = {
  mention: new WeakMap<BrowserStatesMap, SearchRevision>(),
  switch: new WeakMap<BrowserStatesMap, SearchRevision>(),
}

function tabSearchRevision(states: BrowserStatesMap, mode: SearchMode) {
  const revisions = searchRevisions[mode]
  let revision = revisions.get(states)
  if (!revision) {
    revision = { version: Symbol(), current: states }
    revisions.set(states, revision)
  }
  return revision
}

export function searchableTab(
  tab: RightWorkspaceBrowserState | undefined
): tab is RightWorkspaceBrowserState & { url: string } {
  return !!tab?.url && !tab.developmentPreview && tab.activity !== 'handoff'
}

export function mentionableTab(
  tab: RightWorkspaceBrowserState | undefined
): tab is RightWorkspaceBrowserState & { url: string; nativeLabel: string; documentId: string } {
  return (
    searchableTab(tab) &&
    !tab.isLoading &&
    !!tab.nativeLabel &&
    !!tab.documentId &&
    tab.documentId.startsWith(tab.nativeLabel + '@')
  )
}

const validMentionUrls = new WeakMap<RightWorkspaceBrowserState, boolean>()

function sameSearchInput(
  before: RightWorkspaceBrowserState | undefined,
  after: RightWorkspaceBrowserState | undefined,
  mode: SearchMode
) {
  if (before === after) return true
  const eligible = mode === 'mention' ? mentionableTab : searchableTab
  const a = eligible(before) ? before : undefined
  const b = eligible(after) ? after : undefined
  if (before && after && before.url && before.url === after.url) {
    const same =
      a === b ||
      !!(
        a &&
        b &&
        (a.customTitle || a.title) === (b.customTitle || b.title) &&
        (mode === 'switch' || (a.nativeLabel === b.nativeLabel && a.documentId === b.documentId))
      )
    if (mode === 'switch') return same
    // Loading and handoff transitions can change eligibility without changing the URL.
    const valid = validMentionUrls.get(before) ?? (same ? undefined : isMentionUrl(before))
    if (valid !== undefined) validMentionUrls.set(after, valid)
    return same || valid === false
  }
  if (a === b) return true
  return mode === 'mention' && !(a && isMentionUrl(a)) && !(b && isMentionUrl(b))
}

export function isMentionUrl(tab: RightWorkspaceBrowserState) {
  let valid = validMentionUrls.get(tab)
  if (valid === undefined) {
    valid = !!tab.url && /^https?:\/\//i.test(tab.url) && URL.canParse(tab.url)
    validMentionUrls.set(tab, valid)
  }
  return valid
}

interface SearchSubscriber {
  recordChange(key: string, present: boolean, version: number): void
}

export function recordSearchChanges<T extends SearchSubscriber>(
  prev: BrowserStatesMap,
  next: BrowserStatesMap,
  keys: readonly string[],
  version: number,
  listeners: Record<SearchMode, Set<WeakRef<T>>>
) {
  // Reuse the source and skip queuing work for the next query on equivalent updates.
  for (const mode of ['mention', 'switch'] as const) {
    let revision = searchRevisions[mode].get(prev)
    const subscribers = listeners[mode]
    for (const key of keys) {
      if (!revision && !subscribers.size) break
      const present = Object.hasOwn(next, key)
      const tab = next[key as BrowserTabKey]
      const changed = !sameSearchInput(prev[key as BrowserTabKey], tab, mode)
      if (!changed && present) continue
      if (changed && revision) {
        // Only the most recently changed tab can have changed alone since a prior snapshot.
        // Keep its previous version for menus that exclude it, while still indexing the change.
        const except: SearchRevision['except'] =
          mode === 'switch' && present
            ? revision.except?.key === key
              ? revision.except
              : { key, version: revision.version }
            : undefined
        revision = { version: Symbol(), except, current: next }
      }
      // Retire entries as soon as they leave the searchable set. Closing an
      // already hidden tab does not cause a new subscription or another prune.
      const indexed =
        mode === 'mention' ? mentionableTab(tab) && isMentionUrl(tab) : searchableTab(tab)
      for (const ref of subscribers) {
        const index = ref.deref()
        if (index) index.recordChange(key, indexed, version)
        else subscribers.delete(ref)
      }
    }
    if (revision) {
      // Advance pending list slices before React has a chance to bind the new snapshot.
      revision.current = next
      searchRevisions[mode].set(next, revision)
    }
  }
}

export function bindSearch<Args extends [string, ...unknown[]], Source>(
  mode: SearchMode,
  bind: (input: TabSearchInput, ...args: Args) => Source
) {
  let previous:
    | { version: symbol; input: { revision: SearchRevision }; args: Args; source: Source }
    | undefined
  return (states: BrowserStatesMap, ...args: Args) => {
    const revision = tabSearchRevision(states, mode)
    const { except } = revision
    const version = except && except.key === args[0] ? except.version : revision.version
    if (
      previous?.version === version &&
      args.every((value, index) => value === previous?.args[index])
    ) {
      previous.input.revision = revision
      return previous.source
    }
    const input = {
      revision,
      get current() {
        return this.revision.current
      },
    }
    const source = bind(input, ...args)
    previous = { version, input, args, source }
    return source
  }
}
