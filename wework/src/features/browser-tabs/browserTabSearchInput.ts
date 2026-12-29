import type {
  RightWorkspaceBrowserState,
  RightWorkspacePanelProps,
} from '@/components/layout/workspace-panels/RightWorkspacePanel.types'

type BrowserStatesMap = RightWorkspacePanelProps['browserStates']
type BrowserTabKey = keyof BrowserStatesMap
export type SearchMode = 'mention' | 'switch'

export type TabSearchInput = { current: BrowserStatesMap }

interface SearchRevision {
  version: symbol
  closed?: number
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
    revision = { version: Symbol() }
    revisions.set(states, revision)
  }
  return revision
}

export function sameMentionVersion(states: BrowserStatesMap, latest: BrowserStatesMap) {
  const revision = searchRevisions.mention.get(states)
  return !!revision && revision.version === searchRevisions.mention.get(latest)?.version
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
        revision = { version: Symbol(), except, closed: revision.closed }
      }
      // Closing a hidden tab still needs to prune its index. Loading and
      // handoff are temporary and can coalesce until the next search.
      if (!present && revision && revision.closed !== version)
        revision = { ...revision, closed: version }
      for (const ref of subscribers) {
        const index = ref.deref()
        if (index) index.recordChange(key, present, version)
        else subscribers.delete(ref)
      }
    }
    if (revision) searchRevisions[mode].set(next, revision)
  }
}

type SearchSubscription = (listener: () => void) => () => void

export function bindSearch<
  Args extends [string, ...unknown[]],
  Source extends { subscribe: SearchSubscription },
>(mode: SearchMode, bind: (input: TabSearchInput, ...args: Args) => Source) {
  let previous:
    | {
        version: symbol
        closed?: number
        input: TabSearchInput
        args: Args
        source: Source
        subscribe: SearchSubscription
      }
    | undefined
  return (states: BrowserStatesMap, ...args: Args) => {
    const revision = tabSearchRevision(states, mode)
    const { except } = revision
    const version = except && except.key === args[0] ? except.version : revision.version
    if (
      previous?.version === version &&
      args.every((value, index) => value === previous?.args[index])
    ) {
      previous.input.current = states
      if (previous.closed !== revision.closed) {
        previous.closed = revision.closed
        // Let React prune the committed closure without replacing the search snapshot.
        previous.source = { ...previous.source, subscribe: previous.subscribe.bind(null) }
      }
      return previous.source
    }
    const input = { current: states }
    const source = bind(input, ...args)
    previous = {
      version,
      closed: revision.closed,
      input,
      args,
      source,
      subscribe: source.subscribe,
    }
    return source
  }
}
