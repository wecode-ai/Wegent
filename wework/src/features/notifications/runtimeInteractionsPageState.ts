import type { RuntimeInteractionsValue } from './RuntimeInteractionsContext'
import type { PendingWorkQueue } from './pendingWorkRows'

interface PageState {
  originId: string | null
  nextId: string | null
  followFirst: boolean
  history: boolean
  selected: string | null
  closedId: string | null
  showList: boolean
  twoPanes: boolean
  routeId: string | null | undefined
  viewed: string | null
  dismissing: boolean
  dismissFailed: boolean
  originalNavigation: { id: string; url: string } | null
  focusListRequested: boolean
  focusListVersion: number
}
interface PageView {
  queue: PendingWorkQueue
  hasHandledWork: boolean
  originId: string | null
  onComplete?(): void
  owner: string
  active: boolean
  selectedId?: string | null
  twoPanes: boolean
  interactions: RuntimeInteractionsValue | null
}
interface PageObservation {
  getSnapshot(): PageState
  subscribe(listener: () => void): () => void
}

function projectState(state: PageState, view: PageView): PageState {
  let next = state
  if (next.twoPanes !== view.twoPanes)
    next = {
      ...next,
      twoPanes: view.twoPanes,
      ...(!view.twoPanes
        ? {
            showList: Boolean(
              next.closedId && (next.closedId === next.selected || (next.history && !next.selected))
            ),
            focusListRequested: false,
          }
        : {}),
    }
  if (
    next.routeId !== view.selectedId ||
    next.originId !== view.originId ||
    (!view.active && view.originId && !view.selectedId && next.selected)
  )
    next = {
      ...next,
      originId: view.originId,
      followFirst: Boolean(view.originId && !view.selectedId),
      nextId: null,
      routeId: view.selectedId,
      closedId: null,
      selected: view.selectedId ?? null,
      history: false,
      showList: !view.selectedId,
      focusListRequested: false,
    }
  // Only advance a row that was actually displayed. An expired deep link must never
  // silently select an unrelated request. Pin the selection across background arrivals.
  if (!next.history && view.active) {
    const { byId, rows, successor } = view.queue
    const retained = next.selected && byId.has(next.selected)
    // Follow the displayed order during the initial merge, until the user interacts.
    if (next.followFirst) {
      const selected = rows[0]?.id ?? null
      if (selected !== next.selected) next = { ...next, selected }
    } else if (!retained && (!next.selected || next.nextId !== null)) {
      const selected = next.nextId && byId.has(next.nextId) ? next.nextId : (rows[0]?.id ?? null)
      if (next.selected !== selected) next = { ...next, selected }
    }
    const nextId = next.selected ? (successor.get(next.selected) ?? null) : null
    if (nextId !== next.nextId) next = { ...next, nextId }
  }
  // History previews its first entry without a selection. Pending deep links
  // retain their own detail even when the linked request has expired.
  const hasDetail = next.history ? view.hasHandledWork : Boolean(next.selected)
  if (!view.twoPanes && !next.showList && !hasDetail) next = { ...next, showList: true }
  const viewed =
    view.active &&
    !next.history &&
    (view.twoPanes || !next.showList) &&
    next.selected &&
    next.closedId !== next.selected
      ? (view.queue.byId.get(next.selected)?.request?.id ?? null)
      : null
  return next.viewed === viewed ? next : { ...next, viewed }
}

