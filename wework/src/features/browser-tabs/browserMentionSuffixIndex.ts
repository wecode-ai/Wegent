const HASH_BASE_A = 16777619
const HASH_BASE_B = 2166136261
const DEFAULT_HASH_CAPACITY = 256
// Build deterministic suffix ranks once a state contributes many suffixes to one hot bucket.
const SUFFIX_RANK_THRESHOLD = 8

let hashPowersA = new Uint32Array(1)
let hashPowersB = new Uint32Array(1)
hashPowersA[0] = 1
hashPowersB[0] = 1

function ensureHashPowers(length: number): {
  a: Uint32Array
  b: Uint32Array
} {
  if (hashPowersA.length <= length) {
    let capacity = Math.max(DEFAULT_HASH_CAPACITY, hashPowersA.length)
    while (capacity <= length) capacity <<= 1
    const nextA = new Uint32Array(capacity)
    const nextB = new Uint32Array(capacity)
    nextA[0] = 1
    nextB[0] = 1
    const previousLength = hashPowersA.length
    nextA.set(hashPowersA.subarray(0, previousLength))
    nextB.set(hashPowersB.subarray(0, previousLength))
    for (let i = previousLength; i < capacity; i++) {
      nextA[i] = Math.imul(nextA[i - 1]!, HASH_BASE_A) >>> 0
      nextB[i] = Math.imul(nextB[i - 1]!, HASH_BASE_B) >>> 0
    }
    hashPowersA = nextA
    hashPowersB = nextB
  }
  return { a: hashPowersA, b: hashPowersB }
}

interface HashedState {
  readonly text: string
  suffixRanks?: Int32Array
  prefixHashA?: Uint32Array
  prefixHashB?: Uint32Array
}

export interface SuffixState<K extends string> extends HashedState {
  readonly id: number
  readonly keys: Set<K>
}

interface SuffixNode<K extends string> {
  state: SuffixState<K>
  offset: number
  remaining: number
  /** Previous suffix of the same state in lexicographic order. */
  prev: SuffixNode<K> | null
  height: number
  left: SuffixNode<K> | null
  right: SuffixNode<K> | null
  /** True when this subtree contains a state's first suffix (prev === null). */
  hasHead: boolean
  /** Smallest non-null prev suffix in this subtree. */
  minPrev: SuffixNode<K> | null
}

interface QueryHashes {
  a: Uint32Array
  b: Uint32Array
}

function ensureStateHashes(state: HashedState): void {
  if (state.prefixHashA && state.prefixHashB) return
  const { text } = state
  const a = new Uint32Array(text.length + 1)
  const b = new Uint32Array(text.length + 1)
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i) + 1
    a[i + 1] = (Math.imul(a[i]!, HASH_BASE_A) + code) >>> 0
    b[i + 1] = (Math.imul(b[i]!, HASH_BASE_B) + code) >>> 0
  }
  state.prefixHashA = a
  state.prefixHashB = b
}

function buildQueryHashes(query: string): QueryHashes {
  const a = new Uint32Array(query.length + 1)
  const b = new Uint32Array(query.length + 1)
  for (let i = 0; i < query.length; i++) {
    const code = query.charCodeAt(i) + 1
    a[i + 1] = (Math.imul(a[i]!, HASH_BASE_A) + code) >>> 0
    b[i + 1] = (Math.imul(b[i]!, HASH_BASE_B) + code) >>> 0
  }
  return { a, b }
}

function lcpStates(
  leftState: HashedState,
  leftOffset: number,
  leftRemaining: number,
  rightState: HashedState,
  rightOffset: number,
  rightRemaining: number
): number {
  let lo = 0
  let hi = leftRemaining < rightRemaining ? leftRemaining : rightRemaining
  if (hi === 0) return 0
  ensureStateHashes(leftState)
  ensureStateHashes(rightState)
  const { a: powersA, b: powersB } = ensureHashPowers(hi)
  const leftA = leftState.prefixHashA!
  const leftB = leftState.prefixHashB!
  const rightA = rightState.prefixHashA!
  const rightB = rightState.prefixHashB!
  const leftStartA = leftA[leftOffset]!
  const leftStartB = leftB[leftOffset]!
  const rightStartA = rightA[rightOffset]!
  const rightStartB = rightB[rightOffset]!
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1
    const leftHashA = (leftA[leftOffset + mid]! - Math.imul(leftStartA, powersA[mid]!)) >>> 0
    const leftHashB = (leftB[leftOffset + mid]! - Math.imul(leftStartB, powersB[mid]!)) >>> 0
    const rightHashA = (rightA[rightOffset + mid]! - Math.imul(rightStartA, powersA[mid]!)) >>> 0
    const rightHashB = (rightB[rightOffset + mid]! - Math.imul(rightStartB, powersB[mid]!)) >>> 0
    if (leftHashA === rightHashA && leftHashB === rightHashB) lo = mid
    else hi = mid - 1
  }
  return lo
}

