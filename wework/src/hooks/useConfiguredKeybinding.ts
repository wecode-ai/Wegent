import { subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { useSyncExternalStore } from 'react'
import { ACTIVE_KEYBINDINGS_CHANGED_EVENT, getActiveKeybinding } from '@/lib/keybindings'

function subscribe(listener: () => void): () => void {
  window.addEventListener(ACTIVE_KEYBINDINGS_CHANGED_EVENT, listener)
  return () => window.removeEventListener(ACTIVE_KEYBINDINGS_CHANGED_EVENT, listener)
}

export function useConfiguredKeybinding(command: string | null): string | null {
  return useSyncExternalStore(command ? subscribe : subscribeIdleResource, () =>
    command ? getActiveKeybinding(command) : null
  )
}
