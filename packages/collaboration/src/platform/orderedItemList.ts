const MAX_NODE_SIZE = 32
const MIN_NODE_SIZE = 8

type LeafNode<T> = {
  leaf: true
  items: T[]
  count: number
  weight: number
}

type InternalNode<T> = {
  leaf: false
  children: BPlusNode<T>[]
  maxKeys: T[]
  count: number
  weight: number
}

type BPlusNode<T> = LeafNode<T> | InternalNode<T>

function cloneNode<T>(node: BPlusNode<T>): BPlusNode<T> {
  return node.leaf
    ? { ...node, items: node.items.slice() }
    : { ...node, children: node.children.slice(), maxKeys: node.maxKeys.slice() }
}

function nodeMaxKey<T>(node: BPlusNode<T>): T {
  return node.leaf ? node.items[node.items.length - 1] : node.maxKeys[node.maxKeys.length - 1]
}

function lowerBound<T>(items: readonly T[], target: T, compare: (a: T, b: T) => number): number {
  let low = 0
  let high = items.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (compare(items[mid], target) < 0) low = mid + 1
    else high = mid
  }
  return low
}

/** Order-statistic B+ tree: O(log n) insert/remove/getAt/indexOf and O(log n + k) slice. */
export class OrderedItemList<T> {
  private root: BPlusNode<T> = { leaf: true, items: [], count: 0, weight: 0 }
  private readonly compare: (left: T, right: T) => number
  private readonly weightOf?: (item: T) => number

  constructor(compare: (left: T, right: T) => number, weightOf?: (item: T) => number) {
    this.compare = compare
    this.weightOf = weightOf
  }

  get totalWeight(): number {
    return this.root.weight
  }

  /** Sum the weights of all entries before this index. */
  weightBefore(index: number): number {
    let remaining = Math.max(0, Math.min(index, this.root.count))
    if (!this.weightOf) return remaining
    let weight = 0
    let node = this.root
    while (!node.leaf) {
      let child = node.children[node.children.length - 1]
      for (const candidate of node.children) {
        child = candidate
        if (remaining <= candidate.count) break
        remaining -= candidate.count
        weight += candidate.weight
      }
      node = child
    }
    for (let i = 0; i < remaining; i++) weight += this.weightOf(node.items[i])
    return weight
  }

  /** Find the entry containing a weighted offset, clamping to the tree bounds. */
  indexAtWeight(offset: number): number {
    if (this.root.count === 0) return -1
    if (!this.weightOf) return Math.max(0, Math.min(this.root.count - 1, Math.floor(offset)))
    if (offset >= this.root.weight) return this.root.count - 1
    let remaining = Math.max(0, offset)
    let index = 0
    let node = this.root
    while (!node.leaf) {
      let child = node.children[node.children.length - 1]
      for (const candidate of node.children) {
        child = candidate
        if (remaining < candidate.weight) break
        remaining -= candidate.weight
        index += candidate.count
      }
      node = child
    }
    for (const item of node.items) {
      const weight = this.weightOf(item)
      if (remaining < weight) return index
      remaining -= weight
      index++
    }
    return Math.min(index, this.root.count - 1)
  }

  private updateWeight(node: BPlusNode<T>): void {
    const weightOf = this.weightOf
    node.weight = !weightOf
      ? node.count
      : node.leaf
        ? node.items.reduce((weight, item) => weight + weightOf(item), 0)
        : node.children.reduce((weight, child) => weight + child.weight, 0)
  }

  get size(): number {
    return this.root.count
  }

  clear(): void {
    this.root = { leaf: true, items: [], count: 0, weight: 0 }
  }

  snapshot(): OrderedItemList<T> {
    const view = new OrderedItemList(this.compare, this.weightOf)
    view.root = this.root
    return view
  }

  insert(item: T): void {
    this.root = cloneNode(this.root)
    const split = this.insertNode(this.root, item)
    if (split) {
      this.root = {
        leaf: false,
        children: [this.root, split],
        maxKeys: [nodeMaxKey(this.root), nodeMaxKey(split)],
        count: this.root.count + split.count,
        weight: this.root.weight + split.weight,
      }
    }
  }

  remove(item: T): boolean {
    if (this.root.count === 0) return false
    this.root = cloneNode(this.root)
    const removed = this.removeNode(this.root, item)
    if (!removed) return false
    while (!this.root.leaf && this.root.children.length === 1) {
      this.root = this.root.children[0]
    }
    if (!this.root.leaf && this.root.children.length === 0) {
      this.root = { leaf: true, items: [], count: 0, weight: 0 }
    }
    return true
  }

