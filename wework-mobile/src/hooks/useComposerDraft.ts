import { useLayoutEffect, useMemo, useReducer, useRef, useSyncExternalStore } from 'react'
import {
  createScopedDraftStore,
  useScopedDraft,
  type ScopedDraftStore,
} from '../../../wework/src/features/workbench/scopedDraftStore'

import type { ComposerAttachmentItem } from '@/components/ComposerAttachmentStrip'

function createAttachmentDraft() {
  let items: ComposerAttachmentItem[] = []
  const listeners = new Set<() => void>()
  return {
    read: () => items,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    update(change: (current: ComposerAttachmentItem[]) => ComposerAttachmentItem[]) {
      const next = change(items)
      if (next === items) return
      items = next
      listeners.forEach(listener => listener())
    },
  }
}

export interface ComposerDraft {
  store: ScopedDraftStore
  scope: string
  files: ReturnType<typeof createAttachmentDraft>
}

// Only completed uploads belong to the draft. Pickers and pending imports
// remain tied to the mounted composer and are cancelled when it changes.
function createDeviceDrafts() {
  const store = createScopedDraftStore()
  const devices = new Map<string, ReturnType<typeof createAttachmentDraft>>()
  return (scope: string): ComposerDraft => {
    let files = devices.get(scope)
    if (!files) {
      files = createAttachmentDraft()
      devices.set(scope, files)
    }
    return { store, scope, files }
  }
}

export function useConversationDrafts(
  entry: number,
  conversationKey: string,
  backendSession: string | null
) {
  // A provisional task belongs to the same entry. Re-entering that task also
  // keeps its draft, while a new blank entry or an explicit device change does not.
  const previous = useRef({ entry, conversationKey, draftEntry: entry })
  const sameTask =
    !conversationKey.startsWith('new:') && previous.current.conversationKey === conversationKey
  const draftEntry =
    previous.current.entry === entry || sameTask ? previous.current.draftEntry : entry
  useLayoutEffect(() => {
    previous.current = { entry, conversationKey, draftEntry }
  }, [entry, conversationKey, draftEntry])
  const [deviceChoice, changeDeviceChoice] = useReducer(value => value + 1, 0)
  const phoneDrafts = useMemo(createDeviceDrafts, [draftEntry, deviceChoice])
  const remoteDrafts = useMemo(createDeviceDrafts, [draftEntry, backendSession, deviceChoice])
  return { phoneDrafts, remoteDrafts, changeDeviceChoice }
}

export function useComposerDraft(draft: ComposerDraft | undefined, attachmentScopeKey?: string) {
  const files = useMemo(
    () => draft?.files ?? createAttachmentDraft(),
    [draft?.files, attachmentScopeKey]
  )
  const attachments = useSyncExternalStore(files.subscribe, files.read)
  const store = useMemo(() => draft?.store ?? createScopedDraftStore(), [draft?.store])
  const scope = draft?.scope ?? ''
  const { value: message } = useScopedDraft(store, scope)
  const setMessage = (value: string) => store.write(scope, value)
  const captureSubmission = () => {
    // Voice input may have just written the final transcript before this render.
    const submitted = store.read(scope)
    return () => {
      if (store.read(scope) === submitted) setMessage('')
      if (!attachments.length) return
      files.update(current => {
        if (current === attachments) return []
        // A late receipt must not remove files added after reconnecting.
        const sent = new Set(attachments)
        return current.filter(item => !sent.has(item))
      })
    }
  }
  return { message, setMessage, attachments, setAttachments: files.update, captureSubmission }
}
