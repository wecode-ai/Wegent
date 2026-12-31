import { updateSubagentBranches } from '@wegent/collaboration/conversation'
import { isMcpAppPanelTab } from '@/features/mcp-apps/workspacePanels'
import {
  isRightWorkspaceBrowserTab,
  normalizeRightWorkspacePanelView,
  normalizeRightWorkspacePanelTab,
} from './desktopWorkbenchMainHelpers'
import {
  workspaceFileTabId,
  type WorkspaceFileTabId,
  type WorkspaceFileTabs,
} from './workspace-panels/workspaceFileTabs'
import {
  type RightWorkspaceBrowserState,
  type RightWorkspaceBrowserTab,
  type RightWorkspaceChatTab,
  type RightWorkspacePanelTab,
  type RightWorkspacePanelView,
} from './workspace-panels/RightWorkspacePanel'
import {
  type RightWorkspaceExtensionTab,
  type RightWorkspaceExtensionTabState,
} from './workspace-panels/rightWorkspaceDshSidebar'
import { type DesktopReviewState } from './desktopWorkbenchPaneTypes'
import type { RuntimeTaskAddress } from '@/types/api'
import {
  type SelectedAssistantPlan,
  type SubagentTranscriptState,
  type WorkbenchPaneWorkspaceState,
} from './desktopWorkbenchMainHelpers'
import { recordBrowserStatesDelta } from '@/features/browser-tabs/browserMentions'
import type { SetStateAction } from 'react'
export interface ClosedBrowserTab {
  url: string
  title: string | null
  customTitle?: string
  faviconUrl: string | null
  pinned?: boolean
  index: number
}

const MAX_CLOSED_BROWSER_TABS = 20

export function sameBrowserTab(
  current: RightWorkspaceBrowserState | undefined,
  original: RightWorkspaceBrowserState | undefined
): current is RightWorkspaceBrowserState {
  return (
    current !== undefined &&
    original !== undefined &&
    current.browserSessionId === original.browserSessionId &&
    current.label === original.label &&
    (current.nativeLabel ?? null) === (original.nativeLabel ?? null)
  )
}

function batchBrowserTabs(
  snapshot: DesktopPaneWorkspaceSnapshot,
  anchor: RightWorkspaceBrowserTab,
  scope: 'others' | 'right'
) {
  const { rightPanelTabs, rightPanelView, browserStates } = snapshot
  // As in the panel layout, a selected browser may not have a stored tab yet.
  const tabs =
    isRightWorkspaceBrowserTab(rightPanelView) && !rightPanelTabs.includes(rightPanelView)
      ? [...rightPanelTabs, rightPanelView]
      : rightPanelTabs
  const anchorIndex = tabs.indexOf(anchor)
  const targets = new Set<RightWorkspaceBrowserTab>()
  if (anchorIndex < 0) return targets
  for (let i = scope === 'right' ? anchorIndex + 1 : 0; i < tabs.length; i++) {
    const tab = tabs[i]
    if (tab === anchor || !isRightWorkspaceBrowserTab(tab)) continue
    const state = browserStates[tab]
    if (state && !state.developmentPreview && !state.pinned) targets.add(tab)
  }
  return targets
}

