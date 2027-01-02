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

import {
  OPEN_TERMINAL_COMMAND,
  OPEN_SETTINGS_COMMAND,
  GO_BACK_COMMAND,
  GO_FORWARD_COMMAND,
  TOGGLE_SIDEBAR_COMMAND,
  TOGGLE_SIDE_PANEL_COMMAND,
  TOGGLE_MODEL_SELECTOR_COMMAND,
  INCREASE_FONT_SIZE_COMMAND,
  DECREASE_FONT_SIZE_COMMAND,
  RESET_FONT_SIZE_COMMAND,
  platformKeybindings,
  type KeybindingCommand,
  type KeybindingOverride,
} from '../../electron/src/shared/workbench-keybindings'
export * from '../../electron/src/shared/workbench-keybindings'
export const WEWORK_TOGGLE_WORKSPACE_PANEL_EVENT = 'wework:toggle-workspace-panel'
export const WEWORK_CLOSE_WORKSPACE_EVENT = 'wework:close-workspace'
export const WEWORK_STEP_FONT_SIZE_EVENT = 'wework:step-font-size'
export const WEWORK_RESET_FONT_SIZE_EVENT = 'wework:reset-font-size'
export const ACTIVE_KEYBINDINGS_CHANGED_EVENT = 'wework:active-keybindings-changed'
export const MODEL_SELECTOR_BUTTON_TEST_ID = 'model-selector-button'

export function getDefaultKeybindings(platform = getPlatform()): KeybindingCommand[] {
  return platformKeybindings(platform === 'win')
}

/** Match complete keys in any order, including adjacent keycap symbols. */
export function createKeybindingMatcher(query: string) {
  const parts = new Set<string>()
  const tokens = query
    .trim()
    .replace(/\+$/, ' Plus')
    .matchAll(/[⌘⌃⌥⇧]|[^+\s⌘⌃⌥⇧]+/gu)
  for (const [token] of tokens) {
    // A binding contains at most four modifiers and one main key.
    const part = normalizeKeybinding(
      token.replace(/[↵⏎]/g, 'Enter').replace(/−/g, '-')
    ).toLowerCase()
    if (parts.size === 5 || parts.has(part)) return () => false
    parts.add(part)
  }

  return (key: string | null) => {
    if (!key || !parts.size) return false
    const keys = key.toLowerCase().split('+')
    for (const part of parts) {
      if (!keys.includes(part)) return false
    }
    return true
  }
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

export function navigationModifierHeld(event: Pick<KeyboardEvent, 'metaKey' | 'ctrlKey'>): boolean {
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
