// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  linkSync,
  lstatSync,
  mkdirSync,
  opendirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { hostname, tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { MAX_BUNDLE_BYTES, MAX_MANIFEST_BYTES, UnsupportedBundleError } from './load.mjs'
import {
  annotations,
  checkIdentity,
  constraint,
  customAuthIssue,
  inputSchema,
  MAX_RELEASES,
  names,
  toolsWithChanges,
  releaseSummary,
  validateRelease,
} from './release-policy.mjs'

const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const root = fileURLToPath(new URL('.', import.meta.url))

function readFile(file, limit) {
  const stat = lstatSync(file)
  assert.ok(stat.isFile() && stat.size > 0 && stat.size <= limit, 'Expected a bounded regular file')
  return readFileSync(file)
}

function packagedFile(dir, file, limit) {
  const path = realpathSync(resolve(dir, file))
  assert.ok(path.startsWith(dir + sep), 'File outside package')
  return readFile(path, limit)
}

export function inspectBundle(bytes) {
  const scripts = ['inspect-worker', 'metadata', 'load', 'policies', 'release-policy', 'transport']
  const { error, signal, status, stdout } = spawnSync(
    process.execPath,
    [
      '--permission',
      ...scripts.map(name => '--allow-fs-read=' + root + name + '.mjs'),
      '--max-old-space-size=128',
      'inspect-worker.mjs',
    ],
    {
      cwd: root,
      env: { NODE_ENV: 'production' },
      input: bytes,
      timeout: 20000,
      killSignal: 'SIGKILL',
      stdio: ['pipe', 'pipe', 'ignore'],
    }
  )
  if (error) throw error
  if (status !== 0) throw new Error(`Bundle inspector failed (${signal ?? status})`)
  const result = JSON.parse(stdout)
  if (result?.problem === 'unsupported_bundle') {
    throw new UnsupportedBundleError(
      'Expected a self-contained, non-deprecated Activepieces v2 bundle'
    )
  }
  return result
}

function checkPins(review, { piece, version, bundleSha256 }) {
  assert.ok(
    review?.piece === piece,
    'Missing or unexpected piece. Use the inspect review template.'
  )
  assert.ok(review.version === version, 'Missing or unexpected version')
  assert.ok(
    review.bundleSha256 === bundleSha256,
    'Missing digest or bundle changed since inspection'
  )
}

function readPackage(directory, review) {
  const dir = realpathSync(directory)
  const pkg = JSON.parse(packagedFile(dir, 'package.json', MAX_MANIFEST_BYTES))
  const prefix = '@activepieces/piece-'
  assert.ok(
    typeof pkg.name === 'string' && pkg.name.startsWith(prefix),
    'Expected an Activepieces package'
  )
  const piece = pkg.name.slice(prefix.length)
  checkIdentity(piece, pkg.version)
  assert.ok(
    pkg.type !== 'module' &&
      typeof pkg.main === 'string' &&
      /\.c?js$/.test(pkg.main) &&
      !Object.keys(pkg.dependencies ?? {}).length,
    'Expected a standalone CommonJS bundle'
  )
  const bytes = packagedFile(dir, pkg.main, MAX_BUNDLE_BYTES)
  const bundleSha256 = sha256(bytes)
  const template = { piece, version: pkg.version, bundleSha256, tools: [] }
  if (review !== undefined) checkPins(review, template)
  return { bytes, catalog: createCatalog(template, inspectBundle(bytes)) }
}

export function createCatalog(template, metadata) {
  const auth = metadata.auth.map(choice => ({ ...choice, ...credentialFields(choice) }))
  return { ...metadata, auth, piece: template.piece, version: template.version, review: template }
}

export function inspect(directory) {
  return readPackage(directory).catalog
}

function onlyKeys(value, allowed) {
  assert.ok(
    value &&
      typeof value === 'object' &&
      !Array.isArray(value) &&
      Object.keys(value).every(key => allowed.has(key)),
    'Unexpected review field'
  )
}

function credentialFields({ type, displayName, username, password, props }) {
  if (type === 'SECRET_TEXT' || type === 'OAUTH2') {
    if (Object.keys(props).length)
      return { unsupported: 'Token authentication requires additional fields' }
    const label = type === 'OAUTH2' ? 'Access Token' : displayName
    return { fields: [{ key: 'token', label, secret: true }] }
  }
  if (type === 'BASIC_AUTH') {
    return {
      fields: [
        { key: 'username', label: username, secret: false },
        { key: 'password', label: password, secret: true },
      ],
    }
  }
  if (type !== 'CUSTOM_AUTH') return { unsupported: 'Unsupported authentication type' }
  const fields = []
  for (const [key, prop] of Object.entries(props)) {
    if (!prop.required) continue
    if (!['SHORT_TEXT', 'SECRET_TEXT'].includes(prop.type))
      return { unsupported: 'Unsupported credential ' + key }
    fields.push({ key, label: prop.displayName, secret: prop.type === 'SECRET_TEXT' })
  }
  const unsupported = customAuthIssue(fields)
  return unsupported ? { unsupported } : { fields }
}

function selectAuth(actions, options, choice) {
  const required = actions[0].requireAuth
  assert.ok(
    actions.every(action => action.requireAuth === required),
    'Separate actions by authentication'
  )
  if (!required) {
    assert.ok(choice === undefined, 'These actions do not use credentials')
    return { credentials: [] }
  }
  if (choice !== undefined) onlyKeys(choice, new Set(['type', 'displayName']))
  const matches =
    choice === undefined
      ? options
      : options.filter(
          option =>
            option.type === choice.type &&
            (choice.displayName === undefined || option.displayName === choice.displayName)
        )
  assert.ok(matches.length === 1, 'Select exactly one supported authentication method')
  const [option] = matches
  assert.ok(!option.unsupported, option.unsupported)
  return { auth: { type: option.type }, credentials: option.fields }
}

function compileTool(action, inputs, remote) {
  const { name, displayName, description, props } = action
  const required = Object.keys(props).filter(key => props[key].required)
  const keys = Object.hasOwn(inputs, name) ? inputs[name] : required
  assert.ok(names(keys), 'Invalid inputs for ' + name)
  const fields = Object.fromEntries(
    keys.map(key => {
      assert.ok(Object.hasOwn(props, key), 'Unknown input ' + key)
      return [key, constraint(props[key].type, remote)]
    })
  )
  return {
    name,
    displayName,
    description,
    inputSchema: inputSchema(action, fields),
    annotations: annotations(remote),
  }
}

export function compileReview(catalog, review) {
  onlyKeys(
    review,
    new Set([
      'piece',
      'version',
      'bundleSha256',
      'tools',
      'auth',
      'inputs',
      'outputs',
      'host',
      'method',
    ])
  )
  const {
    piece,
    version,
    name,
    description,
    review: { bundleSha256 },
  } = catalog
  checkPins(review, catalog.review)
  assert.ok(names(review.tools) && review.tools.length, 'Select one or more distinct tools')
  const { host, method = host ? 'GET' : undefined, inputs = {}, outputs = {} } = review
  const selected = new Set(review.tools)
  onlyKeys(inputs, selected)
  onlyKeys(outputs, selected)
  const byName = new Map(catalog.actions.map(action => [action.name, action]))
  const actions = review.tools.map(key => {
    assert.ok(byName.has(key), 'Unavailable action ' + key)
    return byName.get(key)
  })
  const { auth, credentials } = selectAuth(actions, catalog.auth, review.auth)
  const info = {
    piece,
    version,
    name,
    description,
    fields: credentials.map(field => field.key),
    credential_fields: credentials,
    oauth: auth?.type === 'OAUTH2',
    tools: actions.map(action => compileTool(action, inputs, !!host)),
  }
  const release = { bundleSha256, info, policy: { auth, host, method, outputs } }
  validateRelease(release)
  return release
}

// Hard-link complete, flushed files into place without overwriting any
// previously published content. Concurrent publication of identical bytes is safe.
function publishFile(temp, path, bytes) {
  try {
    linkSync(temp, path)
  } catch (error) {
    if (error.code !== 'EEXIST') throw error
    assert.ok(readFile(path, bytes.length).equals(bytes), 'Existing release has different bytes')
  }
}

// Only compare PIDs in the same local namespace. If we cannot identify it,
// other publishers must treat this reservation as occupied.
function publisherScope() {
  try {
    if (process.platform === 'linux') {
      const boot = readFileSync('/proc/sys/kernel/random/boot_id', 'utf8')
      return sha256(boot + readlinkSync('/proc/self/ns/pid'))
    }
    const { dev, ino, birthtimeNs } = statSync(tmpdir(), { bigint: true })
    return sha256(`${hostname()}:${dev}:${ino}:${birthtimeNs}`)
  } catch {
    return sha256(randomUUID())
  }
}

function abandoned(reservation, scope) {
  const [owner, pid] = reservation.split('-', 2)
  if (owner !== scope || !/^[1-9]\d{0,9}$/.test(pid)) return false
  try {
    process.kill(Number(pid), 0)
    return false
  } catch (error) {
    return error.code === 'ESRCH'
  }
}

function removeStage(path) {
  rmSync(path + '.data', { force: true })
  rmSync(path, { force: true })
}

// Include staged manifests in the limit so concurrent operators cannot admit
// different releases into the last slot. Duplicate digests share one slot.
function checkCapacity(library, scope) {
  const dir = opendirSync(library)
  const stale = []
  try {
    let entries = 0
    const releases = new Set()
    for (let entry; (entry = dir.readSync()); ) {
      assert.ok(++entries <= MAX_RELEASES * 4 - 2, 'Release library full')
      const match = /^([0-9a-f]{64})\.(?:json|([0-9a-f-]+)\.pending)$/.exec(entry.name)
      if (!match) continue
      const [, digest, reservation] = match
      if (reservation && abandoned(reservation, scope)) {
        stale.push(join(library, entry.name))
        // The publisher may have committed just before exiting during this scan.
        if (!lstatSync(join(library, digest + '.json'), { throwIfNoEntry: false })) continue
      }
      releases.add(digest)
      assert.ok(releases.size <= MAX_RELEASES, 'Release library full')
    }
  } finally {
    dir.closeSync()
    for (const path of stale) removeStage(path)
  }
}

// Offline publication can also make an immutable private release available
// for personal installs. Only the metadata directory is mounted on the installer.
export function publish(directory, review, library, personalDir, changes = {}) {
  const { bytes, catalog } = readPackage(directory, review)
  const manifest = compileReview(catalog, review)
  if (!personalDir) return publishRelease(bytes, manifest, library)
  toolsWithChanges(manifest.info.tools, changes, manifest.policy.outputs)
  mkdirSync(personalDir, { recursive: true })
  mkdirSync(library, { recursive: true })
  const target = realpathSync(personalDir) + sep
  const source = realpathSync(library) + sep
  assert.ok(
    !source.startsWith(target) && !target.startsWith(source),
    'Use a separate metadata directory'
  )
  const summary = publishRelease(bytes, manifest, library)
  const descriptor = JSON.stringify({ digest: summary.digest, manifest, changes })
  const temp = join(target, randomUUID() + '.pending')
  try {
    writeFileSync(temp, descriptor, { flag: 'wx', flush: true })
    renameSync(temp, join(target, summary.piece + '.json'))
  } finally {
    rmSync(temp, { force: true })
  }
  return summary
}

export function publishRelease(bytes, release, library) {
  assert.equal(sha256(bytes), release.bundleSha256, 'Changed bundle')
  const manifest = Buffer.from(JSON.stringify(release))
  assert.ok(manifest.length <= MAX_MANIFEST_BYTES, 'Release manifest too large')
  const digest = sha256(manifest)
  mkdirSync(library, { recursive: true })
  const base = join(library, digest)
  const scope = publisherScope()
  const staged = `${base}.${scope}-${process.pid}-${randomUUID()}.pending`
  try {
    writeFileSync(staged, manifest, { flag: 'wx', flush: true })
    writeFileSync(staged + '.data', bytes, { flag: 'wx', flush: true })
    checkCapacity(library, scope)
    publishFile(staged + '.data', base + '.cjs', bytes)
    // Readers discover only manifests. A partial publish is never executable.
    publishFile(staged, base + '.json', manifest)
  } finally {
    removeStage(staged)
  }
  return releaseSummary(digest, release.info)
}

function main([command, directory, reviewPath, library, personalDir, changesPath, extra]) {
  if (command === 'inspect' && directory && !reviewPath) return inspect(directory)
  if (command === 'publish' && directory && reviewPath && library && !extra) {
    const review = JSON.parse(readFile(reviewPath, MAX_MANIFEST_BYTES))
    const changes = changesPath ? JSON.parse(readFile(changesPath, MAX_MANIFEST_BYTES)) : undefined
    return publish(directory, review, library, personalDir, changes)
  }
  throw new Error(
    'Usage: node import.mjs inspect <packageDir> | publish <packageDir> <reviewFile> <libraryDir> [<personalDir> [<changesFile>]]'
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    console.log(JSON.stringify(main(process.argv.slice(2)), null, 2))
  } catch (error) {
    console.error(error instanceof SyntaxError ? 'Invalid JSON' : error.message)
    process.exitCode = 1
  }
}