  /** Retain the first count entries with a single path-copy to the boundary. */
  truncate(count: number): void {
    if (count >= this.root.count) return
    if (count <= 0) {
      this.clear()
      return
    }
    this.root = this.prefixNode(this.root, count)
    while (!this.root.leaf && this.root.children.length === 1) this.root = this.root.children[0]
  }

  private prefixNode(node: BPlusNode<T>, count: number): BPlusNode<T> {
    if (count >= node.count) return node
    const result = cloneNode(node)
    if (result.leaf) {
      result.items.length = count
    } else {
      let remaining = count
      let index = 0
      while (remaining > 0) {
        const child = result.children[index]
        if (remaining < child.count) {
          const prefix = this.prefixNode(child, remaining)
          result.children[index] = prefix
          result.maxKeys[index] = nodeMaxKey(prefix)
        }
        remaining -= child.count
        index++
      }
      result.children.length = index
      result.maxKeys.length = index
    }
    result.count = count
    this.updateWeight(result)
    return result
  }

  getAt(index: number): T | undefined {
    if (index < 0 || index >= this.root.count) return undefined
    let remaining = index
    let node: BPlusNode<T> = this.root
    while (!node.leaf) {
      let chosen = node.children.length - 1
      for (let i = 0; i < node.children.length; i += 1) {
        const childCount = node.children[i].count
        if (remaining < childCount) {
          chosen = i
          break
        }
        remaining -= childCount
      }
      node = node.children[chosen]
    }
    return node.items[remaining]
  }

  indexOf(item: T): number {
    const { index, found } = this.findItem(item)
    return found ? index : -1
  }

  /** Index where the key would be inserted, even when it is absent. */
  lowerBoundIndex(item: T): number {
    return this.findItem(item).index
  }

  private findItem(item: T): { index: number; found: boolean } {
    let offset = 0
    let node = this.root
    while (!node.leaf) {
      const childIndex = lowerBound(node.maxKeys, item, this.compare)
      if (childIndex >= node.children.length) return { index: offset + node.count, found: false }
      for (let i = 0; i < childIndex; i += 1) offset += node.children[i].count
      node = node.children[childIndex]
    }
    const index = lowerBound(node.items, item, this.compare)
    return {
      index: offset + index,
      found: index < node.items.length && this.compare(node.items[index], item) === 0,
    }
  }

  slice(start: number, end: number): T[] {
    const clampedStart = Math.max(0, start)
    const clampedEnd = Math.min(this.root.count, end)
    if (clampedStart >= clampedEnd) return []
    const result: T[] = []
    this.collectRange(this.root, 0, clampedStart, clampedEnd, result)
    return result
  }

  *[Symbol.iterator](): IterableIterator<T> {
    function* iterate<U>(node: BPlusNode<U>): IterableIterator<U> {
      if (node.leaf) yield* node.items
      else for (const child of node.children) yield* iterate(child)
    }
    yield* iterate(this.root)
  }

  toArray(): T[] {
    return this.slice(0, this.root.count)
  }

  private insertNode(node: BPlusNode<T>, item: T): BPlusNode<T> | null {
    if (node.leaf) {
      const index = lowerBound(node.items, item, this.compare)
      if (index < node.items.length && this.compare(node.items[index], item) === 0) {
        node.items[index] = item
        this.updateWeight(node)
        return null
      }
      node.items.splice(index, 0, item)
      node.count = node.items.length
      this.updateWeight(node)
      if (node.items.length <= MAX_NODE_SIZE) return null
      const mid = node.items.length >>> 1
      const rightItems = node.items.splice(mid)
      node.count = node.items.length
      this.updateWeight(node)
      const right: LeafNode<T> = {
        leaf: true,
        items: rightItems,
        count: rightItems.length,
        weight: 0,
      }
      this.updateWeight(right)
      return right
    }

    let childIndex = lowerBound(node.maxKeys, item, this.compare)
    if (childIndex >= node.children.length) childIndex = node.children.length - 1
    const child = cloneNode(node.children[childIndex])
    node.children[childIndex] = child
    const beforeCount = child.count
    const split = this.insertNode(child, item)
    node.maxKeys[childIndex] = nodeMaxKey(child)
    if (split) {
      node.children.splice(childIndex + 1, 0, split)
      node.maxKeys.splice(childIndex + 1, 0, nodeMaxKey(split))
      node.count += child.count + split.count - beforeCount
    } else {
      node.count += child.count - beforeCount
    }
    this.updateWeight(node)
    if (node.children.length <= MAX_NODE_SIZE) return null
    const mid = node.children.length >>> 1
    const rightChildren = node.children.splice(mid)
    const rightMaxKeys = node.maxKeys.splice(mid)
    let rightCount = 0
    for (const rightChild of rightChildren) rightCount += rightChild.count
    node.count -= rightCount
    this.updateWeight(node)
    const right: InternalNode<T> = {
      leaf: false,
      children: rightChildren,
      maxKeys: rightMaxKeys,
      count: rightCount,
      weight: 0,
    }
    this.updateWeight(right)
    return right
  }

