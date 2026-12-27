// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import { unpackTar } from 'modern-tar'
import { identity } from './directory.mjs'
import { MAX_BUNDLE_BYTES, MAX_MANIFEST_BYTES } from './load.mjs'

const directory = 'https://cloud.activepieces.com/api/v1/pieces'
const registry = 'https://registry.npmjs.org'
const maxDirectoryEntries = 4096
const maxMetadata = 4 * 1024 * 1024
const maxArchive = 2 * MAX_BUNDLE_BYTES // Also contains translated strings and tar headers.
const decompress = promisify(gunzip)
const utf8 = new TextDecoder('utf-8', { fatal: true })

export function validIdentity(name, version) {
  return (
    typeof name === 'string' &&
    /^@activepieces\/[a-z0-9][a-z0-9-]{0,82}$/.test(name) &&
    typeof version === 'string' &&
    version.length <= 32 &&
    /^\d+\.\d+\.\d+$/.test(version)
  )
}

function text(value, limit) {
  return (
    typeof value === 'string' &&
    value.length <= limit &&
    value.isWellFormed() &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(value)
  )
}

export function validListing(name, description) {
  return text(name, 128) && !!name.trim() && text(description, 512)
}

function official(piece) {
  return (
    piece?.pieceType === 'OFFICIAL' &&
    piece.packageType === 'REGISTRY' &&
    piece.platformId == null &&
    !piece.deprecated &&
    validListing(piece.displayName, piece.description ?? '') &&
    validIdentity(piece.name, piece.version)
  )
}

async function read(url, limit, signal) {
  const response = await fetch(url, { redirect: 'error', credentials: 'omit', signal })
  if (
    response.status !== 200 ||
    !response.body ||
    Number(response.headers.get('content-length')) > limit
  ) {
    await response.body?.cancel()
    throw new Error('Invalid registry response')
  }
  // Bound decoded bytes even for chunked or compressed responses.
  let data = Buffer.allocUnsafe(Math.min(64 * 1024, limit))
  let size = 0
  for await (const chunk of response.body) {
    const nextSize = size + chunk.length
    if (nextSize > limit) throw new Error('Registry response too large')
    if (nextSize > data.length) {
      const next = Buffer.allocUnsafe(Math.min(limit, Math.max(nextSize, 2 * data.length)))
      data.copy(next, 0, 0, size)
      data = next
    }
    data.set(chunk, size)
    size = nextSize
  }
  return data.subarray(0, size)
}

async function readJson(url, limit, signal) {
  return JSON.parse(utf8.decode(await read(url, limit, signal)))
}

export async function fetchDirectory() {
  // A cold installation needs both requests within the backend's 30 s deadline.
  const pieces = await readJson(
    directory + '?audience=all',
    maxMetadata,
    AbortSignal.timeout(10000)
  )
  assert.ok(
    Array.isArray(pieces) && pieces.length <= maxDirectoryEntries,
    'Invalid Activepieces directory'
  )
  const entries = new Map()
  for (const piece of pieces) {
    if (!official(piece)) continue
    const entry = {
      package: piece.name,
      version: piece.version,
      name: piece.displayName,
      description: piece.description ?? '',
    }
    entries.set(identity(entry), entry)
  }
  assert.ok(entries.size > 0, 'Missing Activepieces directory entries')
  return Array.from(entries.values())
}

function unsupported() {
  throw Object.assign(new Error('Unsupported Activepieces bundle'), { code: 'unsupported_bundle' })
}

function verifyPackage(pkg, name, version) {
  assert.ok(pkg?.name === name && pkg.version === version, 'Unexpected npm package or version')
  if (pkg.deprecated || (pkg.type !== undefined && pkg.type !== 'commonjs')) unsupported()
  if (!['./src/index.js', 'src/index.js'].includes(pkg.main)) unsupported()
  for (const key of [
    'dependencies',
    'optionalDependencies',
    'peerDependencies',
    'bundledDependencies',
    'bundleDependencies',
  ]) {
    if (pkg[key] === true || Object.keys(pkg[key] ?? {}).length) unsupported()
  }
}

// Read just two regular files from the verified tarball. Never install, import or
// evaluate package code in the installer, including npm lifecycle scripts.
async function bundle(archive, name, version) {
  const tar = await decompress(archive, { maxOutputLength: maxArchive })
  const manifest = 'package/package.json'
  const main = 'package/src/index.js'
  const files = await unpackTar(tar, {
    strict: true,
    filter(header) {
      if (header.name !== main && header.name !== manifest) return false
      assert.ok(
        header.type === 'file' && !header.linkname && header.size > 0,
        'Invalid package file'
      )
      if (header.size > (header.name === main ? MAX_BUNDLE_BYTES : MAX_MANIFEST_BYTES))
        unsupported()
      return true
    },
  })
  const data = new Map(files.map(file => [file.header.name, file.data]))
  assert.ok(files.length === 2 && data.size === 2, 'Missing or duplicate package file')
  verifyPackage(JSON.parse(utf8.decode(data.get(manifest))), name, version)
  const bytes = data.get(main)
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length)
}

export async function downloadPiece({ package: name, version }) {
  assert.ok(validIdentity(name, version), 'Invalid package identity')
  const stop = new AbortController()
  const signal = AbortSignal.any([stop.signal, AbortSignal.timeout(16000)])
  const detail = directory + '/' + name + '?audience=all&version=' + version + '&locale=en'
  const npm = registry + '/' + name.replace('/', '%2f') + '/' + version
  try {
    const [metadata, pkg] = await Promise.all([
      readJson(detail, maxMetadata, signal),
      readJson(npm, MAX_MANIFEST_BYTES, signal),
    ])
    assert.ok(
      official(metadata) &&
        metadata.name === name &&
        metadata.version === version &&
        metadata.actions &&
        typeof metadata.actions === 'object' &&
        !Array.isArray(metadata.actions),
      'Unexpected Activepieces metadata'
    )
    verifyPackage(pkg, name, version)
    const tarball = registry + '/' + name + '/-/' + name.split('/')[1] + '-' + version + '.tgz'
    assert.ok(pkg.dist?.tarball === tarball, 'Unexpected tarball URL')
    if (pkg.dist.unpackedSize > maxArchive) unsupported()
    const archive = await read(tarball, maxArchive, signal)
    const integrity = 'sha512-' + createHash('sha512').update(archive).digest('base64')
    assert.ok(pkg.dist.integrity === integrity, 'Invalid npm package integrity')
    return { bytes: await bundle(archive, name, version), metadata }
  } finally {
    stop.abort()
  }
}