/** A page owns one selected request lease and the project count it actually displays. */
export function createRuntimeInteractionsPageState(
  selectedId: string | null | undefined,
  twoPanes: boolean
) {
  let state: PageState = {
    nextId: null,
    originId: null,
    followFirst: false,
    history: false,
    selected: selectedId ?? null,
    closedId: null,
    showList: !selectedId,
    twoPanes,
    routeId: selectedId,
    viewed: null,
    dismissing: false,
    dismissFailed: false,
    originalNavigation: null,
    focusListRequested: false,
    focusListVersion: 0,
  }
  let current: PageView | undefined
  let observation: { view: PageView; binding: PageObservation } | undefined
  let generation = 0
  let registered: { view: PageView; id: string | null } | undefined
  let finishPending = false
  const listeners = new Set<() => void>()
  const synchronize = () => {
    if (!current || !listeners.size) return
    const callback = current.interactions?.registerView
    if (
      registered &&
      (registered.view.interactions?.registerView !== callback ||
        registered.view.owner !== current.owner)
    ) {
      registered.view.interactions?.registerView(registered.view.owner, null)
      registered = undefined
    }
    if (callback && (!registered || registered.id !== state.viewed)) {
      callback(current.owner, state.viewed)
      registered = { view: current, id: state.viewed }
    }
  }
  const change = (patch: Partial<PageState>) => {
    state = { ...state, ...patch }
    if (current) state = projectState(state, current)
    synchronize()
    listeners.forEach(listener => listener())
  }
  return {
    observe(view: PageView): PageObservation {
      const keys: (keyof PageView)[] = [
        'owner',
        'active',
        'selectedId',
        'twoPanes',
        'interactions',
        'originId',
        'queue',
        'hasHandledWork',
        'onComplete',
      ]
      if (observation && keys.every(key => observation!.view[key] === view[key]))
        return observation.binding
      let base = state
      let projected = projectState(base, view)
      const getSnapshot = () => {
        if (base !== state) {
          base = state
          projected = projectState(base, view)
        }
        return projected
      }
      const binding: PageObservation = {
        getSnapshot,
        subscribe(listener: () => void) {
          const previous = current
          const previousSuccessor = state.nextId
          state = getSnapshot()
          if (
            state.followFirst &&
            previous?.active &&
            (previous.interactions?.loading || previous.interactions?.projectIssues?.loading) &&
            !view.interactions?.loading &&
            !view.interactions?.projectIssues?.loading
          )
            state = { ...state, followFirst: false }
          if (
            !view.active ||
            !view.onComplete ||
            state.history ||
            state.selected ||
            !previous?.active ||
            previous.originId !== view.originId
          ) {
            finishPending = false
          } else if (previousSuccessor !== null) {
            finishPending = true
          }
          base = state
          projected = state
          current = view
          listeners.add(listener)
          synchronize()
          if (
            view.active &&
            view.interactions &&
            (!previous?.active || previous.interactions?.refresh !== view.interactions.refresh) &&
            !(view.originId && view.selectedId && view.queue.byId.has(view.selectedId))
          ) {
            void view.interactions.refresh()
          }
          const interactions = view.interactions
          // Failed reads retain pending rows. An unrelated source error must not
          // block a completed queue once all reads and writes have settled.
          if (
            finishPending &&
            interactions &&
            !interactions.loading &&
            !interactions.busy.size &&
            !interactions.projectIssues?.loading
          ) {
            queueMicrotask(() => {
              if (
                finishPending &&
                listeners.size &&
                current === view &&
                !state.history &&
                !state.selected
              ) {
                finishPending = false
                view.onComplete?.()
              }
            })
          }
          return () => {
            listeners.delete(listener)
            queueMicrotask(() => {
              if (listeners.size) return
              // A hidden Activity can detach without publishing an inactive view.
              if (current?.originId && !current.selectedId)
                state = { ...state, originId: null, nextId: null, selected: null, viewed: null }
              current = undefined
              // Escape only closes the preview for this visit, even when the tab is retained.
              if (state.closedId !== null) state = { ...state, closedId: null }
              generation++
              registered?.view.interactions?.registerView(registered.view.owner, null)
              registered = undefined
            })
          }
        },
      }
      observation = { view, binding }
      return binding
    },
    capture() {
      const epoch = generation
      const identity = current?.interactions?.registerView
      return () =>
        listeners.size > 0 &&
        generation === epoch &&
        current?.interactions?.registerView === identity
    },
    beginDismiss() {
      if (state.dismissing) return false
      change({ dismissing: true, dismissFailed: false })
      return true
    },
    finishDismiss: () => change({ dismissing: false }),
    failDismiss: () => change({ dismissFailed: true }),
    setHistory(history: boolean) {
      finishPending = false
      change({
        history,
        followFirst: false,
        selected: null,
        nextId: null,
        closedId: null,
      })
    },
    pinSelection() {
      if (state.followFirst) change({ followFirst: false })
    },
    closePreview: (closedId: string) => change({ closedId, followFirst: false }),
    setSelected: (selected: string) =>
      change({ selected, followFirst: false, nextId: null, closedId: null }),
    setShowList(value: boolean) {
      change({ showList: value, focusListRequested: false })
    },
    returnToList() {
      change({
        showList: true,
        focusListRequested: true,
        focusListVersion: state.focusListVersion + 1,
      })
    },
    setOriginalNavigation(id: string, url: string) {
      if (state.originalNavigation?.id !== id || state.originalNavigation.url !== url)
        change({ originalNavigation: { id, url } })
    },
  }
}
