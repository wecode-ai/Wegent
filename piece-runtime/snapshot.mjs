// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { stat } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { indexDirectory } from './directory.mjs'
import { readBounded } from './library.mjs'
import { validIdentity, validIntegrity, validListing } from './registry.mjs'

// This is deployment-owned data. Only the maintenance command can change it.
// Each line pins the reviewed public metadata and the archive it came from.
export const directoryPath = fileURLToPath(
  new URL('./directory/activepieces.jsonl', import.meta.url)
)
export const maxDirectoryBytes = 16 * 1024 * 1024

export function validateRows(rows) {
  assert.ok(Array.isArray(rows) && rows.length > 0 && rows.length <= 4096, 'Invalid directory size')
  const names = new Set()
  for (const row of rows) {
    assert.ok(
      validIdentity(row.package, row.version) && !names.has(row.package),
      'Invalid or duplicate package'
    )
    names.add(row.package)
    assert.ok(
      validListing(row.name, row.description) && validIntegrity(row.integrity),
      'Invalid directory entry'
    )
    assert.ok(
      row.problem === 'unsupported_bundle' ||
        (!row.problem && Array.isArray(row.auth) && Array.isArray(row.actions)),
      'Missing action metadata'
    )
  }
  return rows
}

export async function readSnapshot(path) {
  const bytes = await readBounded(path, maxDirectoryBytes)
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
  return validateRows(
    text
      .trimEnd()
      .split('\n')
      .map(line => JSON.parse(line))
  )
}

// A refresh atomically replaces the file. Share the first load and rebuild
// only on replacement, even when a burst of searches follows a refresh.
export function bundledDirectory(path) {
  return onReplacement(path, async () => indexDirectory(await readSnapshot(path)))
}

export function onReplacement(path, read) {
  let current
  return async () => {
    const info = await stat(path, { bigint: true })
    const key = [info.dev, info.ino, info.size, info.mtimeNs].join(':')
    if (current?.key !== key) {
      const promise = read().catch(error => {
        if (current?.promise === promise) current = undefined
        throw error
      })
      current = { key, promise }
    }
    return current.promise
  }
}
