const MAX_KEYS = 32
const MIN_KEYS = MAX_KEYS >>> 1

function defaultCompare(left, right) {
  return left < right ? -1 : left > right ? 1 : 0
}

function findLowerBoundIndex(keys, target, compare) {
  let low = 0
  let high = keys.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (compare(keys[mid], target) < 0) low = mid + 1
    else high = mid
  }
  return low
}

function findUpperBoundIndex(keys, target, compare) {
  let low = 0
  let high = keys.length
  while (low < high) {
    const mid = (low + high) >>> 1
    if (compare(keys[mid], target) <= 0) low = mid + 1
    else high = mid
  }
  return low
}

/**
 * In-memory B+tree providing O(log n) incremental insert, delete, lower-bound seek,
 * and O(log n + k) ordered range iteration for desktop account pagination and n-gram postings.
 */
export function createOrderedBTree(compare = defaultCompare) {
  let root = { leaf: true, keys: [], values: [], next: null }
  let count = 0

  function descendLeaf(key) {
    let node = root
    while (!node.leaf) {
      node = node.children[findUpperBoundIndex(node.keys, key, compare)]
    }
    return node
  }

  function leftmostLeaf() {
    let node = root
    while (!node.leaf) {
      node = node.children[0]
    }
    return node
  }

  function rebalance(node, path) {
    while (path.length > 0 && node.keys.length < MIN_KEYS) {
      const { node: parent, childIdx } = path.pop()
      const left = childIdx > 0 ? parent.children[childIdx - 1] : null
      const right = childIdx + 1 < parent.children.length ? parent.children[childIdx + 1] : null
      if (left && left.keys.length > MIN_KEYS) {
        if (node.leaf) {
          node.keys.unshift(left.keys.pop())
          node.values.unshift(left.values.pop())
          parent.keys[childIdx - 1] = node.keys[0]
        } else {
          node.keys.unshift(parent.keys[childIdx - 1])
          parent.keys[childIdx - 1] = left.keys.pop()
          node.children.unshift(left.children.pop())
        }
        return
      }
      if (right && right.keys.length > MIN_KEYS) {
        if (node.leaf) {
          node.keys.push(right.keys.shift())
          node.values.push(right.values.shift())
          parent.keys[childIdx] = right.keys[0]
        } else {
          node.keys.push(parent.keys[childIdx])
          parent.keys[childIdx] = right.keys.shift()
          node.children.push(right.children.shift())
        }
        return
      }
      if (left) {
        if (node.leaf) {
          left.keys.push(...node.keys)
          left.values.push(...node.values)
          left.next = node.next
        } else {
          left.keys.push(parent.keys[childIdx - 1], ...node.keys)
          left.children.push(...node.children)
        }
        parent.keys.splice(childIdx - 1, 1)
        parent.children.splice(childIdx, 1)
      } else if (right) {
        if (node.leaf) {
          node.keys.push(...right.keys)
          node.values.push(...right.values)
          node.next = right.next
        } else {
          node.keys.push(parent.keys[childIdx], ...right.keys)
          node.children.push(...right.children)
        }
        parent.keys.splice(childIdx, 1)
        parent.children.splice(childIdx + 1, 1)
      }
      node = parent
    }
    if (!root.leaf && root.keys.length === 0) {
      root = root.children[0]
    }
  }

  return {
    get size() {
      return count
    },

    get(key) {
      const leaf = descendLeaf(key)
      const idx = findLowerBoundIndex(leaf.keys, key, compare)
      return idx < leaf.keys.length && compare(leaf.keys[idx], key) === 0
        ? leaf.values[idx]
        : undefined
    },

    set(key, value) {
      const path = []
      let node = root
      while (!node.leaf) {
        const childIdx = findUpperBoundIndex(node.keys, key, compare)
        path.push({ node, childIdx })
        node = node.children[childIdx]
      }
      const idx = findLowerBoundIndex(node.keys, key, compare)
      if (idx < node.keys.length && compare(node.keys[idx], key) === 0) {
        node.values[idx] = value
        return false
      }
      node.keys.splice(idx, 0, key)
      node.values.splice(idx, 0, value)
      count++
      if (node.keys.length <= MAX_KEYS) return true

      const mid = node.keys.length >>> 1
      let right = {
        leaf: true,
        keys: node.keys.splice(mid),
        values: node.values.splice(mid),
        next: node.next,
      }
      node.next = right
      let promotedKey = right.keys[0]

      while (path.length > 0) {
        const { node: parent, childIdx } = path.pop()
        parent.keys.splice(childIdx, 0, promotedKey)
        parent.children.splice(childIdx + 1, 0, right)
        if (parent.keys.length <= MAX_KEYS) return true
        const splitAt = parent.keys.length >>> 1
        const upKey = parent.keys[splitAt]
        const rightKeys = parent.keys.splice(splitAt + 1)
        parent.keys.pop()
        const rightChildren = parent.children.splice(splitAt + 1)
        right = { leaf: false, keys: rightKeys, children: rightChildren }
        promotedKey = upKey
      }
      root = { leaf: false, keys: [promotedKey], children: [root, right] }
      return true
    },

    delete(key) {
      const path = []
      let node = root
      while (!node.leaf) {
        const childIdx = findUpperBoundIndex(node.keys, key, compare)
        path.push({ node, childIdx })
        node = node.children[childIdx]
      }
      const idx = findLowerBoundIndex(node.keys, key, compare)
      if (idx >= node.keys.length || compare(node.keys[idx], key) !== 0) return false
      node.keys.splice(idx, 1)
      node.values.splice(idx, 1)
      count--
      rebalance(node, path)
      return true
    },

    lowerBoundKey(target) {
      const leaf = descendLeaf(target)
      const idx = findLowerBoundIndex(leaf.keys, target, compare)
      if (idx < leaf.keys.length) return leaf.keys[idx]
      if (leaf.next && leaf.next.keys.length > 0) return leaf.next.keys[0]
      return undefined
    },

    rangeAfter(afterKey, limit) {
      const result = []
      if (limit <= 0 || count === 0) return result
      let leaf = afterKey === undefined ? leftmostLeaf() : descendLeaf(afterKey)
      let idx = afterKey === undefined ? 0 : findUpperBoundIndex(leaf.keys, afterKey, compare)
      while (leaf && result.length < limit) {
        while (idx < leaf.keys.length && result.length < limit) {
          result.push(leaf.values[idx++])
        }
        leaf = leaf.next
        idx = 0
      }
      return result
    },

    keysAfter(afterKey, limit) {
      const result = []
      if (limit <= 0 || count === 0) return result
      let leaf = afterKey === undefined ? leftmostLeaf() : descendLeaf(afterKey)
      let idx = afterKey === undefined ? 0 : findUpperBoundIndex(leaf.keys, afterKey, compare)
      while (leaf && result.length < limit) {
        while (idx < leaf.keys.length && result.length < limit) {
          result.push(leaf.keys[idx++])
        }
        leaf = leaf.next
        idx = 0
      }
      return result
    },

    values() {
      const result = []
      let leaf = leftmostLeaf()
      while (leaf) {
        for (let i = 0; i < leaf.values.length; i++) result.push(leaf.values[i])
        leaf = leaf.next
      }
      return result
    },
  }
}
