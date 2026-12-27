// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { promisify } from 'node:util'
import { gunzip } from 'node:zlib'
import { unpackTar } from 'modern-tar'
import { MAX_BUNDLE_BYTES, MAX_MANIFEST_BYTES } from './load.mjs'

const registry = 'https://registry.npmjs.org'
const maxMetadata = 4 * 1024 * 1024
const maxArchive = 2 * MAX_BUNDLE_BYTES // Also contains translated strings and tar headers.
const decompress = promisify(gunzip)
const utf8 = new TextDecoder('utf-8', { fatal: true })

function validPackage(name) {
  return typeof name === 'string' && /^@activepieces\/[a-z0-9][a-z0-9-]{0,82}$/.test(name)
}

export function validIdentity(name, version) {
  return (
    validPackage(name) &&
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

function tarballUrl(name, version) {
  return registry + '/' + name + '/-/' + name.split('/')[1] + '-' + version + '.tgz'
}

export function validIntegrity(value) {
  return typeof value === 'string' && /^sha512-[A-Za-z0-9+/]{86}==$/.test(value)
}

// Discovery is used only by the offline directory maintenance command.
export async function npmPackages() {
  const names = await readJson(
    registry + '/-/org/activepieces/package',
    maxMetadata,
    AbortSignal.timeout(10000)
  )
  assert.ok(names && typeof names === 'object' && !Array.isArray(names), 'Invalid npm organization')
  const list = Object.keys(names)
  assert.ok(list.length > 0 && list.length <= 4096, 'Invalid npm package count')
  return list
}

export async function npmRelease(name) {
  assert.ok(validPackage(name), 'Invalid package identity')
  const url = registry + '/' + name.replace('/', '%2f') + '/latest'
  const pkg = await readJson(url, MAX_MANIFEST_BYTES, AbortSignal.timeout(10000))
  assert.ok(
    pkg?.name === name && validIdentity(name, pkg.version),
    'Unexpected npm package or version'
  )
  const { version, dist } = pkg
  assert.ok(dist?.tarball === tarballUrl(name, version), 'Unexpected tarball URL')
  assert.ok(validIntegrity(dist.integrity), 'Missing npm package integrity')
  if (dist.unpackedSize > maxArchive) return null
  try {
    verifyPackage(pkg, name, version)
  } catch (error) {
    if (error.code === 'unsupported_bundle') return null
    throw error
  }
  return { package: name, version, integrity: dist.integrity }
}

// Installation makes a single pinned request. No metadata, package scripts
// or registry redirects can select a different origin or version.
export async function downloadPiece({ package: name, version, integrity }) {
  assert.ok(validIdentity(name, version), 'Invalid package identity')
  assert.ok(validIntegrity(integrity), 'Missing npm package integrity')
  const archive = await read(tarballUrl(name, version), maxArchive, AbortSignal.timeout(16000))
  const digest = 'sha512-' + createHash('sha512').update(archive).digest('base64')
  assert.ok(integrity === digest, 'Invalid npm package integrity')
  return bundle(archive, name, version)
}