function lcpStateQuery(
  state: HashedState,
  offset: number,
  remaining: number,
  query: string,
  queryHashes: QueryHashes
): number {
  let lo = 0
  let hi = remaining < query.length ? remaining : query.length
  if (hi === 0) return 0
  ensureStateHashes(state)
  const { a: powersA, b: powersB } = ensureHashPowers(hi)
  const stateA = state.prefixHashA!
  const stateB = state.prefixHashB!
  const startA = stateA[offset]!
  const startB = stateB[offset]!
  while (lo < hi) {
    const mid = (lo + hi + 1) >>> 1
    const hashA = (stateA[offset + mid]! - Math.imul(startA, powersA[mid]!)) >>> 0
    const hashB = (stateB[offset + mid]! - Math.imul(startB, powersB[mid]!)) >>> 0
    if (hashA === queryHashes.a[mid] && hashB === queryHashes.b[mid]) lo = mid
    else hi = mid - 1
  }
  return lo
}

function compareSameStateSuffixes<K extends string>(
  state: SuffixState<K>,
  leftOffset: number,
  rightOffset: number
): number {
  if (leftOffset === rightOffset) return 0
  if (state.suffixRanks) {
    return state.suffixRanks[leftOffset]! - state.suffixRanks[rightOffset]!
  }
  const leftRemaining = state.text.length - leftOffset
  const rightRemaining = state.text.length - rightOffset
  const shared = leftRemaining < rightRemaining ? leftRemaining : rightRemaining
  const lcp = lcpStates(state, leftOffset, leftRemaining, state, rightOffset, rightRemaining)
  if (lcp < shared) {
    return state.text.charCodeAt(leftOffset + lcp) - state.text.charCodeAt(rightOffset + lcp)
  }
  return leftRemaining - rightRemaining
}

function compareSuffixNodes<K extends string>(left: SuffixNode<K>, right: SuffixNode<K>): number {
  if (left === right) return 0
  if (left.state === right.state) {
    const order = compareSameStateSuffixes(left.state, left.offset, right.offset)
    return order !== 0 ? order : left.offset - right.offset
  }
  const shared = left.remaining < right.remaining ? left.remaining : right.remaining
  const lcp = lcpStates(
    left.state,
    left.offset,
    left.remaining,
    right.state,
    right.offset,
    right.remaining
  )
  if (lcp < shared) {
    return (
      left.state.text.charCodeAt(left.offset + lcp) -
      right.state.text.charCodeAt(right.offset + lcp)
    )
  }
  if (left.remaining !== right.remaining) return left.remaining - right.remaining
  return left.state.id - right.state.id
}

function compareNodeToQuery<K extends string>(
  node: SuffixNode<K>,
  query: string,
  queryHashes: QueryHashes
): number {
  const shared = node.remaining < query.length ? node.remaining : query.length
  const lcp = lcpStateQuery(node.state, node.offset, node.remaining, query, queryHashes)
  if (lcp < shared) {
    return node.state.text.charCodeAt(node.offset + lcp) - query.charCodeAt(lcp)
  }
  if (node.remaining !== query.length) return node.remaining < query.length ? -1 : 1
  return 0
}

function nodeStartsWithQuery<K extends string>(
  node: SuffixNode<K>,
  query: string,
  queryHashes: QueryHashes
): boolean {
  if (node.remaining < query.length) return false
  ensureStateHashes(node.state)
  const { a: powersA, b: powersB } = ensureHashPowers(query.length)
  const stateA = node.state.prefixHashA!
  const stateB = node.state.prefixHashB!
  const hashA =
    (stateA[node.offset + query.length]! -
      Math.imul(stateA[node.offset]!, powersA[query.length]!)) >>>
    0
  const hashB =
    (stateB[node.offset + query.length]! -
      Math.imul(stateB[node.offset]!, powersB[query.length]!)) >>>
    0
  return hashA === queryHashes.a[query.length] && hashB === queryHashes.b[query.length]
}

