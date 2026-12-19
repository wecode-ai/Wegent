import { hash } from 'node:crypto'
import type { NavigationEntry, NavigationHistory } from 'electron'

const CHROMIUM_SESSION_HISTORY_LIMIT = 50
const LAST_INACTIVE_INDEX = CHROMIUM_SESSION_HISTORY_LIMIT - 2

function visitKey(entry: NavigationEntry): string {
  // Native page state distinguishes identical URLs. Keep only a digest, never form data.
  return entry.pageState ? 'state:' + hash('sha256', entry.pageState) : 'url:' + entry.url
}

interface AvlNode {
  key: number
  url: string
  height: number
  left: AvlNode | null
  right: AvlNode | null
}

function nodeHeight(node: AvlNode | null): number {
  return node ? node.height : 0
}

function updateHeight(node: AvlNode): void {
  const left = nodeHeight(node.left)
  const right = nodeHeight(node.right)
  node.height = (left > right ? left : right) + 1
}

function makeNode(key: number, url: string, left: AvlNode | null, right: AvlNode | null): AvlNode {
  const node: AvlNode = { key, url, height: 1, left, right }
  updateHeight(node)
  return node
}

function rotateRight(y: AvlNode): AvlNode {
  const x = y.left!
  y.left = x.right
  updateHeight(y)
  x.right = y
  updateHeight(x)
  return x
}

function rotateLeft(x: AvlNode): AvlNode {
  const y = x.right!
  x.right = y.left
  updateHeight(x)
  y.left = x
  updateHeight(y)
  return y
}

function rebalance(node: AvlNode): AvlNode {
  const balance = nodeHeight(node.left) - nodeHeight(node.right)
  if (balance > 1) {
    if (nodeHeight(node.left!.left) < nodeHeight(node.left!.right)) {
      node.left = rotateLeft(node.left!)
    }
    return rotateRight(node)
  }
  if (balance < -1) {
    if (nodeHeight(node.right!.right) < nodeHeight(node.right!.left)) {
      node.right = rotateRight(node.right!)
    }
    return rotateLeft(node)
  }
  updateHeight(node)
  return node
}

function insertNode(node: AvlNode | null, key: number, url: string): AvlNode {
  if (!node) return makeNode(key, url, null, null)
  if (key === node.key) {
    node.url = url
    return node
  }
  if (key < node.key) node.left = insertNode(node.left, key, url)
  else node.right = insertNode(node.right, key, url)
  return rebalance(node)
}

function detachMin(node: AvlNode): { min: AvlNode; rest: AvlNode | null } {
  if (!node.left) return { min: node, rest: node.right }
  const { min, rest } = detachMin(node.left)
  node.left = rest
  return { min, rest: rebalance(node) }
}

function deleteNode(node: AvlNode | null, key: number): AvlNode | null {
  if (!node) return null
  if (key < node.key) {
    node.left = deleteNode(node.left, key)
    return rebalance(node)
  }
  if (key > node.key) {
    node.right = deleteNode(node.right, key)
    return rebalance(node)
  }
  if (!node.left) return node.right
  if (!node.right) return node.left
  const { min, rest } = detachMin(node.right)
  min.left = node.left
  min.right = rest
  return rebalance(min)
}

function joinRight(left: AvlNode, key: number, url: string, right: AvlNode | null): AvlNode {
  if (nodeHeight(left.right) <= nodeHeight(right) + 1) {
    left.right = makeNode(key, url, left.right, right)
    return rebalance(left)
  }
  left.right = joinRight(left.right!, key, url, right)
  return rebalance(left)
}

function joinLeft(left: AvlNode | null, key: number, url: string, right: AvlNode): AvlNode {
  if (nodeHeight(right.left) <= nodeHeight(left) + 1) {
    right.left = makeNode(key, url, left, right.left)
    return rebalance(right)
  }
  right.left = joinLeft(left, key, url, right.left!)
  return rebalance(right)
}

function joinTrees(left: AvlNode | null, key: number, url: string, right: AvlNode | null): AvlNode {
  if (nodeHeight(left) > nodeHeight(right) + 1) return joinRight(left!, key, url, right)
  if (nodeHeight(right) > nodeHeight(left) + 1) return joinLeft(left, key, url, right!)
  return makeNode(key, url, left, right)
}

function splitLeft(node: AvlNode | null, maxKey: number): AvlNode | null {
  if (!node) return null
  if (maxKey < node.key) return splitLeft(node.left, maxKey)
  if (maxKey === node.key) return joinTrees(node.left, node.key, node.url, null)
  return joinTrees(node.left, node.key, node.url, splitLeft(node.right, maxKey))
}

function splitRight(node: AvlNode | null, minKey: number): AvlNode | null {
  if (!node) return null
  if (minKey > node.key) return splitRight(node.right, minKey)
  if (minKey === node.key) return joinTrees(null, node.key, node.url, node.right)
  return joinTrees(splitRight(node.left, minKey), node.key, node.url, node.right)
}

/** Deterministic AVL tree supporting worst-case O(log n) get, set, delete, and pruning. */
export class DirtyHistoryIndex {
  private root: AvlNode | null = null
  private lastInactive?: string

  /** At the cap, an append moves the previous inactive visit left. A replacement leaves it in place. */
  observe(history: NavigationHistory, activeIndex: number): number {
    const previous = this.lastInactive
    this.lastInactive = undefined
    if (
      activeIndex !== CHROMIUM_SESSION_HISTORY_LIMIT - 1 ||
      history.length() !== CHROMIUM_SESSION_HISTORY_LIMIT
    ) {
      return 0
    }
    // The active entry's pageState can change while typing or leaving the page.
    this.lastInactive = visitKey(history.getEntryAtIndex(LAST_INACTIVE_INDEX))
    if (!previous || this.lastInactive === previous) return 0
    if (visitKey(history.getEntryAtIndex(LAST_INACTIVE_INDEX - 1)) === previous) return 1
    // Only coalesced commits can move the anchor farther. Cross the native boundary once.
    const index = history
      .getAllEntries()
      .findIndex((entry, i) => i < LAST_INACTIVE_INDEX - 1 && visitKey(entry) === previous)
    return index < 0 ? 0 : LAST_INACTIVE_INDEX - index
  }

  get height(): number {
    return nodeHeight(this.root)
  }

  get empty(): boolean {
    return this.root === null
  }

  get(index: number): string | undefined {
    let cursor = this.root
    while (cursor) {
      if (index === cursor.key) return cursor.url
      cursor = index < cursor.key ? cursor.left : cursor.right
    }
    return undefined
  }

  set(index: number, url: string): void {
    this.root = insertNode(this.root, index, url)
  }

  delete(index: number): void {
    this.root = deleteNode(this.root, index)
  }

  /** Discard every entry with key > maxIndex in single-operation worst-case O(log n). */
  pruneAbove(maxIndex: number): void {
    this.root = splitLeft(this.root, maxIndex)
  }

  /** Discard every entry with key < minIndex in single-operation worst-case O(log n). */
  pruneBelow(minIndex: number): void {
    this.root = splitRight(this.root, minIndex)
  }

  clear(): void {
    this.root = null
    this.lastInactive = undefined
  }
}
