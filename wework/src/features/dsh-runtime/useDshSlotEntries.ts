import { useCallback, useSyncExternalStore } from 'react'

import {
  getDshSlotEntries,
  type WeworkDshSlotEntry,
  type WeworkDshSlotName,
} from './dshUiSlots'

export function useDshSlotEntries<T extends WeworkDshSlotEntry>(
  slotName: WeworkDshSlotName
): readonly T[] {
  const runtime = window.__WEWORK_DSH_UI__
  const subscribe = useCallback(
    (listener: () => void) => runtime?.subscribe(slotName, listener) ?? (() => {}),
    [runtime, slotName]
  )
  const getSnapshot = useCallback(() => getDshSlotEntries<T>(slotName), [slotName])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}
