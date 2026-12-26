import { isElectronRuntime } from './runtime-environment'
import { navigateTo } from './navigation'
import { getPlatform } from './platform'
import type { WorkspaceTab } from '@/features/workspace-tabs/workspaceTabs'
import { requestDesktopSidebarToggle } from '@/components/layout/useDesktopSidebarCollapsed'
import {
  keybindingFromKeyboardEvent,
  keybindingKeyFromPhysicalCode,
  normalizeKeybinding,
} from '../../electron/src/shared/workbench-shortcut-keys'

export { keybindingFromKeyboardEvent, normalizeKeybinding }

export const OPEN_TERMINAL_COMMAND = 'openTerminal'
export const OPEN_SETTINGS_COMMAND = 'openSettings'
export const OPEN_SEARCH_COMMAND = 'openSearch'
export const GO_BACK_COMMAND = 'goBack'
export const GO_FORWARD_COMMAND = 'goForward'
export const TOGGLE_SIDEBAR_COMMAND = 'toggleSidebar'
export const TOGGLE_SIDE_PANEL_COMMAND = 'toggleSidePanel'
export const TOGGLE_MODEL_SELECTOR_COMMAND = 'toggleModelSelector'
export const TOGGLE_PRIORITY_FILTER_COMMAND = 'togglePriorityFilter'
export const COLLAPSE_READ_CONVERSATIONS_COMMAND = 'collapseReadConversations'
export const INCREASE_FONT_SIZE_COMMAND = 'increaseFontSize'
export const DECREASE_FONT_SIZE_COMMAND = 'decreaseFontSize'
export const RESET_FONT_SIZE_COMMAND = 'resetFontSize'
export const WEWORK_TOGGLE_WORKSPACE_PANEL_EVENT = 'wework:toggle-workspace-panel'
export const WEWORK_CLOSE_WORKSPACE_EVENT = 'wework:close-workspace'
export const WEWORK_STEP_FONT_SIZE_EVENT = 'wework:step-font-size'
export const WEWORK_RESET_FONT_SIZE_EVENT = 'wework:reset-font-size'
export const KEYBINDINGS_CHANGED_EVENT = 'wework:keybindings-changed'
export const ACTIVE_KEYBINDINGS_CHANGED_EVENT = 'wework:active-keybindings-changed'
export const MODEL_SELECTOR_BUTTON_TEST_ID = 'model-selector-button'

export interface KeybindingOverride {
  command: string
  key: string | null
}

export interface KeybindingCommand {
  command: string
  defaultKey: string
  secondaryKeys?: string[]
}

export const DEFAULT_KEYBINDINGS: KeybindingCommand[] = [
  {
    command: OPEN_TERMINAL_COMMAND,
    defaultKey: 'Command+J',
  },
  {
    command: OPEN_SETTINGS_COMMAND,
    defaultKey: 'Command+,',
  },
  {
    command: OPEN_SEARCH_COMMAND,
    defaultKey: 'Command+K',
  },
  {
    command: GO_BACK_COMMAND,
    defaultKey: 'Command+[',
    secondaryKeys: ['Mouse Back'],
  },
  {
    command: GO_FORWARD_COMMAND,
    defaultKey: 'Command+]',
    secondaryKeys: ['Mouse Forward'],
  },
  {
    command: TOGGLE_SIDEBAR_COMMAND,
    defaultKey: 'Command+B',
  },
  {
    command: TOGGLE_SIDE_PANEL_COMMAND,
    defaultKey: 'Alt+Command+B',
  },
  {
    command: TOGGLE_MODEL_SELECTOR_COMMAND,
    defaultKey: 'Control+Shift+M',
  },
  {
    command: TOGGLE_PRIORITY_FILTER_COMMAND,
    defaultKey: 'Alt+Command+U',
  },
  {
    command: COLLAPSE_READ_CONVERSATIONS_COMMAND,
    defaultKey: 'Alt+Shift+Command+R',
  },
  {
    command: INCREASE_FONT_SIZE_COMMAND,
    defaultKey: 'Command+Plus',
  },
  {
    command: DECREASE_FONT_SIZE_COMMAND,
    defaultKey: 'Command+Minus',
  },
  {
    command: RESET_FONT_SIZE_COMMAND,
    defaultKey: 'Command+0',
  },
]

const WIN_DEFAULT_KEYBINDINGS: KeybindingCommand[] = DEFAULT_KEYBINDINGS.map(item => ({
  ...item,
  defaultKey: item.defaultKey.replace('Command', 'Control'),
  secondaryKeys: item.secondaryKeys,
}))

export function getDefaultKeybindings(platform = getPlatform()): KeybindingCommand[] {
  return platform === 'win' ? WIN_DEFAULT_KEYBINDINGS : DEFAULT_KEYBINDINGS
}

let activeKeybindings = mergeKeybindings([])

