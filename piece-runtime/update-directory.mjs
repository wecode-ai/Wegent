// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { open, rename, rm, stat } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { parseArgs } from 'node:util'
import { inspectBundle } from './import.mjs'
import { downloadPiece, npmPackages, npmRelease } from './registry.mjs'
import { directoryPath, maxDirectoryBytes, readSnapshot, validateRows } from './snapshot.mjs'

const npm = { npmPackages, npmRelease, downloadPiece, inspectBundle }
const concurrency = 6

async function refresh(name, previous, source, deadline) {
  const pin = await source.npmRelease(name)
  if (!pin) {
    if (previous && !previous.problem) throw new Error('Latest release is no longer supported')
    return previous
  }
  if (pin.package !== name) throw new Error('Unexpected npm package')
  if (previous?.version === pin.version) {
    if (previous.integrity !== pin.integrity)
      throw new Error('Integrity changed for a pinned version')
    return previous
  }
  if (previous) {
    const before = previous.version.split('.').map(BigInt)
    const after = pin.version.split('.').map(BigInt)
    const first = after.findIndex((part, i) => part !== before[i])
    if (first === -1 || after[first] < before[first])
      throw new Error('Refusing a version downgrade')
  }

  deadline.throwIfAborted()
  let bytes
  try {
    bytes = await source.downloadPiece(pin)
  } catch (error) {
    if (!previous && error.code === 'unsupported_bundle') return
    throw error
  }
  deadline.throwIfAborted()
  try {
    const { name: title, description, auth, actions } = source.inspectBundle(bytes)
    const row = { ...pin, name: title, description, auth, actions }
    validateRows([row])
    return row
  } catch (error) {
    if (previous) throw error
    // An npm organization also contains development and retired pieces.
    return undefined
  }
}

async function plan(rows, source) {
  const deadline = AbortSignal.timeout(15 * 60_000)
  const current = new Map(rows.map(row => [row.package, row]))
  const published = new Set(await source.npmPackages())
  for (const name of current.keys()) {
    if (!published.has(name)) throw new Error('Missing from npm organization: ' + name)
  }
  // Preserve historical names outside the piece-* convention.
  const names = [...published]
    .filter(
      name => current.has(name) || /^@activepieces\/piece-[a-z0-9][a-z0-9-]{0,76}$/.test(name)
    )
    .sort()
  const next = []
  const lines = []
  let size = 0
  const changes = []
  const skipped = []
  for (let i = 0; i < names.length; i += concurrency) {
    deadline.throwIfAborted()
    const batch = names.slice(i, i + concurrency)
    const results = await Promise.allSettled(
      batch.map(name => refresh(name, current.get(name), source, deadline))
    )
    for (const [index, result] of results.entries()) {
      const name = batch[index]
      if (result.status === 'rejected') throw new Error(name + ': ' + result.reason.message)
      const row = result.value
      if (!row) {
        skipped.push(name)
        continue
      }
      const line = JSON.stringify(row) + '\n'
      size += Buffer.byteLength(line)
      if (size > maxDirectoryBytes) throw new Error('Directory exceeds the snapshot size limit')
      lines.push(line)
      next.push(row)
      const previous = current.get(name)
      if (row !== previous)
        changes.push(name + ' ' + (previous?.version ?? 'new') + ' -> ' + row.version)
    }
  }
  deadline.throwIfAborted()
  validateRows(next)
  return { lines, changes, skipped }
}

async function replace(path, original, lines) {
  // Only the owner of the exclusive staging file may compare and replace.
  // A successful rename releases the lock in the same atomic operation.
  const temporary = path + '.pending'
  const file = await open(temporary, 'wx')
  try {
    try {
      await file.writeFile(lines.join(''))
      await file.sync()
    } finally {
      await file.close()
    }
    const now = await stat(path, { bigint: true })
    if (now.ino !== original.ino || now.mtimeNs !== original.mtimeNs || now.dev !== original.dev) {
      throw new Error('Directory changed during refresh')
    }
    await rename(temporary, path)
  } catch (error) {
    await rm(temporary, { force: true })
    throw error
  }
}

export async function updateDirectory({ path = directoryPath, check = false, source = npm } = {}) {
  const original = await stat(path, { bigint: true })
  const { lines, changes, skipped } = await plan(await readSnapshot(path), source)
  if (!check && changes.length) await replace(path, original, lines)
  return { total: lines.length, changes, skipped }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const { values } = parseArgs({ options: { check: { type: 'boolean' } } })
    const { total, changes, skipped } = await updateDirectory({ check: values.check })
    for (const name of skipped) console.warn('Skipped unsupported new package: ' + name)
    for (const change of changes) console.log(change)
    console.log(
      values.check ? 'Preview' : 'Directory',
      total,
      'packages,',
      changes.length,
      'changes'
    )
  } catch (error) {
    console.error(error.message)
    process.exitCode = 1
  }
}
