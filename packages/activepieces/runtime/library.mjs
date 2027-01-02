// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createHash } from 'node:crypto'
import { constants } from 'node:fs'
import { lstat, open, opendir } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { MAX_BUNDLE_BYTES, MAX_MANIFEST_BYTES } from './load.mjs'
import { MAX_RELEASES, releaseSummary, validateRelease } from './release-policy.mjs'

const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
class InvalidRelease extends Error {}

function invalidOrMissing(error) {
  return error instanceof InvalidRelease || error.code === 'ENOENT' || error.code === 'ELOOP'
}

// There are no provider-controlled path components. The publisher links the
// manifest into place last, after its matching bundle is available.
export function releasePath(directory, digest) {
  if (
    !directory ||
    !isAbsolute(directory) ||
    typeof digest !== 'string' ||
    !/^[a-f0-9]{64}$/.test(digest)
  )
    return
  return join(directory, digest)
}

function regularFile(stat, limit) {
  return stat.isFile() && stat.size > 0 && stat.size <= limit
}

export async function readBounded(path, limit) {
  const file = await open(path, flags)
  try {
    const stat = await file.stat()
    if (!regularFile(stat, limit)) throw new InvalidRelease('Invalid release file')
    // Bound the actual read even if the file grows after stat.
    const bytes = Buffer.allocUnsafe(stat.size)
    let offset = 0
    while (offset < bytes.length) {
      const { bytesRead } = await file.read(bytes, offset, bytes.length - offset)
      if (!bytesRead) throw new InvalidRelease('Truncated release file')
      offset += bytesRead
    }
    return bytes
  } finally {
    await file.close()
  }
}

export async function readVerified(path, digest, limit) {
  const bytes = await readBounded(path, limit)
  if (createHash('sha256').update(bytes).digest('hex') !== digest)
    throw new InvalidRelease('Release digest mismatch')
  return bytes
}

async function readManifest(path, digest) {
  const bytes = await readVerified(path + '.json', digest, MAX_MANIFEST_BYTES)
  try {
    const manifest = JSON.parse(bytes.toString('utf8'))
    validateRelease(manifest)
    return manifest
  } catch {
    throw new InvalidRelease('Invalid release manifest')
  }
}

// Only the one-call worker reads code. Discovery checks both digests without
// evaluating a bundle. Execution uses that same verified buffer.
export async function readRelease(directory, digest) {
  const path = releasePath(directory, digest)
  if (!path) return
  try {
    const { info, policy, bundleSha256 } = await readManifest(path, digest)
    const bytes = await readVerified(path + '.cjs', bundleSha256, MAX_BUNDLE_BYTES)
    return { info, policy, bytes }
  } catch (error) {
    if (!invalidOrMissing(error)) throw error
    return undefined
  }
}

async function summary(directory, digest) {
  const path = releasePath(directory, digest)
  try {
    const { info } = await readManifest(path, digest)
    if (regularFile(await lstat(path + '.cjs'), MAX_BUNDLE_BYTES)) {
      return releaseSummary(digest, info)
    }
  } catch (error) {
    // One malformed or concurrently removed release cannot hide healthy ones.
    if (!invalidOrMissing(error)) throw error
  }
}

export async function listReleases(directory) {
  const digests = []
  let count = 0
  for await (const entry of await opendir(directory)) {
    if (++count > MAX_RELEASES * 4) throw new Error('Too many files in piece library')
    const match = /^([a-f0-9]{64})\.json$/.exec(entry.name)
    if (!match || !entry.isFile()) continue
    if (digests.length >= MAX_RELEASES) throw new Error('Too many releases in piece library')
    digests.push(match[1])
  }
  const results = []
  for (let i = 0; i < digests.length; i += 4) {
    const batch = await Promise.all(digests.slice(i, i + 4).map(id => summary(directory, id)))
    results.push(...batch.filter(Boolean))
  }
  return results.sort((a, b) => a.digest.localeCompare(b.digest))
}
