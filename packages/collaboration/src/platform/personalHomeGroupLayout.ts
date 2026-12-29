import { OrderedItemList } from './orderedItemList'
import type { PersonalHomeGroupView } from './personalHomeGroups'

const HEADER_HEIGHT = 50
export const ESTIMATED_PERSONAL_ISSUE_ROW_HEIGHT = 76

const compareKeys = (left: string, right: string) => (left < right ? -1 : left > right ? 1 : 0)

/** Persistent collapse preferences survive query changes without copying all toggled keys. */
export class PersonalHomeGroupOverrides {
  private keys = new OrderedItemList(compareKeys)
  readonly token = {}
  previousToken?: object
  changedKey?: string

  get size() {
    return this.keys.size
  }

  has(key: string): boolean {
    return this.keys.indexOf(key) >= 0
  }

  toggle(key: string): PersonalHomeGroupOverrides {
    const next = new PersonalHomeGroupOverrides()
    next.keys = this.keys.snapshot()
    next.previousToken = this.token
    next.changedKey = key
    if (!next.keys.remove(key)) next.keys.insert(key)
    return next
  }

  [Symbol.iterator](): IterableIterator<string> {
    return this.keys[Symbol.iterator]()
  }
}

export interface PersonalHomeGroupLayoutItem {
  view: PersonalHomeGroupView
  collapsed: boolean
  height: number
}

interface PositionedGroup<Group> extends PersonalHomeGroupLayoutItem {
  group: Group
}

interface LayoutPair<Group> {
  expanded: PositionedGroup<Group>
  collapsed: PositionedGroup<Group>
}

type KeyedGroup<Group> = { key: string; item?: PositionedGroup<Group> }

export interface PersonalHomeGroupLayoutSnapshot extends Iterable<PersonalHomeGroupLayoutItem> {
  length: number
  totalHeight: number
  hasKey(key: string): boolean
  indexOfKey(key: string): number
  indexAt(offset: number): number
  offsetAt(index: number): number
  getAt(index: number): PersonalHomeGroupLayoutItem | undefined
  slice(start: number, end: number): PersonalHomeGroupLayoutItem[]
}

/** Three path-copied ordered layouts keep individual changes logarithmic and toggle-all constant. */
export class PersonalHomeGroupLayout<Group extends { view: PersonalHomeGroupView }> {
  private expanded: OrderedItemList<PositionedGroup<Group>>
  private collapsed: OrderedItemList<PositionedGroup<Group>>
  private current: OrderedItemList<PositionedGroup<Group>>
  private readonly keyed = new OrderedItemList<KeyedGroup<Group>>((left, right) =>
    compareKeys(left.key, right.key)
  )
  private readonly pairs = new Map<string, LayoutPair<Group>>()
  private readonly listeners = new Set<() => void>()
  private defaultCollapsed = false
  private overrides?: PersonalHomeGroupOverrides
  private overrideCount = 0
  private snapshot?: PersonalHomeGroupLayoutSnapshot

  constructor(compare: (left: Group, right: Group) => number, units: 'pixels' | 'rows' = 'pixels') {
    const compareItems = (left: PositionedGroup<Group>, right: PositionedGroup<Group>) =>
      compare(left.group, right.group)
    const measure = (item: PositionedGroup<Group>) =>
      units === 'rows' ? 1 + (item.collapsed ? 0 : item.view.count) : item.height
    this.expanded = new OrderedItemList(compareItems, measure)
    this.collapsed = new OrderedItemList(compareItems, measure)
    this.current = this.expanded.snapshot()
  }

  get visibleOverrides() {
    return this.overrideCount
  }

  clear() {
    this.expanded.clear()
    this.collapsed.clear()
    this.current.clear()
    this.keyed.clear()
    this.pairs.clear()
    this.overrideCount = 0
    this.snapshot = undefined
  }

  private baseline() {
    return this.defaultCollapsed ? this.collapsed : this.expanded
  }

  private selected(pair: LayoutPair<Group>, key: string) {
    return this.defaultCollapsed !== Boolean(this.overrides?.has(key))
      ? pair.collapsed
      : pair.expanded
  }

