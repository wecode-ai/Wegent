export type BrowserFindAction = 'open' | 'next' | 'previous' | 'close'

export function rightWorkspaceBrowserToggleKey(isMac: boolean): string {
  return isMac ? 'Shift+Command+B' : 'Control+Shift+B'
}

export function normalizeKeybinding(value: string): string {
  const parts = value
    .split('+')
    .map(part => normalizeKeyPart(part.trim()))
    .filter(Boolean)
  const key = parts.pop()
  if (!key) return ''

  const modifiers = ['Control', 'Alt', 'Shift', 'Command'].filter(modifier =>
    parts.includes(modifier)
  )
  return [...modifiers, key].join('+')
}

export function keybindingFromKeyboardEvent(
  event: Pick<KeyboardEvent, 'key' | 'code' | 'ctrlKey' | 'altKey' | 'shiftKey' | 'metaKey'>,
  preferPhysicalKey = false
): string {
  const key = normalizeKeyPart(
    event.altKey || preferPhysicalKey
      ? keybindingKeyFromPhysicalCode(event.code) || event.key
      : event.key
  )
  const mainKey = key && !['Command', 'Control', 'Alt', 'Shift'].includes(key) ? key : null
  if (!mainKey) return ''

  const includeShift = event.shiftKey && key !== 'Plus' && key !== 'Minus'
  return [
    event.ctrlKey ? 'Control' : null,
    event.altKey ? 'Alt' : null,
    includeShift ? 'Shift' : null,
    event.metaKey ? 'Command' : null,
    mainKey,
  ]
    .filter(Boolean)
    .join('+')
}

function normalizeKeyPart(value: string): string {
  const lower = value.toLowerCase()
  if (['cmd', 'command', 'meta', '⌘'].includes(lower)) return 'Command'
  if (['ctrl', 'control', '⌃'].includes(lower)) return 'Control'
  if (['alt', 'option', 'opt', '⌥'].includes(lower)) return 'Alt'
  if (['shift', '⇧'].includes(lower)) return 'Shift'
  if (lower === ' ') return 'Space'
  if (lower === 'escape') return 'Esc'
  if (lower === '+' || lower === '=' || lower === 'plus') return 'Plus'
  if (lower === '-' || lower === '_' || lower === 'minus') return 'Minus'
  if (value.length === 1) return value.toUpperCase()
  return value
}

export function keybindingKeyFromPhysicalCode(code: string): string {
  if (/^Key[A-Z]$/.test(code)) return code.slice(3)
  if (/^Digit[0-9]$/.test(code)) return code.slice(5)

  return (
    {
      Space: 'Space',
      Equal: 'Plus',
      Minus: 'Minus',
      Backquote: '`',
      BracketLeft: '[',
      BracketRight: ']',
      Backslash: '\\',
      Semicolon: ';',
      Quote: "'",
      Comma: ',',
      Period: '.',
      Slash: '/',
    }[code] ?? ''
  )
}
