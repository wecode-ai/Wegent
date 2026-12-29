// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

// Search the public, non-secret labels locally. No admin search terms leave
// the deployment, and typing never causes a scan or a request per package.
const normalize = text =>
  text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s_./@-]+/gu, '')
const order = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

// Compressed prefix tree of suffixes. One posting per matching entry, even
// when the display and package names both contain the same substring.
function insert(parent, word, entry) {
  while (word) {
    let child = parent.children.get(word[0])
    if (!child) {
      parent.children.set(word[0], { label: word, items: [entry], children: new Map() })
      return
    }
    let n = 1
    while (n < child.label.length && word[n] === child.label[n]) n++
    if (n < child.label.length) {
      const label = child.label.slice(0, n)
      child.label = child.label.slice(n)
      child = { label, items: child.items.slice(), children: new Map([[child.label[0], child]]) }
      parent.children.set(word[0], child)
    }
    if (child.items.at(-1) !== entry) child.items.push(entry)
    parent = child
    word = word.slice(n)
  }
}

function matches(node, word) {
  while (word) {
    node = node.children.get(word[0])
    if (!node || !node.label.startsWith(word.slice(0, node.label.length))) return []
    word = word.slice(node.label.length)
  }
  return node.items
}

export const identity = item => item.package + '@' + item.version

export function indexDirectory(entries, newestFirst = false) {
  const byId = new Map()
  const root = { children: new Map(), items: [] }
  const sorted = newestFirst
    ? entries
    : entries.toSorted(
        (a, b) =>
          order.compare(a.name, b.name) ||
          order.compare(b.version, a.version) ||
          order.compare(a.package, b.package)
      )
  function add(entry) {
    const id = identity(entry)
    if (byId.has(id)) return
    byId.set(id, entry)
    root.items.push(entry)
    const labels = new Set([normalize(entry.name), normalize(entry.package.split('/')[1])])
    for (const label of labels) {
      for (let index = 0; index < label.length; index++) insert(root, label.slice(index), entry)
    }
  }
  for (const entry of sorted) add(entry)
  return {
    byId,
    add,
    search(query, offset) {
      const term = query.trim().replace(/^@activepieces\//i, '')
      const results = matches(root, normalize(term))
      return {
        total: results.length,
        items: newestFirst
          ? results
              .slice(
                Math.max(0, results.length - offset - 20),
                Math.max(0, results.length - offset)
              )
              .reverse()
          : results.slice(offset, offset + 20),
      }
    },
  }
}
