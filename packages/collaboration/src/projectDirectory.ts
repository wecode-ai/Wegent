// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { CollaborationProject } from './types'

// Keep the ID map that produced each immutable navigation snapshot. Boards
// supplied directly by a host may also provide a plain, scoped list.
export function createIdIndex<Row extends { id: string }>() {
  type Lookup = Pick<ReadonlyMap<string, Row>, 'get' | 'has'>
  const indexes = new WeakMap<readonly Row[], Lookup>()
  function byId(rows: readonly Row[]): Lookup {
    const cached = indexes.get(rows)
    if (cached) return cached
    const index = new Map<string, Row>()
    for (const row of rows) index.set(row.id, row)
    indexes.set(rows, index)
    return index
  }
  function snapshot(index: ReadonlyMap<string, Row>) {
    const rows = [...index.values()]
    indexes.set(rows, index)
    return rows
  }
  // A cloud-only refresh keeps the existing, disjoint local partition.
  function withPrefix(prefix: ReadonlyMap<string, Row>, tail: Row[]) {
    const rest = byId(tail)
    const rows = [...prefix.values(), ...tail]
    indexes.set(rows, {
      get: id => prefix.get(id) ?? rest.get(id),
      has: id => prefix.has(id) || rest.has(id),
    })
    return rows
  }
  return { byId, snapshot, withPrefix }
}

export const projectDirectory = createIdIndex<CollaborationProject>()