function subtreeCanQualify<K extends string>(
  node: SuffixNode<K>,
  query: string,
  queryHashes: QueryHashes
): boolean {
  if (node.hasHead) return true
  return node.minPrev !== null && compareNodeToQuery(node.minPrev, query, queryHashes) < 0
}

function nodeHeight<K extends string>(node: SuffixNode<K> | null): number {
  return node ? node.height : 0
}

function updateNode<K extends string>(node: SuffixNode<K>): void {
  const left = node.left
  const right = node.right
  const leftHeight = left ? left.height : 0
  const rightHeight = right ? right.height : 0
  node.height = (leftHeight > rightHeight ? leftHeight : rightHeight) + 1
  node.hasHead = node.prev === null || (left?.hasHead ?? false) || (right?.hasHead ?? false)
  let minPrev = node.prev
  const leftMin = left?.minPrev ?? null
  if (leftMin && (!minPrev || compareSuffixNodes(leftMin, minPrev) < 0)) minPrev = leftMin
  const rightMin = right?.minPrev ?? null
  if (rightMin && (!minPrev || compareSuffixNodes(rightMin, minPrev) < 0)) {
    minPrev = rightMin
  }
  node.minPrev = minPrev
}

function rotateRight<K extends string>(y: SuffixNode<K>): SuffixNode<K> {
  const x = y.left!
  y.left = x.right
  updateNode(y)
  x.right = y
  updateNode(x)
  return x
}

function rotateLeft<K extends string>(x: SuffixNode<K>): SuffixNode<K> {
  const y = x.right!
  x.right = y.left
  updateNode(x)
  y.left = x
  updateNode(y)
  return y
}

function rebalance<K extends string>(node: SuffixNode<K>): SuffixNode<K> {
  updateNode(node)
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
  return node
}

function insertNode<K extends string>(
  root: SuffixNode<K> | null,
  node: SuffixNode<K>
): SuffixNode<K> {
  if (!root) return node
  const order = compareSuffixNodes(node, root)
  if (order === 0) return root
  if (order < 0) root.left = insertNode(root.left, node)
  else root.right = insertNode(root.right, node)
  return rebalance(root)
}

function detachMin<K extends string>(
  node: SuffixNode<K>
): { min: SuffixNode<K>; rest: SuffixNode<K> | null } {
  if (!node.left) return { min: node, rest: node.right }
  const { min, rest } = detachMin(node.left)
  node.left = rest
  return { min, rest: rebalance(node) }
}

function removeMatchedNode<K extends string>(node: SuffixNode<K>): SuffixNode<K> | null {
  if (!node.left) return node.right
  if (!node.right) return node.left
  const { min, rest } = detachMin(node.right)
  min.left = node.left
  min.right = rest
  return rebalance(min)
}

function deleteNode<K extends string>(
  root: SuffixNode<K> | null,
  target: SuffixNode<K>
): SuffixNode<K> | null {
  if (!root) return null
  if (root === target) return removeMatchedNode(root)
  const order = compareSuffixNodes(target, root)
  if (order < 0) root.left = deleteNode(root.left, target)
  else if (order > 0) root.right = deleteNode(root.right, target)
  else return removeMatchedNode(root)
  return rebalance(root)
}

