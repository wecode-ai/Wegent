import { useCallback, useSyncExternalStore } from 'react'

import {
  getDshSlotEntries,
  subscribeDshSlot,
  type WeworkDshSlotEntry,
  type WeworkDshSlotName,
} from './dshUiSlots'

export function useDshSlotEntries<T extends WeworkDshSlotEntry>(
  slotName: WeworkDshSlotName
): readonly T[] {
  const subscribe = useCallback(
    (listener: () => void) => subscribeDshSlot(slotName, listener),
    [slotName]
  )
  const getSnapshot = useCallback(() => getDshSlotEntries<T>(slotName), [slotName])
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
}
