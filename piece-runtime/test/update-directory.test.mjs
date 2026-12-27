// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { test } from 'node:test'
import { inspectBundle } from '../import.mjs'
import { readSnapshot } from '../snapshot.mjs'
import { updateDirectory } from '../update-directory.mjs'

const example = '@activepieces/piece-example'
function pin(name, version) {
  const hash = createHash('sha512')
    .update(name + version)
    .digest('base64')
  return { package: name, version, integrity: 'sha512-' + hash }
}

const inode = path => statSync(path, { bigint: true }).ino
const metadata = { name: 'Example', description: '', auth: [], actions: [] }
const incompatible = () => inspectBundle(Buffer.from('module.exports = {}'))
const original = { ...pin(example, '1.9.0'), ...metadata }
const next = pin(example, '1.10.0')

function fixture(t, rows = [original]) {
  const root = mkdtempSync(join(tmpdir(), 'piece-directory-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = join(root, 'directory.jsonl')
  writeFileSync(path, rows.map(row => JSON.stringify(row)).join('\n') + '\n')
  const source = {
    npmPackages: async () => rows.map(row => row.package),
    npmRelease: async () => next,
    downloadPiece: async release => Buffer.from(release.package),
    inspectBundle: () => metadata,
  }
  return { path, source }
}

test('preview, update and repeat preserve existing pins, even outside the piece- convention', async t => {
  const legacy = {
    ...pin('@activepieces/legacy', '0.0.1'),
    name: 'Legacy',
    description: '',
    problem: 'unsupported_bundle',
  }
  const { path, source } = fixture(t, [legacy, original])
  const added = pin('@activepieces/piece-another', '0.1.0')
  const unsupported = '@activepieces/piece-unsupported'
  source.npmPackages = async () => [
    example,
    legacy.package,
    unsupported,
    added.package,
    '@activepieces/framework',
    '@other/piece-name',
  ]
  source.npmRelease = async name => {
    if (name === legacy.package || name === unsupported) return null
    return name === example ? next : added
  }
  const before = inode(path)
  const preview = await updateDirectory({ path, source, check: true })
  assert.equal(preview.total, 3)
  assert.equal(preview.changes.length, 2)
  assert.deepEqual(preview.skipped, [unsupported])
  assert.equal(inode(path), before)
  assert.deepEqual(await updateDirectory({ path, source }), preview)
  assert.deepEqual(await readSnapshot(path), [
    legacy,
    { ...added, ...metadata },
    { ...next, ...metadata },
  ])
  const installed = inode(path)
  assert.notEqual(installed, before)
  source.downloadPiece = async () => assert.fail('Unchanged packages must not be fetched')
  const unchanged = await updateDirectory({ path, source })
  assert.deepEqual(unchanged.changes, [])
  assert.equal(inode(path), installed)
})

test('missing entries, supply changes and failed inspections never replace the saved directory', async t => {
  const { path, source } = fixture(t)
  const before = inode(path)
  const fail = message => () => {
    throw new Error(message)
  }
  for (const [overrides, reason] of [
    [{ npmPackages: async () => [] }, /Missing from npm/],
    [{ npmRelease: async () => pin(example, '1.8.99') }, /downgrade/],
    [{ npmRelease: async () => ({ ...original, integrity: next.integrity }) }, /Integrity changed/],
    [{ npmRelease: async () => null }, /no longer supported/],
    [{ downloadPiece: fail('Registry unavailable') }, /Registry unavailable/],
    [{ inspectBundle: fail('Inspection failed') }, /Inspection failed/],
    [{ inspectBundle: incompatible }, /Expected a self-contained/],
  ]) {
    await assert.rejects(updateDirectory({ path, source: { ...source, ...overrides } }), reason)
    assert.equal(inode(path), before)
  }
  assert.deepEqual(await readSnapshot(path), [original])
})

test('only a confirmed incompatible new package may be skipped during an upgrade', async t => {
  const { path, source } = fixture(t)
  const before = inode(path)
  const added = pin('@activepieces/piece-another', '1.0.0')
  source.npmPackages = async () => [example, added.package]
  source.npmRelease = async name => (name === example ? next : added)
  for (const inspectNew of [
    () => {
      throw Object.assign(new Error('Timed out'), { code: 'ETIMEDOUT' })
    },
    () => inspectBundle(Buffer.from('process.exit(1)')),
    () => inspectBundle(Buffer.from('process.exit(0)')),
    () => ({}),
  ]) {
    source.inspectBundle = bytes => (bytes.toString() === example ? metadata : inspectNew())
    await assert.rejects(updateDirectory({ path, source }), /piece-another/)
    assert.equal(inode(path), before)
    assert.deepEqual(await readSnapshot(path), [original])
  }
  source.inspectBundle = bytes => (bytes.toString() === example ? metadata : incompatible())
  const result = await updateDirectory({ path, source })
  assert.deepEqual(result.skipped, [added.package])
  assert.deepEqual(await readSnapshot(path), [{ ...next, ...metadata }])
})

test('a concurrent replacement wins over an older refresh and leaves no staging file', async t => {
  const { path, source } = fixture(t)
  writeFileSync(path + '.pending', 'in progress')
  const staged = inode(path + '.pending')
  await assert.rejects(updateDirectory({ path, source }), { code: 'EEXIST' })
  assert.equal(inode(path + '.pending'), staged)
  rmSync(path + '.pending')
  const winner = { ...pin(example, '2.0.0'), ...metadata }
  source.npmRelease = async () => {
    writeFileSync(path + '.other', JSON.stringify(winner) + '\n')
    renameSync(path + '.other', path)
    return next
  }
  await assert.rejects(updateDirectory({ path, source }), /Directory changed/)
  assert.deepEqual(await readSnapshot(path), [winner])
  assert.deepEqual(readdirSync(dirname(path)), ['directory.jsonl'])
})
