import { useLayoutEffect, useMemo, useReducer, useRef, useSyncExternalStore } from 'react'
import {
  createScopedDraftStore,
  useScopedDraft,
  type ScopedDraftStore,
} from '../../../wework/src/features/workbench/scopedDraftStore'

import type { ComposerAttachmentItem } from '@/components/ComposerAttachmentStrip'
import type { RuntimeComposerApp } from '@/types/runtime'

function createDraftField<T extends unknown[] | boolean>(initial: T) {
  let snapshot = { value: initial }
  const listeners = new Set<() => void>()
  return {
    read: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
      }
    },
    update(change: T | ((current: T) => T)) {
      const value = typeof change === 'function' ? change(snapshot.value) : change
      if (value === snapshot.value) return
      snapshot = { value }
      listeners.forEach(listener => listener())
    },
  }
}

function createSelections() {
  return {
    files: createDraftField<ComposerAttachmentItem[]>([]),
    apps: createDraftField<RuntimeComposerApp[]>([]),
    goal: createDraftField<boolean>(false),
  }
}

export interface ComposerDraft {
  store: ScopedDraftStore
  scope: string
  selections: ReturnType<typeof createSelections>
}

export function createAssistantDraft(scope: string) {
  return {
    store: createScopedDraftStore(),
    scope,
    selections: createSelections(),
    starting: createDraftField<boolean>(false),
  }
}

// Only completed uploads belong to the draft. Pickers and pending imports
// remain tied to the mounted composer and are cancelled when it changes.
function createDeviceDrafts() {
  const store = createScopedDraftStore()
  const devices = new Map<string, ComposerDraft>()
  return (scope: string): ComposerDraft => {
    let draft = devices.get(scope)
    if (!draft) {
      draft = { store, scope, selections: createSelections() }
      devices.set(scope, draft)
    }
    return draft
  }
}

export function useConversationDrafts(
  entry: number,
  conversationKey: string,
  backendSession: string | null,
  deviceId: string | null,
  phoneLocal: boolean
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
  // An unavailable executor can still own edits, but never grants execution.
  const last = useRef<{ owner: typeof remoteDrafts; draft: ComposerDraft } | null>(null)
  const owner = phoneLocal ? phoneDrafts : remoteDrafts
  const previousOwner = last.current
  const retained =
    previousOwner && (previousOwner.owner === remoteDrafts || previousOwner.owner === phoneDrafts)
      ? previousOwner
      : null
  const composerDraft = deviceId ? owner(deviceId) : retained?.draft
  useLayoutEffect(() => {
    if (deviceId && composerDraft) last.current = { owner, draft: composerDraft }
    else if (!composerDraft) last.current = null
  }, [owner, deviceId, composerDraft])
  return { composerDraft, changeDeviceChoice }
}

export function useComposerDraft(draft: ComposerDraft | undefined, attachmentScopeKey?: string) {
  const { files, apps, goal } = useMemo(
    () => draft?.selections ?? createSelections(),
    [draft?.selections, attachmentScopeKey]
  )
  const { value: attachments } = useSyncExternalStore(files.subscribe, files.read)
  const { value: selectedApps } = useSyncExternalStore(apps.subscribe, apps.read)
  const goalSnapshot = useSyncExternalStore(goal.subscribe, goal.read)
  const store = useMemo(() => draft?.store ?? createScopedDraftStore(), [draft?.store])
  const scope = draft?.scope ?? ''
  const { value: message } = useScopedDraft(store, scope)
  const setMessage = (value: string) => store.write(scope, value)
  const captureSubmission = () => {
    // Voice input may have just written the final transcript before this render.
    const submitted = store.read(scope)
    return () => {
      if (store.read(scope) === submitted) setMessage('')
      if (goal.read() === goalSnapshot) goal.update(false)
      if (selectedApps.length) apps.update(remainingAfterSend(selectedApps))
      if (attachments.length) files.update(remainingAfterSend(attachments))
    }
  }
  return {
    message,
    setMessage,
    attachments,
    setAttachments: files.update,
    selectedApps,
    setSelectedApps: apps.update,
    goalDraftActive: goalSnapshot.value,
    setGoalDraftActive: goal.update,
    captureSubmission,
  }
}

// A late receipt must not remove items added after reconnecting.
function remainingAfterSend<T>(submitted: T[]) {
  return (current: T[]) => {
    if (current === submitted) return []
    const sent = new Set(submitted)
    return current.filter(item => !sent.has(item))
  }
}