export function buildSuffixRanks(text: string): Int32Array {
  const length = text.length
  if (length === 0) return new Int32Array(0)
  const order = Array.from({ length }, (_, index) => index)
  order.sort((left, right) => text.charCodeAt(left) - text.charCodeAt(right) || left - right)
  let rank = new Int32Array(length)
  let classes = 1
  rank[order[0]!] = 0
  for (let i = 1; i < length; i++) {
    if (text.charCodeAt(order[i]!) !== text.charCodeAt(order[i - 1]!)) classes += 1
    rank[order[i]!] = classes - 1
  }
  if (classes === length) return rank
  const suffixArray = new Int32Array(length)
  for (let i = 0; i < length; i++) suffixArray[i] = order[i]!
  const nextArray = new Int32Array(length)
  let nextRank = new Int32Array(length)
  for (let width = 1; width < length && classes < length; width <<= 1) {
    let cursor = 0
    for (let i = length - width; i < length; i++) nextArray[cursor++] = i
    for (let i = 0; i < length; i++) {
      const suffix = suffixArray[i]!
      if (suffix >= width) nextArray[cursor++] = suffix - width
    }
    const counts = new Int32Array(classes)
    for (let i = 0; i < length; i++) {
      const bucket = rank[nextArray[i]!]!
      counts[bucket] = counts[bucket]! + 1
    }
    let offset = 0
    for (let i = 0; i < classes; i++) {
      const count = counts[i]!
      counts[i] = offset
      offset += count
    }
    for (let i = 0; i < length; i++) {
      const suffix = nextArray[i]!
      const bucket = rank[suffix]!
      suffixArray[counts[bucket]!] = suffix
      counts[bucket] = counts[bucket]! + 1
    }
    let nextClasses = 1
    nextRank[suffixArray[0]!] = 0
    for (let i = 1; i < length; i++) {
      const previous = suffixArray[i - 1]!
      const current = suffixArray[i]!
      const previousFirst = rank[previous]!
      const currentFirst = rank[current]!
      const previousSecond = previous + width < length ? rank[previous + width]! : -1
      const currentSecond = current + width < length ? rank[current + width]! : -1
      if (previousFirst !== currentFirst || previousSecond !== currentSecond) {
        nextClasses += 1
      }
      nextRank[current] = nextClasses - 1
    }
    ;[rank, nextRank] = [nextRank, rank]
    classes = nextClasses
  }
  return rank
}

/** Lexicographically ordered suffix occurrences for one hot 4-gram bucket. */
export class HotSuffixIndex<K extends string> {
  private root: SuffixNode<K> | null = null
  private readonly nodesByState = new Map<SuffixState<K>, SuffixNode<K>[]>()
  private nodeCount = 0

  get size(): number {
    return this.nodeCount
  }

  get stateCount(): number {
    return this.nodesByState.size
  }

  states(): IterableIterator<SuffixState<K>> {
    return this.nodesByState.keys()
  }

  addState(state: SuffixState<K>, offsets: readonly number[]): void {
    if (offsets.length === 0 || this.nodesByState.has(state)) return
    if (state.suffixRanks === undefined && offsets.length >= SUFFIX_RANK_THRESHOLD) {
      state.suffixRanks = buildSuffixRanks(state.text)
    }
    const sortedOffsets = offsets.slice()
    if (state.suffixRanks) {
      const ranks = state.suffixRanks
      sortedOffsets.sort((left, right) => ranks[left]! - ranks[right]!)
    } else {
      sortedOffsets.sort((left, right) => compareSameStateSuffixes(state, left, right))
    }
    const nodes: SuffixNode<K>[] = []
    let previous: SuffixNode<K> | null = null
    for (const offset of sortedOffsets) {
      const node: SuffixNode<K> = {
        state,
        offset,
        remaining: state.text.length - offset,
        prev: previous,
        height: 1,
        left: null,
        right: null,
        hasHead: previous === null,
        minPrev: previous,
      }
      nodes.push(node)
      this.root = insertNode(this.root, node)
      previous = node
    }
    this.nodesByState.set(state, nodes)
    this.nodeCount += nodes.length
  }

  removeState(state: SuffixState<K>): void {
    const nodes = this.nodesByState.get(state)
    if (!nodes) return
    this.nodesByState.delete(state)
    this.nodeCount -= nodes.length
    for (let index = nodes.length - 1; index >= 0; index--) {
      this.root = deleteNode(this.root, nodes[index]!)
    }
  }

  /** Return the number of AVL nodes visited while reporting each matching state once. */
  queryPrefix(needle: string, visitState: (state: SuffixState<K>) => boolean): number {
    if (!this.root || needle.length === 0) return 0
    const queryHashes = buildQueryHashes(needle)
    let visited = 0
    let stopped = false
    const walk = (node: SuffixNode<K> | null): boolean => {
      if (!node || stopped) return false
      visited += 1
      if (!subtreeCanQualify(node, needle, queryHashes)) return false
      const order = compareNodeToQuery(node, needle, queryHashes)
      if (order < 0) return walk(node.right)
      if (!nodeStartsWithQuery(node, needle, queryHashes)) return walk(node.left)
      if (walk(node.left)) return true
      if (node.prev === null || compareNodeToQuery(node.prev, needle, queryHashes) < 0) {
        if (node.state.text.startsWith(needle, node.offset)) {
          if (visitState(node.state)) {
            stopped = true
            return true
          }
        }
      }
      return walk(node.right)
    }
    walk(this.root)
    return visited
  }
}
