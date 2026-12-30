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

export function platformKeybindings(windows: boolean): KeybindingCommand[] {
  return windows ? WIN_DEFAULT_KEYBINDINGS : DEFAULT_KEYBINDINGS
}

export const KEYBINDINGS_CHANGED_EVENT = 'wework:keybindings-changed'