  setCollapse(defaultCollapsed: boolean, overrides?: PersonalHomeGroupOverrides) {
    if (defaultCollapsed === this.defaultCollapsed && overrides === this.overrides) return
    const singleToggle =
      defaultCollapsed === this.defaultCollapsed &&
      overrides?.previousToken === this.overrides?.token &&
      overrides?.changedKey
    this.defaultCollapsed = defaultCollapsed
    this.overrides = overrides
    if (singleToggle) {
      const pair = this.pairs.get(singleToggle)
      if (pair) {
        this.current.insert(this.selected(pair, singleToggle))
        this.overrideCount += overrides?.has(singleToggle) ? 1 : -1
      }
    } else {
      this.current = this.baseline().snapshot()
      this.overrideCount = 0
      if (this.pairs.size > 0) {
        for (const key of overrides ?? []) {
          const pair = this.pairs.get(key)
          if (pair) {
            this.current.insert(this.selected(pair, key))
            this.overrideCount++
          }
        }
      }
    }
    this.snapshot = undefined
  }

  remove(key: string) {
    const previous = this.pairs.get(key)
    if (!previous) return
    this.expanded.remove(previous.expanded)
    this.collapsed.remove(previous.collapsed)
    this.current.remove(previous.expanded)
    this.keyed.remove({ key })
    this.pairs.delete(key)
    if (this.overrides?.has(key)) this.overrideCount--
    this.snapshot = undefined
  }

  upsert(group: Group) {
    const { view } = group
    const previous = this.pairs.get(view.key)
    if (previous) this.remove(view.key)
    const height = Math.max(
      HEADER_HEIGHT,
      (previous?.expanded.height ?? HEADER_HEIGHT) +
        (Math.max(1, view.count) - (previous ? Math.max(1, previous.expanded.view.count) : 0)) *
          ESTIMATED_PERSONAL_ISSUE_ROW_HEIGHT
    )
    const pair = {
      expanded: { group, view, collapsed: false, height },
      collapsed: {
        group,
        view,
        collapsed: true,
        height: previous?.collapsed.height ?? HEADER_HEIGHT,
      },
    }
    this.pairs.set(view.key, pair)
    this.expanded.insert(pair.expanded)
    this.collapsed.insert(pair.collapsed)
    this.current.insert(this.selected(pair, view.key))
    this.keyed.insert({ key: view.key, item: pair.expanded })
    if (this.overrides?.has(view.key)) this.overrideCount++
    this.snapshot = undefined
  }

  measure(view: PersonalHomeGroupView, collapsed: boolean, height: number): number {
    if (!Number.isFinite(height) || height <= 0) return 0
    const pair = this.pairs.get(view.key)
    const mode = collapsed ? 'collapsed' : 'expanded'
    const previous = pair?.[mode]
    if (!pair || previous?.view !== view || Math.abs(previous.height - height) < 0.5) return 0
    const item = { ...previous, height }
    const active = this.selected(pair, view.key) === previous
    pair[mode] = item
    ;(collapsed ? this.collapsed : this.expanded).insert(item)
    if (!active) return 0
    this.current.insert(item)
    this.snapshot = undefined
    for (const listener of this.listeners) listener()
    return height - previous.height
  }

  getSnapshot = (): PersonalHomeGroupLayoutSnapshot => {
    if (this.snapshot) return this.snapshot
    const items = this.current.snapshot()
    const keys = this.keyed.snapshot()
    this.snapshot = {
      length: items.size,
      totalHeight: items.totalWeight,
      hasKey: key => keys.indexOf({ key }) >= 0,
      indexOfKey: key => {
        const item = keys.getAt(keys.indexOf({ key }))?.item
        return item ? items.indexOf(item) : -1
      },
      indexAt: offset => items.indexAtWeight(offset),
      offsetAt: index => items.weightBefore(index),
      getAt: index => items.getAt(index),
      slice: (start, end) => items.slice(start, end),
      [Symbol.iterator]: () => items[Symbol.iterator](),
    }
    return this.snapshot
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }
}
