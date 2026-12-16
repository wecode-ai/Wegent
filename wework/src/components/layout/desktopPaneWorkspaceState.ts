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

export interface DesktopPaneWorkspaceSnapshot {
  centralHarnessStarting: boolean
  centralHarnessError: string | null
  rightPanelOpen: boolean
  rightPanelExpanded: boolean
  rightPanelView: RightWorkspacePanelView
  rightPanelTabs: RightWorkspacePanelTab[]
  closedBrowserTabs: ClosedBrowserTab[]
  selectedAssistantPlan: SelectedAssistantPlan | null
  selectedSubagentConversationId: string | null
  subagentTranscripts: Record<string, SubagentTranscriptState>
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
      if (!alive) return
      const active = snapshot.rightPanelView
      // A download prompt can outlive the selected tab or either neighbor. Capture
      // the visible neighbors in the existing removal pass over the live tabs.
      let removed = false
      let removedIndex = -1
      let left: RightWorkspacePanelTab | undefined
      let next = active !== 'launcher' && active !== tab && isAvailable(active) ? active : undefined
      const rightPanelTabs = snapshot.rightPanelTabs.filter((candidate, index) => {
        if (candidate === tab) {
          removed = true
          removedIndex = index
          return false
        }
        if (!next && isAvailable(candidate)) {
          if (removed) next = candidate
          else left = candidate
        }
        return true
      })
      if (!removed && active !== tab) return
      const remaining = next ?? left
      snapshot = {
        ...snapshot,
        rightPanelTabs,
        rightPanelView: active === 'launcher' || !remaining ? 'launcher' : remaining,
        rightPanelOpen: Boolean(remaining) && snapshot.rightPanelOpen,
        rightPanelExpanded: Boolean(remaining) && snapshot.rightPanelExpanded,
      }
      publish()
      return { ...snapshot, removedIndex }
    },
    setSelectedAssistantPlan: (
      value: SetStateAction<DesktopPaneWorkspaceSnapshot['selectedAssistantPlan']>
    ) => update('selectedAssistantPlan', value),
    setSelectedSubagentConversationId: (
      value: SetStateAction<DesktopPaneWorkspaceSnapshot['selectedSubagentConversationId']>
    ) => update('selectedSubagentConversationId', value),
    setSubagentTranscripts: (
      value: SetStateAction<DesktopPaneWorkspaceSnapshot['subagentTranscripts']>
    ) => update('subagentTranscripts', value),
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
    recordClosedBrowserTab(entry: ClosedBrowserTab) {
      if (!alive) return
      const next = [...snapshot.closedBrowserTabs, entry].slice(-MAX_CLOSED_BROWSER_TABS)
      snapshot = { ...snapshot, closedBrowserTabs: next }
      publish()
    },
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
    selectedSubagentConversationId: null,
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
