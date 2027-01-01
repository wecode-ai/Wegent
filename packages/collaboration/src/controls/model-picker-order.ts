import type { UnifiedModel } from '@wegent/chat-core/models'
import { OrderedItemList } from '../platform/orderedItemList'

function regionPriority(region?: string) {
  if (region === 'intranet') return 0
  if (region === 'public') return 1
  if (region === 'overseas') return 2
  return 3
}

function codexVariantOrder(label: string) {
  if (/\bastra\b/i.test(label)) return 0
  if (/\bsol\b/i.test(label)) return 1
  if (/\bterra\b/i.test(label)) return 2
  if (/\bluna\b/i.test(label)) return 3
  return 4
}

interface PickerMetadata {
  family: string
  region?: string
  modelLabel: string
  sortOrder: number
}

// Extract the sort keys once. Model controls and label parsing are expensive inside a comparator.
export function pickerEntry(model: UnifiedModel, metadata: PickerMetadata) {
  const { family, region, modelLabel, sortOrder } = metadata
  const official = family === 'codex-official'
  return {
    model,
    modelLabel,
    sortOrder,
    region: official ? 0 : regionPriority(region),
    variant: official ? codexVariantOrder(modelLabel) : 0,
    version: modelLabel.match(/\d+/g)?.map(Number) ?? [],
  }
}

type Entry = ReturnType<typeof pickerEntry>

export function comparePickerEntries(a: Entry, b: Entry) {
  if (a.region !== b.region) return a.region - b.region
  for (let i = 0; i < Math.max(a.version.length, b.version.length); i++) {
    const left = a.version[i] ?? 0
    const right = b.version[i] ?? 0
    if (left !== right) return right - left
  }
  return (
    a.variant - b.variant || a.sortOrder - b.sortOrder || a.modelLabel.localeCompare(b.modelLabel)
  )
}

// Native sorting cannot yield in the middle of a large family. The incremental path
// preserves stable ordering (including ties) while allowing the caller to pause.
export function* sortPickerItems<T>(
  items: T[],
  compare: (a: T, b: T) => number,
  incremental: boolean
) {
  if (!incremental || items.length <= 64) return items.sort(compare)
  const order = new OrderedItemList<number>((a, b) => compare(items[a], items[b]) || a - b)
  for (let i = 0; i < items.length; i++) {
    order.insert(i)
    yield
  }
  const sorted: T[] = []
  for (const index of order) {
    sorted.push(items[index])
    yield
  }
  return sorted
}
