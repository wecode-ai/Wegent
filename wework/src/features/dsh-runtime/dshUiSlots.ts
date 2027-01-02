export const WEWORK_DSH_SLOTS = {
  action: 'wework.action',
  app: 'wework.app',
  pluginsAction: 'wework.plugins.action',
  browserPage: 'wework.browser.page',
  boardCardStatus: 'wework.board.card.status',
  composerPrediction: 'wework.composer.prediction',
  composerAction: 'wework.composer.action',
  conversationSummary: 'wework.conversation.summary',
  home: 'wework.home',
  projectCreateSection: 'wework.project.create.section',
  projectWorkSection: 'wework.project.work.section',
  route: 'wework.route',
  runtimeProfileWorkspacePolicy: 'wework.runtime-profile.workspace-policy',
  settingsPage: 'wework.settings.page',
  settingsSection: 'wework.settings.section',
  sidebarNavigation: 'wework.sidebar.navigation',
  shellAfter: 'wework.shell.after',
  shellBefore: 'wework.shell.before',
  shellOverlay: 'wework.shell.overlay',
  statusBarItem: 'wework.statusbar.item',
  statusBarTools: 'wework.statusbar.tools',
  taskStatus: 'wework.task.status',
  workspaceMenuSection: 'wework.workspace.menu.section',
  workspaceBottomPanelTab: 'wework.workspace.bottom-panel.tab',
  workspaceSidebarTab: 'wework.workspace.sidebar.tab',
  workspaceTab: 'wework.workspace.tab',
  workspaceToolbarAction: 'wework.workspace.toolbar.action',
} as const

export type WeworkDshSlotName = (typeof WEWORK_DSH_SLOTS)[keyof typeof WEWORK_DSH_SLOTS]

export interface WeworkDshSlotEntry {
  id: string
  label?: string
  order?: number
  presentation?: 'section'
  requiredHostServices?: readonly string[]
  when?: import('../../../dsh/app-wework/client').WeworkContextExpression
  [key: string]: unknown
}

export interface WeworkDshSlotMount {
  update(props: object): void
  dispose(): void
}

interface WeworkDshUiRuntime {
  getEntries(slotName: WeworkDshSlotName): readonly WeworkDshSlotEntry[]
  subscribe(slotName: WeworkDshSlotName, listener: () => void): () => void
  attach(
    slotName: WeworkDshSlotName,
    id: string | undefined,
    container: HTMLElement,
    props: object
  ): WeworkDshSlotMount
}

const EMPTY_ENTRIES: readonly WeworkDshSlotEntry[] = []
const entrySnapshots = new Map<WeworkDshSlotName, readonly WeworkDshSlotEntry[]>()

export function getDshSlotEntries<T extends WeworkDshSlotEntry>(
  slotName: WeworkDshSlotName
): readonly T[] {
  const entries = window.__WEWORK_DSH_UI__?.getEntries(slotName) ?? EMPTY_ENTRIES
  const previous = entrySnapshots.get(slotName)
  if (entries === previous) return entries as readonly T[]
  if (
    previous &&
    previous.length === entries.length &&
    previous.every((entry, index) => entry === entries[index])
  ) {
    return previous as readonly T[]
  }
  entrySnapshots.set(slotName, entries)
  return entries as readonly T[]
}

export function subscribeDshSlot(slotName: WeworkDshSlotName, listener: () => void): () => void {
  return window.__WEWORK_DSH_UI__?.subscribe(slotName, listener) ?? (() => {})
}

export function attachDshSlot(
  slotName: WeworkDshSlotName,
  id: string | undefined,
  container: HTMLElement,
  props: object
): WeworkDshSlotMount | null {
  return window.__WEWORK_DSH_UI__?.attach(slotName, id, container, props) ?? null
}

declare global {
  interface Window {
    __WEWORK_DSH_UI__?: WeworkDshUiRuntime
  }
}