  private removeNode(node: BPlusNode<T>, item: T): boolean {
    if (node.leaf) {
      const index = lowerBound(node.items, item, this.compare)
      if (index >= node.items.length || this.compare(node.items[index], item) !== 0) {
        return false
      }
      node.items.splice(index, 1)
      node.count = node.items.length
      this.updateWeight(node)
      return true
    }

    const childIndex = lowerBound(node.maxKeys, item, this.compare)
    if (childIndex >= node.children.length) return false
    const child = cloneNode(node.children[childIndex])
    node.children[childIndex] = child
    const removed = this.removeNode(child, item)
    if (!removed) return false
    node.count -= 1
    if (child.count === 0) {
      node.children.splice(childIndex, 1)
      node.maxKeys.splice(childIndex, 1)
      this.updateWeight(node)
      return true
    }
    node.maxKeys[childIndex] = nodeMaxKey(child)
    const childLen = child.leaf ? child.items.length : child.children.length
    if (childLen < MIN_NODE_SIZE && node.children.length > 1) {
      this.rebalanceChild(node, childIndex)
    }
    this.updateWeight(node)
    return true
  }

  private rebalanceChild(parent: InternalNode<T>, childIndex: number): void {
    const child = parent.children[childIndex]
    const leftSibling = childIndex > 0 ? cloneNode(parent.children[childIndex - 1]) : null
    const rightSibling =
      childIndex + 1 < parent.children.length ? parent.children[childIndex + 1] : null

    if (leftSibling && leftSibling.leaf === child.leaf) {
      const leftLen = leftSibling.leaf ? leftSibling.items.length : leftSibling.children.length
      const childLen = child.leaf ? child.items.length : child.children.length
      if (leftLen + childLen <= MAX_NODE_SIZE) {
        parent.children[childIndex - 1] = leftSibling
        if (leftSibling.leaf && child.leaf) {
          leftSibling.items.push(...child.items)
          leftSibling.count = leftSibling.items.length
        } else if (!leftSibling.leaf && !child.leaf) {
          leftSibling.children.push(...child.children)
          leftSibling.maxKeys.push(...child.maxKeys)
          leftSibling.count += child.count
        }
        parent.children.splice(childIndex, 1)
        parent.maxKeys.splice(childIndex, 1)
        parent.maxKeys[childIndex - 1] = nodeMaxKey(leftSibling)
        this.updateWeight(leftSibling)
        return
      }
    }

    if (rightSibling && rightSibling.leaf === child.leaf) {
      const rightLen = rightSibling.leaf ? rightSibling.items.length : rightSibling.children.length
      const childLen = child.leaf ? child.items.length : child.children.length
      if (childLen + rightLen <= MAX_NODE_SIZE) {
        if (child.leaf && rightSibling.leaf) {
          child.items.push(...rightSibling.items)
          child.count = child.items.length
        } else if (!child.leaf && !rightSibling.leaf) {
          child.children.push(...rightSibling.children)
          child.maxKeys.push(...rightSibling.maxKeys)
          child.count += rightSibling.count
        }
        parent.children.splice(childIndex + 1, 1)
        parent.maxKeys.splice(childIndex + 1, 1)
        parent.maxKeys[childIndex] = nodeMaxKey(child)
        this.updateWeight(child)
      }
    }
  }

  private collectRange(
    node: BPlusNode<T>,
    nodeOffset: number,
    start: number,
    end: number,
    result: T[]
  ): void {
    if (node.leaf) {
      const from = Math.max(0, start - nodeOffset)
      const to = Math.min(node.items.length, end - nodeOffset)
      for (let i = from; i < to; i += 1) result.push(node.items[i])
      return
    }
    let childOffset = nodeOffset
    for (const child of node.children) {
      const childEnd = childOffset + child.count
      if (childEnd > start && childOffset < end) {
        this.collectRange(child, childOffset, start, end, result)
      }
      childOffset = childEnd
      if (childOffset >= end) break
    }
  }
}