export function mergeKeybindings(
  overrides: KeybindingOverride[],
  platform = getPlatform(),
  contributions: readonly KeybindingCommand[] = []
): Record<string, string | null> {
  const merged = new Map<string, string | null>(
    [...getDefaultKeybindings(platform), ...contributions].map(item => [
      item.command,
      normalizeKeybinding(item.defaultKey),
    ])
  )
  overrides.forEach(item => {
    if (!item.command) return
    merged.set(item.command, item.key ? normalizeKeybinding(item.key) : null)
  })
  return Object.fromEntries(merged.entries())
}

export function navigationModifierHeld(event: KeyboardEvent): boolean {
  return getPlatform() === 'mac' ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey
}

export function navigationShortcutKey(event: KeyboardEvent): string {
  if (event.defaultPrevented || event.isComposing || event.altKey || !navigationModifierHeld(event))
    return ''
  return keybindingKeyFromPhysicalCode(event.code) || event.key
}

export function setActiveKeybindings(
  overrides: KeybindingOverride[],
  contributions: readonly KeybindingCommand[] = []
): Record<string, string | null> {
  activeKeybindings = mergeKeybindings(overrides, getPlatform(), contributions)
  window.dispatchEvent(new CustomEvent(ACTIVE_KEYBINDINGS_CHANGED_EVENT))
  return activeKeybindings
}

export function getActiveKeybinding(command: string): string | null {
  return activeKeybindings[command] ?? null
}

/** Serialize native shortcut updates and coalesce changes while a write is in flight. */
export function createNativePanelShortcutSync(
  write: (key: string | null) => Promise<unknown>,
  onError: (error: unknown) => void
) {
  let desired: { key: string | null } | undefined
  let applied: string | null | undefined
  let syncing = false
  const drain = async () => {
    if (syncing) return
    syncing = true
    try {
      while (desired && desired.key !== applied) {
        const request = desired
        try {
          await write(request.key)
          applied = request.key
        } catch (error) {
          applied = undefined
          onError(error)
          if (desired === request) return
        }
      }
    } finally {
      syncing = false
    }
  }
  return {
    update(key: string | null) {
      if (desired?.key !== key) desired = { key }
      return drain()
    },
    reset() {
      desired = undefined
      applied = undefined
    },
  }
}

export function isEditableShortcutTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false
  if (target.closest('.xterm')) return false
  const tagName = target.tagName.toLowerCase()
  return (
    target.isContentEditable ||
    tagName === 'input' ||
    tagName === 'textarea' ||
    tagName === 'select'
  )
}

const PANEL_TOGGLE_COMMANDS = new Set([
  OPEN_TERMINAL_COMMAND,
  TOGGLE_SIDEBAR_COMMAND,
  TOGGLE_SIDE_PANEL_COMMAND,
])

const BROWSER_PANEL_OWNED_COMMANDS = new Set([
  GO_BACK_COMMAND,
  GO_FORWARD_COMMAND,
  INCREASE_FONT_SIZE_COMMAND,
  DECREASE_FONT_SIZE_COMMAND,
  RESET_FONT_SIZE_COMMAND,
])

export function isWorkbenchToggleCommand(command: string): boolean {
  return PANEL_TOGGLE_COMMANDS.has(command) || command === TOGGLE_MODEL_SELECTOR_COMMAND
}

export function shouldIgnoreWorkbenchShortcut(event: KeyboardEvent, command?: string): boolean {
  if (event.isComposing) return true
  const target = event.target
  if (
    command &&
    BROWSER_PANEL_OWNED_COMMANDS.has(command) &&
    target instanceof HTMLElement &&
    (target.closest('[data-testid="workspace-browser-panel"][data-browser-page-active="true"]') ||
      (target.closest('[data-testid="workspace-browser-find-bar"]') &&
        Boolean(
          document.querySelector(
            '[data-testid="workspace-browser-panel"][data-browser-page-active="true"]:not(.hidden)'
          )
        )))
  ) {
    return true
  }
  if (!isEditableShortcutTarget(target)) return false
  // Conversation autofocus must not disable workbench commands. Keep typing
  // and Option-only text input in the editor, including custom bare-key bindings.
  if ((!event.metaKey && !event.ctrlKey) || !(target instanceof HTMLElement)) return true
  if (target.closest('[data-testid="chat-message-input"]')) return false
  if (
    command &&
    PANEL_TOGGLE_COMMANDS.has(command) &&
    target.closest(
      '[data-testid="workspace-browser-panel"], [data-testid="workspace-browser-find-bar"], [data-testid="conversation-find-bar"]'
    )
  )
    return false
  if (
    command === TOGGLE_MODEL_SELECTOR_COMMAND &&
    target.closest('[data-model-selector-layer="true"]')
  )
    return false
  return true
}