export interface DesktopPaneWorkspaceSnapshot {
  centralHarnessStarting: boolean
  centralHarnessError: string | null
  rightPanelOpen: boolean
  rightPanelExpanded: boolean
  rightPanelView: RightWorkspacePanelView
  rightPanelTabs: RightWorkspacePanelTab[]
  closedBrowserTabs: ClosedBrowserTab[]
  selectedAssistantPlan: SelectedAssistantPlan | null
  selectedSubagentActivityId: string | null
  subagentTranscripts: Record<string, SubagentTranscriptState>
  subagentBranches?: Record<string, SubagentTranscriptState>
  rightPanelExtensionTabs: Partial<
    Record<RightWorkspaceExtensionTab, RightWorkspaceExtensionTabState>
  >
  temporaryChatAddresses: Partial<Record<RightWorkspaceChatTab, RuntimeTaskAddress>>
  selectedFileWorkspaceTargetKey: string | null
  selectedWorkspaceFile: WorkbenchPaneWorkspaceState['selectedWorkspaceFile']
  fileTabs: WorkspaceFileTabs
  reviewState: DesktopReviewState
  fileWorkspaceDirty: boolean
  browserStates: Partial<Record<RightWorkspaceBrowserTab, RightWorkspaceBrowserState>>
}
export function createDesktopPaneWorkspaceState(initial: DesktopPaneWorkspaceSnapshot) {
  let snapshot = initial
  let alive = true
  const listeners = new Set<() => void>()
  const publish = () => {
    for (const listener of listeners) listener()
  }
  function update<K extends keyof DesktopPaneWorkspaceSnapshot>(
    key: K,
    value: SetStateAction<DesktopPaneWorkspaceSnapshot[K]>
  ) {
    if (!alive) return
    const next = typeof value === 'function' ? value(snapshot[key]) : value
    if (next === snapshot[key]) return
    snapshot = { ...snapshot, [key]: next }
    publish()
  }
  function removeRightPanelTabs(
    targets: ReadonlySet<RightWorkspacePanelTab>,
    isAvailable: (tab: RightWorkspacePanelTab) => boolean
  ) {
    if (!alive || !targets.size) return
    const active = snapshot.rightPanelView
    const closingActive = active !== 'launcher' && targets.has(active)
    let next = active !== 'launcher' && !closingActive && isAvailable(active) ? active : undefined
    let left: RightWorkspacePanelTab | undefined
    let searchRight = false
    const rightPanelTabs: RightWorkspacePanelTab[] = []
    const removed = new Map<RightWorkspaceBrowserTab, RightWorkspaceBrowserState>()
    const closed = [...snapshot.closedBrowserTabs]
    const removeBrowser = (tab: RightWorkspacePanelTab, index: number) => {
      if (!isRightWorkspaceBrowserTab(tab) || removed.has(tab)) return
      const state = snapshot.browserStates[tab]
      if (!state) return
      removed.set(tab, state)
      if (state.developmentPreview || !state.url) return
      closed.push({
        url: state.url,
        title: state.title,
        ...(state.customTitle ? { customTitle: state.customTitle } : {}),
        faviconUrl: state.faviconUrl,
        ...(state.pinned ? { pinned: true } : {}),
        index,
      })
    }
    // A download prompt can outlive the selected tab or either neighbor.
    for (const tab of snapshot.rightPanelTabs) {
      if (targets.has(tab)) {
        // The undo stack reopens in reverse order, after earlier removals.
        removeBrowser(tab, rightPanelTabs.length)
        if (!closingActive || tab === active) searchRight = true
        continue
      }
      rightPanelTabs.push(tab)
      if (!next && isAvailable(tab)) {
        if (searchRight) next = tab
        else left = tab
      }
    }
    if (!closingActive && rightPanelTabs.length === snapshot.rightPanelTabs.length) return
    if (closingActive && !searchRight) removeBrowser(active, 0)
    const remaining = next ?? left
    let { browserStates, closedBrowserTabs } = snapshot
    if (removed.size) {
      browserStates = { ...browserStates }
      for (const tab of removed.keys()) delete browserStates[tab]
      recordBrowserStatesDelta(snapshot.browserStates, browserStates, [...removed.keys()])
      if (closed.length > closedBrowserTabs.length)
        closedBrowserTabs = closed.slice(-MAX_CLOSED_BROWSER_TABS)
    }
    snapshot = {
      ...snapshot,
      browserStates,
      closedBrowserTabs,
      rightPanelTabs,
      rightPanelView: active === 'launcher' || !remaining ? 'launcher' : remaining,
      rightPanelOpen: Boolean(remaining) && snapshot.rightPanelOpen,
      rightPanelExpanded: Boolean(remaining) && snapshot.rightPanelExpanded,
    }
    publish()
    return { rightPanelOpen: snapshot.rightPanelOpen, removed }
  }
  return {
    getSnapshot: () => snapshot,
    activate() {
      alive = true
    },
    retire() {
      alive = false
    },
    replaceSnapshot(next: DesktopPaneWorkspaceSnapshot) {
      if (!alive || next === snapshot) return
      snapshot = next
      publish()
    },
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    setCentralHarnessStarting: (value: SetStateAction<boolean>) =>
      update('centralHarnessStarting', value),
    setCentralHarnessError: (value: SetStateAction<string | null>) =>
      update('centralHarnessError', value),
    setRightPanelOpen: (value: SetStateAction<DesktopPaneWorkspaceSnapshot['rightPanelOpen']>) =>
      update('rightPanelOpen', value),
    setRightPanelExpanded: (
      value: SetStateAction<DesktopPaneWorkspaceSnapshot['rightPanelExpanded']>
    ) => update('rightPanelExpanded', value),
    setRightPanelView: (value: SetStateAction<DesktopPaneWorkspaceSnapshot['rightPanelView']>) =>
      update('rightPanelView', value),
    setRightPanelTabs: (value: SetStateAction<DesktopPaneWorkspaceSnapshot['rightPanelTabs']>) =>
      update('rightPanelTabs', value),
    removeRightPanelTab(
      tab: RightWorkspacePanelTab,
      isAvailable: (tab: RightWorkspacePanelTab) => boolean
    ) {
      return removeRightPanelTabs(new Set([tab]), isAvailable)
    },
    async removeBrowserTabs(
      anchor: RightWorkspaceBrowserTab,
      scope: 'others' | 'right',
      confirmDownload: () => Promise<boolean>,
      isAvailable: (tab: RightWorkspacePanelTab) => boolean
    ) {
      const initial = snapshot
      const original = initial.browserStates[anchor]
      if (!alive || !original) return
      const targets = batchBrowserTabs(initial, anchor, scope)
      const confirmed = new Set<RightWorkspaceBrowserTab>()
      for (const tab of targets) {
        const current = snapshot.browserStates[tab]
        if (
          !sameBrowserTab(current, initial.browserStates[tab]) ||
          current.pinned ||
          current.developmentPreview
        ) {
          targets.delete(tab)
          continue
        }
        if (!current.hasActiveDownload) continue
        if (await confirmDownload()) confirmed.add(tab)
        else targets.delete(tab)
        if (!alive || !sameBrowserTab(snapshot.browserStates[anchor], original)) return
      }
      if (snapshot !== initial) {
        const live = batchBrowserTabs(snapshot, anchor, scope)
        for (const tab of targets) {
          const current = snapshot.browserStates[tab]
          if (
            !live.has(tab) ||
            !sameBrowserTab(current, initial.browserStates[tab]) ||
            (current.hasActiveDownload && !confirmed.has(tab))
          )
            targets.delete(tab)
        }
      }
      return removeRightPanelTabs(targets, isAvailable)?.removed
    },
    setSelectedAssistantPlan: (
      value: SetStateAction<DesktopPaneWorkspaceSnapshot['selectedAssistantPlan']>
    ) => update('selectedAssistantPlan', value),
    setSelectedSubagentActivityId: (
      value: SetStateAction<DesktopPaneWorkspaceSnapshot['selectedSubagentActivityId']>
    ) => update('selectedSubagentActivityId', value),
    resetSubagentTranscripts() {
      if (!alive) return
      snapshot = { ...snapshot, subagentTranscripts: {}, subagentBranches: undefined }
      publish()
    },
    setSubagentTranscript(thread: string, record: SubagentTranscriptState) {
      if (!alive) return
      // Loading indicators and leaf transcripts do not change the graph.
      snapshot = {
        ...snapshot,
        subagentTranscripts: { ...snapshot.subagentTranscripts, [thread]: record },
        subagentBranches: updateSubagentBranches(snapshot.subagentBranches, thread, record),
      }
      publish()
    },
    setRightPanelExtensionTabs: (
      value: SetStateAction<DesktopPaneWorkspaceSnapshot['rightPanelExtensionTabs']>
    ) => update('rightPanelExtensionTabs', value),
    setTemporaryChatAddresses: (
      value: SetStateAction<DesktopPaneWorkspaceSnapshot['temporaryChatAddresses']>
    ) => update('temporaryChatAddresses', value),
    setSelectedFileWorkspaceTargetKey: (
      value: SetStateAction<DesktopPaneWorkspaceSnapshot['selectedFileWorkspaceTargetKey']>
    ) => update('selectedFileWorkspaceTargetKey', value),
    setSelectedWorkspaceFile: (
      value: SetStateAction<DesktopPaneWorkspaceSnapshot['selectedWorkspaceFile']>
    ) => update('selectedWorkspaceFile', value),
    setFileTabs: (value: SetStateAction<DesktopPaneWorkspaceSnapshot['fileTabs']>) =>
      update('fileTabs', value),
    retargetFileTab(tab: WorkspaceFileTabId, path: string) {
      if (!alive || snapshot.rightPanelView !== tab) return
      const current = snapshot.fileTabs[tab]
      if (!current) return
      const next = workspaceFileTabId(current.target, path)
      if (next === tab) return
      if (snapshot.fileTabs[next]) {
        update('rightPanelView', next)
        return
      }
      const fileTabs: WorkspaceFileTabs = {
        ...snapshot.fileTabs,
        [next]: { target: current.target, path },
      }
      delete fileTabs[tab]
      snapshot = {
        ...snapshot,
        fileTabs,
        rightPanelView: next,
        rightPanelTabs: snapshot.rightPanelTabs.map(item => (item === tab ? next : item)),
      }
      publish()
    },
    setReviewState: (value: SetStateAction<DesktopPaneWorkspaceSnapshot['reviewState']>) =>
      update('reviewState', value),
    setFileWorkspaceDirty: (
      value: SetStateAction<DesktopPaneWorkspaceSnapshot['fileWorkspaceDirty']>
    ) => update('fileWorkspaceDirty', value),
    setBrowserStates: (value: SetStateAction<DesktopPaneWorkspaceSnapshot['browserStates']>) =>
      update('browserStates', value),
    popClosedBrowserTab(): ClosedBrowserTab | undefined {
      if (!alive || snapshot.closedBrowserTabs.length === 0) return undefined
      const entry = snapshot.closedBrowserTabs[snapshot.closedBrowserTabs.length - 1]
      snapshot = {
        ...snapshot,
        closedBrowserTabs: snapshot.closedBrowserTabs.slice(0, -1),
      }
      publish()
      return entry
    },
    toggleBrowserTabPinned(tab: RightWorkspaceBrowserTab) {
      if (!alive) return
      const current = snapshot.browserStates[tab]
      if (!current || current.developmentPreview) return
      const nextPinned = !current.pinned
      const nextBrowserStates: DesktopPaneWorkspaceSnapshot['browserStates'] =
        recordBrowserStatesDelta(
          snapshot.browserStates,
          {
            ...snapshot.browserStates,
            [tab]: {
              ...current,
              pinned: nextPinned,
            },
          },
          [tab]
        )
      const remaining = snapshot.rightPanelTabs.filter(candidate => candidate !== tab)
      const isPinnedTab = (candidate: RightWorkspacePanelTab) =>
        isRightWorkspaceBrowserTab(candidate) && Boolean(nextBrowserStates[candidate]?.pinned)
      let insertAt = 0
      while (insertAt < remaining.length && isPinnedTab(remaining[insertAt])) {
        insertAt += 1
      }
      const rightPanelTabs = snapshot.rightPanelTabs.includes(tab)
        ? [...remaining.slice(0, insertAt), tab, ...remaining.slice(insertAt)]
        : snapshot.rightPanelTabs
      snapshot = {
        ...snapshot,
        browserStates: nextBrowserStates,
        rightPanelTabs,
      }
      publish()
    },
  }
}
export type DesktopPaneWorkspaceState = ReturnType<typeof createDesktopPaneWorkspaceState>

