// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from 'node:fs'

// Discovery never imports third-party code, reads credentials or contacts a provider.
const entries = JSON.parse(readFileSync(new URL('./catalog.json', import.meta.url)))
const catalog = new Map(Object.entries(entries))
for (const entry of catalog.values()) {
  entry.byName = new Map(entry.tools.map(tool => [tool.name, tool]))
}

export function pieceInfo(piece) {
  return catalog.get(piece)?.info
}

export function toolsFor(piece) {
  return catalog.get(piece)?.tools ?? []
}

export function toolFor(piece, name) {
  return catalog.get(piece)?.byName.get(name)
}
