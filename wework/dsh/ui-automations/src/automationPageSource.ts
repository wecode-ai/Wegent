import { createAsyncResource } from '@wegent/chat-core/async-resource'
import type { WorkbenchServices } from '@/features/workbench/workbenchServices'
import { sameSchedule } from './scheduleDirectory'
import type {
  Automation,
  AutomationAddress,
  AutomationListResponse,
  AutomationRun,
} from '@/types/automation'
import { automationDraftFromAutomation, type AutomationDraft } from './automationDraft'

interface PageState {
  editing: Automation | null
  draft: AutomationDraft | null
  saving: boolean
  dirty: boolean
  pendingNavigation: (() => void) | null
  running: AutomationAddress | null
  error: string | null
  draftError: string | null
  dismissedReadErrors: unknown[]
}
interface Owner {
  api: WorkbenchServices['automationApi']
  standInOwner?: { userId: number; roleId: string }
  deviceId?: string
  directory: boolean
}

/** The calendar's reads and draft share an owner while keeping independent request state. */
export function createAutomationPageSource(owner: Owner) {
  let state: PageState = {
    editing: null,
    draft: null,
    saving: false,
    dirty: false,
    pendingNavigation: null,
    running: null,
    error: null,
    draftError: null,
    dismissedReadErrors: [],
  }
  const observers = new Set<{
    notify(): void
    onEditorChange?(open: boolean, dirty: boolean): void
  }>()
  let generation = 0
  let navigationVersion = 0
  let initialResolved = false
  const patch = (change: Partial<PageState>) => {
    const previous = state
    state = { ...state, ...change }
    for (const observer of observers) {
      if (previous.dirty !== state.dirty || Boolean(previous.draft) !== Boolean(state.draft))
        observer.onEditorChange?.(Boolean(state.draft), state.dirty)
      observer.notify()
    }
  }
  function select(
    editing: Automation | null,
    draft = editing ? automationDraftFromAutomation(editing) : null,
    dirty = false
  ) {
    initialResolved = true
    navigationVersion++
    patch({ editing, draft, dirty, draftError: null, pendingNavigation: null })
  }
  let assistantDeviceIds: readonly string[] | undefined
  let readCached = false
  const catalog = createAsyncResource<AutomationListResponse>(
    'automation-calendar',
    async signal => {
      const cached = readCached
      readCached = false
      await Promise.resolve()
      signal.throwIfAborted()
      if (!observers.size) throw new DOMException('Automation page is inactive', 'AbortError')
      if (!owner.api)
        throw Object.assign(new Error('Automation API is unavailable'), {
          code: 'automation_api_unavailable',
        })
      const response = await owner.api.listAutomations({
        deviceId: owner.deviceId,
        assistantDeviceIds,
        cached,
      })
      if (owner.directory) return response
      const assistant = owner.standInOwner
      const items = response.items.filter(({ taskRequest }) => {
        if (!assistant) return !taskRequest?.standInCalendar
        const identity = taskRequest?.standInOwner
        return (
          !!taskRequest?.standInCalendar &&
          identity?.userId === assistant.userId &&
          identity.roleId === assistant.roleId
        )
      })
      return { ...response, items }
    },
    {
      failure() {
        if (observers.size) patch({ dismissedReadErrors: [] })
      },
      refreshIntervalMs: 30_000,
      refreshIntervalMode: 'after-settle',
      refreshOnSubscribe: true,
      success({ items }) {
        if (initialResolved || !observers.size) return
        initialResolved = true
        if (!owner.standInOwner && !owner.directory && items.length) select(items[0])
      },
    }
  )
  let currentRun: ReturnType<typeof createRunRead> | undefined
  function createRunRead(address: AutomationAddress) {
    const refreshers = new Set<() => Promise<void> | void>()
    let signature = ''
    let pendingRefresh = Promise.resolve()
    const resource = createAsyncResource<AutomationRun[]>(
      address.id,
      async signal => {
        await Promise.resolve()
        signal.throwIfAborted()
        if (!refreshers.size || !observers.size)
          throw new DOMException('Automation run view is inactive', 'AbortError')
        if (!owner.api) throw new Error('Automation API is unavailable')
        return (await owner.api.listAutomationRuns(address)).items
      },
      {
        failure() {
          if (observers.size) patch({ dismissedReadErrors: [] })
        },
        refreshIntervalMs: 2_000,
        refreshIntervalMode: 'after-settle',
        refreshOnSubscribe: true,
        success(items) {
          const next = items.map(run => `${run.id}:${run.status}:${run.updatedAt}`).join('|')
          if (signature === next) return
          signature = next
          const refresh = [...refreshers].at(-1)
          if (refresh)
            pendingRefresh = Promise.resolve()
              .then(refresh)
              .catch(cause => {
                if (refreshers.size && observers.size)
                  patch({ error: cause instanceof Error ? cause.message : String(cause) })
              })
        },
      }
    )
    return {
      address,
      getSnapshot: resource.getSnapshot,
      async reload(forceRefresh?: () => Promise<void> | void) {
        const previous = pendingRefresh
        await resource.reload()
        if (!refreshers.size || !observers.size) return
        if (forceRefresh && previous === pendingRefresh) await forceRefresh()
        else await pendingRefresh
      },
      subscribe(notify: () => void, refreshWorkLists: () => Promise<void> | void) {
        let active = true
        const refresh = () => {
          if (active && observers.size) return refreshWorkLists()
        }
        refreshers.add(refresh)
        const stop = resource.subscribe(() => {
          if (active) notify()
        })
        return () => {
          active = false
          refreshers.delete(refresh)
          queueMicrotask(() => {
            stop()
            if (!refreshers.size) signature = ''
          })
        }
      },
    }
  }
  const runsFor = (address: AutomationAddress | null) => {
    if (!address) return undefined
    if (!currentRun || !sameSchedule(currentRun.address, address))
      currentRun = createRunRead(address)
    return currentRun
  }
  return {
    catalog,
    runsFor,
    select,
    getSnapshot: () => state,
    subscribe(notify: () => void, onEditorChange?: (open: boolean, dirty: boolean) => void) {
      const observer = { notify, onEditorChange }
      observers.add(observer)
      onEditorChange?.(Boolean(state.draft), state.dirty)
      return () => {
        observers.delete(observer)
        onEditorChange?.(false, false)
        queueMicrotask(() => {
          if (!observers.size) generation++
        })
      }
    },
    subscribeCatalog(notify: () => void, devices?: readonly string[]) {
      let active = true
      // Discovery can publish new role objects for every device response. Only
      // new device sets need a snapshot, and only uncached devices need IPC.
      if (
        devices &&
        (assistantDeviceIds?.length !== devices.length ||
          devices.some((id, index) => id !== assistantDeviceIds?.[index]))
      ) {
        assistantDeviceIds = devices
        readCached = catalog.hasSubscribers()
      }
      const stop = catalog.subscribe(() => {
        if (active) notify()
      }, assistantDeviceIds)
      return () => {
        active = false
        queueMicrotask(stop)
      }
    },
    capture(selection = false) {
      const current = generation
      const navigation = navigationVersion
      return () =>
        observers.size > 0 &&
        current === generation &&
        (!selection || navigation === navigationVersion)
    },
    requestLeave(action: () => void) {
      if (state.saving) return
      if (state.dirty) patch({ pendingNavigation: action })
      else action()
    },
    async readSnapshot() {
      if (!observers.size || !catalog.hasSubscribers()) return
      readCached = true
      await catalog.reload()
    },
    async loadRuns(item: AutomationAddress, refreshWorkLists?: () => Promise<void> | void) {
      if (observers.size) await runsFor(item)?.reload(refreshWorkLists)
    },
    updateDraft(change: Partial<AutomationDraft>) {
      if (state.draft)
        patch({ draft: { ...state.draft, ...change }, dirty: true, draftError: null })
    },
    discardChanges() {
      const action = state.pendingNavigation
      select(state.editing)
      action?.()
    },
    cancelNavigation: () => patch({ pendingNavigation: null }),
    setEditing: (editing: Automation) => patch({ editing }),
    setSaving: (saving: boolean) => patch({ saving }),
    setRunning: (running: AutomationAddress | null) => patch({ running }),
    setDraftError: (draftError: string | null) => patch({ draftError }),
    setError(value: string | null) {
      patch({
        error: value,
        ...(value === null
          ? {
              dismissedReadErrors: [
                catalog.getSnapshot().error,
                currentRun?.getSnapshot().error,
              ].filter(error => error !== undefined),
            }
          : {}),
      })
    },
  }
}
