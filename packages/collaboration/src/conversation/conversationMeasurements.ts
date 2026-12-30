import type { ConversationVirtualizer } from './useConversationVirtualizer'

export interface MeasurementBatch {
  rows: Set<HTMLElement>
  completions: Set<() => void>
  beforeYield: Set<() => void>
}

/** One committed list shares its pending batch with the scroll observer. */
export class ConversationMeasurements {
  batch: MeasurementBatch | null = null
  layoutVersion = 0
  progress = 0
  onDrain?: () => void
  onReset?: () => void

  advanceLayoutVersion() {
    this.layoutVersion++
    this.onReset?.()
  }
}

// Match resizeItem's baseline. During a notification the keyed cache can already
// contain the new size while the computed layout still describes the old one.
export function cachedRowSize(instance: ConversationVirtualizer, index: number) {
  if (!Number.isInteger(index) || index < 0 || index >= instance.options.count) return undefined
  const key = instance.options.getItemKey(index)
  const size = instance.itemSizeCache.get(key)
  if (size !== undefined) return size
  const item = instance.measurementsCache[index]
  return item?.key === key ? item.size : undefined
}