export function createDesktopPaneWorkspaceStateForPane(
  initialWorkspaceState: WorkbenchPaneWorkspaceState | undefined,
  browserStates: DesktopPaneWorkspaceSnapshot['browserStates']
) {
  return createDesktopPaneWorkspaceState({
    centralHarnessStarting: false,
    centralHarnessError: null,
    rightPanelOpen: initialWorkspaceState?.rightPanelOpen ?? false,
    rightPanelExpanded: initialWorkspaceState?.rightPanelExpanded ?? false,
    rightPanelView: (() => {
      const restoredView = initialWorkspaceState?.rightPanelView ?? 'launcher'
      return normalizeRightWorkspacePanelView(
        restoredView as RightWorkspacePanelView | 'browser' | 'terminal'
      )
    })(),
    rightPanelTabs: (() => {
      const restoredTabs = (initialWorkspaceState?.rightPanelTabs ?? []) as Array<
        RightWorkspacePanelTab | 'browser' | 'terminal'
      >
      return restoredTabs.filter(tab => !isMcpAppPanelTab(tab)).map(normalizeRightWorkspacePanelTab)
    })(),
    closedBrowserTabs: [],
    selectedAssistantPlan: initialWorkspaceState?.selectedAssistantPlan ?? null,
    selectedSubagentActivityId: null,
    subagentTranscripts: {},
    rightPanelExtensionTabs: initialWorkspaceState?.rightPanelExtensionTabs ?? {},
    temporaryChatAddresses: initialWorkspaceState?.temporaryChatAddresses ?? {},
    selectedFileWorkspaceTargetKey: initialWorkspaceState?.selectedFileWorkspaceTargetKey ?? null,
    selectedWorkspaceFile: initialWorkspaceState?.selectedWorkspaceFile ?? null,
    fileTabs: initialWorkspaceState?.fileTabs ?? {},
    reviewState: initialWorkspaceState?.reviewState ?? {
      loading: false,
      diff: '',
    },
    fileWorkspaceDirty: false,
    browserStates: browserStates,
  })
}