/** Give the foreground layer first refusal before closing a top-level workspace tab. */
export function requestWorkspaceClose(activeTab: WorkspaceTab, tabCount: number): boolean {
  const dialog = document.activeElement?.closest(
    'dialog[open], [role="dialog"], [role="alertdialog"]'
  )
  if (dialog) {
    if (dialog instanceof HTMLDialogElement) dialog.requestClose()
    else {
      // Let the dialog's existing dismissal policy handle Escape, including blocked dismissal.
      dialog.dispatchEvent(
        new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
      )
    }
    return true
  }
  // Extra tabs close as a whole. Only the pinned or sole task tab owns the home screen.
  const homeTabId =
    activeTab.kind === 'task' && (activeTab.fixed || tabCount === 1) ? activeTab.id : null
  return !window.dispatchEvent(
    new CustomEvent(WEWORK_CLOSE_WORKSPACE_EVENT, { cancelable: true, detail: homeTabId })
  )
}

export function dispatchOpenTerminalShortcut() {
  window.dispatchEvent(new CustomEvent(WEWORK_TOGGLE_WORKSPACE_PANEL_EVENT, { detail: 'bottom' }))
}

export function dispatchOpenSettingsShortcut() {
  navigateTo('/settings')
}

export function dispatchGoBackShortcut() {
  window.history.back()
}

export function dispatchGoForwardShortcut() {
  window.history.forward()
}

export function dispatchToggleSidebarShortcut() {
  if (requestDesktopSidebarToggle()) return
  const toggleButton = Array.from(
    document.querySelectorAll<HTMLButtonElement>('[data-sidebar-toggle]')
  ).find(
    button =>
      !button.disabled &&
      !button.closest('[inert], [aria-hidden="true"]') &&
      button.getClientRects().length > 0 &&
      getComputedStyle(button).visibility === 'visible'
  )
  toggleButton?.click()
}

export function dispatchToggleSidePanelShortcut() {
  window.dispatchEvent(new CustomEvent(WEWORK_TOGGLE_WORKSPACE_PANEL_EVENT, { detail: 'right' }))
}

export function dispatchToggleModelSelectorShortcut() {
  const selector = `[data-testid="${MODEL_SELECTOR_BUTTON_TEST_ID}"]:not([disabled])`
  const focus = document.activeElement
  const picker = focus?.closest<HTMLElement>('[data-model-selector-layer="true"]')
  if (picker?.id) {
    document
      .querySelector<HTMLButtonElement>(`${selector}[aria-controls="${CSS.escape(picker.id)}"]`)
      ?.click()
    return
  }
  const owner =
    focus?.closest('[data-testid="project-chat-composer"]') ??
    document.querySelector('[data-active-workbench-pane="true"]') ??
    document
  owner
    .querySelector<HTMLButtonElement>(
      `${selector}:not([inert], [inert] *, [aria-hidden="true"], [aria-hidden="true"] *)`
    )
    ?.click()
}

export function dispatchStepFontSizeShortcut(delta: -1 | 1) {
  window.dispatchEvent(new CustomEvent(WEWORK_STEP_FONT_SIZE_EVENT, { detail: { delta } }))
}

export function dispatchResetFontSizeShortcut() {
  window.dispatchEvent(new CustomEvent(WEWORK_RESET_FONT_SIZE_EVENT))
}

const BUILTIN_SHORTCUT_HANDLERS: Readonly<Record<string, () => void>> = {
  [OPEN_TERMINAL_COMMAND]: dispatchOpenTerminalShortcut,
  [OPEN_SETTINGS_COMMAND]: dispatchOpenSettingsShortcut,
  [GO_BACK_COMMAND]: dispatchGoBackShortcut,
  [GO_FORWARD_COMMAND]: dispatchGoForwardShortcut,
  [TOGGLE_SIDEBAR_COMMAND]: dispatchToggleSidebarShortcut,
  [TOGGLE_SIDE_PANEL_COMMAND]: dispatchToggleSidePanelShortcut,
  [TOGGLE_MODEL_SELECTOR_COMMAND]: dispatchToggleModelSelectorShortcut,
  [INCREASE_FONT_SIZE_COMMAND]: () => dispatchStepFontSizeShortcut(1),
  [DECREASE_FONT_SIZE_COMMAND]: () => dispatchStepFontSizeShortcut(-1),
  [RESET_FONT_SIZE_COMMAND]: dispatchResetFontSizeShortcut,
}

export function isBuiltinShortcutCommand(command: string): boolean {
  return command in BUILTIN_SHORTCUT_HANDLERS
}

export function dispatchBuiltinShortcutCommand(command: string): boolean {
  const handler = BUILTIN_SHORTCUT_HANDLERS[command]
  if (!handler) return false
  handler()
  return true
}

export function shortcutsAvailable(): boolean {
  return isElectronRuntime()
}
