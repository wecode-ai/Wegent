import { useLayoutEffect, useMemo, useReducer, useRef } from 'react'
import {
  createScopedDraftStore,
  useScopedDraft,
  type ScopedDraftStore,
} from '../../../wework/src/features/workbench/scopedDraftStore'

export interface ComposerTextDraft {
  store: ScopedDraftStore
  scope: string
}

export function useConversationDrafts(
  entry: number,
  conversationKey: string,
  backendSession: string | null
) {
  // A provisional task belongs to the same entry. Re-entering that task also
  // keeps its text, while a new blank entry or an explicit device change does not.
  const previous = useRef({ entry, conversationKey, draftEntry: entry })
  const sameTask =
    !conversationKey.startsWith('new:') && previous.current.conversationKey === conversationKey
  const draftEntry =
    previous.current.entry === entry || sameTask ? previous.current.draftEntry : entry
  useLayoutEffect(() => {
    previous.current = { entry, conversationKey, draftEntry }
  }, [entry, conversationKey, draftEntry])
  const [deviceChoice, changeDeviceChoice] = useReducer(value => value + 1, 0)
  const phoneDrafts = useMemo(() => createScopedDraftStore(), [draftEntry, deviceChoice])
  const remoteDrafts = useMemo(
    () => createScopedDraftStore(),
    [draftEntry, backendSession, deviceChoice]
  )
  return { phoneDrafts, remoteDrafts, changeDeviceChoice }
}

export function useComposerText(draft?: ComposerTextDraft) {
  const store = useMemo(() => draft?.store ?? createScopedDraftStore(), [draft?.store])
  const scope = draft?.scope ?? ''
  const { value: message } = useScopedDraft(store, scope)
  const setMessage = (value: string) => store.write(scope, value)
  const captureSubmission = () => {
    // Voice input may have just written the final transcript before this render.
    const submitted = store.read(scope)
    return () => {
      if (store.read(scope) === submitted) setMessage('')
    }
  }
  return { message, setMessage, captureSubmission }
}
