// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createContext, useContext, useCallback, useSyncExternalStore } from 'react'
import type { CollaborationTemplateStore } from './store'

export const CollaborationTemplateContext = createContext<CollaborationTemplateStore | null>(null)
export const useCollaborationTemplateStore = () => useContext(CollaborationTemplateContext)

export function useTemplateRecord(store: CollaborationTemplateStore, identity?: string) {
  const subscribe = useCallback(
    (listener: () => void) => (identity ? store.subscribeRecord(identity, listener) : () => {}),
    [store, identity]
  )
  const read = () => (identity ? store.getRecord(identity) : undefined)
  return useSyncExternalStore(subscribe, read, read)
}

export function useTemplateRecords(store: CollaborationTemplateStore) {
  const subscribe = useCallback(
    (listener: () => void) => {
      const unsubscribe = store.subscribe(listener)
      // Both cache and synchronization failures are published in the store snapshot.
      void store
        .load()
        .then(() => store.synchronize())
        .catch(() => undefined)
      return unsubscribe
    },
    [store]
  )
  return useSyncExternalStore(subscribe, store.getSnapshot, store.getSnapshot)
}
