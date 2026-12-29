// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { lstat, opendir } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { pieceInfo, toolFor } from './catalog.mjs'
import { identity, indexDirectory } from './directory.mjs'
import { compileReview, createCatalog } from './import.mjs'
import { readBounded } from './library.mjs'
import { MAX_MANIFEST_BYTES } from './load.mjs'
import { policies } from './policies.mjs'
import {
  checkIdentity,
  names,
  MAX_RELEASES,
  toolsWithChanges,
  validateRelease,
} from './release-policy.mjs'
import { onReplacement } from './snapshot.mjs'

export const personalPath = fileURLToPath(new URL('./directory/personal.json', import.meta.url))
const prefix = '@activepieces/piece-'

const privatePath = fileURLToPath(new URL('./directory/private', import.meta.url))
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')

function bundledOffer({ piece, version, name, description, fields = [], tools, changes }) {
  const info = pieceInfo(piece)
  if (!info || info.version !== version) return
  assert.deepEqual(
    fields.map(field => field.key),
    info.fields
  )
  const actions = policies[piece]().actions
  const outputs = Object.fromEntries(tools.map(key => [key, actions[key].outputs]))
  return {
    item: {
      piece,
      version,
      name,
      description,
      available: true,
      fields,
      tools: toolsWithChanges(
        tools.map(key => toolFor(piece, key)),
        changes,
        outputs
      ),
    },
  }
}

// A refresh may replace a listing but cannot grant execution of a newer
// binary. The separately reviewed pin covers both archive and extracted code.
function npmOffer(source, { integrity, changes, ...review }) {
  const { piece, version, bundleSha256 } = review
  const entry = source.byId.get(identity({ package: prefix + piece, version }))
  if (!entry || entry.problem || entry.integrity !== integrity) return
  assert.match(bundleSha256, /^[a-f0-9]{64}$/)
  const catalog = createCatalog({ piece, version, bundleSha256 }, entry)
  const release = compileReview(catalog, review)
  return { entry, release, ...releaseOffer(release, changes) }
}

function releaseOffer(manifest, changes) {
  const { piece, version, name, description, tools, credential_fields } = manifest.info
  return {
    digest: sha256(JSON.stringify(manifest)),
    item: {
      piece,
      version,
      name,
      description,
      available: true,
      fields: credential_fields.map(({ key, label, secret }) => ({ key, label, secret })),
      tools: toolsWithChanges(tools, changes, manifest.policy.outputs),
    },
  }
}

// The trusted directory contains no modules, credentials or service URLs
// supplied by a user. Exact release bytes remain on the runtime mount.
async function privateOffer(path, piece) {
  const bytes = await readBounded(path, 3 * MAX_MANIFEST_BYTES)
  const { manifest, digest, changes } = JSON.parse(bytes)
  validateRelease(manifest)
  const offer = releaseOffer(manifest, changes)
  assert.ok(offer.digest === digest && offer.item.piece === piece)
  // Reject in-place edits as well as concurrent withdrawal while installing.
  const revision = sha256(bytes)
  const current = async () => sha256(await readBounded(path, 3 * MAX_MANIFEST_BYTES)) === revision
  return { ...offer, current }
}

async function readPrivate(directory) {
  assert.ok((await lstat(directory)).isDirectory())
  const offers = []
  const batch = []
  async function flush() {
    for (const result of await Promise.allSettled(
      batch.map(piece => privateOffer(join(directory, piece + '.json'), piece))
    )) {
      if (result.status === 'fulfilled') offers.push(result.value)
    }
    batch.length = 0
  }
  let count = 0
  for await (const entry of await opendir(directory)) {
    if (++count > MAX_RELEASES * 4) break
    const match = /^([a-z0-9][a-z0-9-]{0,76})[.]json$/.exec(entry.name)
    if (!match || !entry.isFile()) continue
    batch.push(match[1])
    if (batch.length === 8) await flush()
    if (offers.length >= MAX_RELEASES) break
  }
  await flush()
  return offers
}

function buildIndex(source, reviews, local) {
  assert.ok(Array.isArray(reviews) && reviews.length <= 4096)
  const offers = new Map()
  for (const review of reviews) {
    const { piece, version, tools } = review
    checkIdentity(piece, version)
    assert.ok(names(tools) && tools.length && !offers.has(piece))
    const offer = review.bundled === true ? bundledOffer(review) : npmOffer(source, review)
    if (offer) offers.set(piece, offer)
  }
  for (const offer of local) {
    if (!offers.has(offer.item.piece)) offers.set(offer.item.piece, offer)
  }
  for (const { digest, item } of offers.values()) {
    const { revision: _previous, ...details } = item
    item.revision = sha256(JSON.stringify({ digest, item: details }))
  }
  const reviewed = Array.from(offers.values(), ({ item }) => ({
    package: prefix + item.piece,
    version: item.version,
    name: item.name,
    item,
  }))
  const index = indexDirectory(reviewed)
  for (const { package: pkg, version, name, description } of source.byId.values()) {
    const piece = pkg.startsWith(prefix) ? pkg.slice(prefix.length) : pkg
    if (offers.has(piece)) continue
    const item = { piece, version, name, description, available: false, tools: [], fields: [] }
    index.add({ package: pkg, version, name, item })
  }
  return { search: index.search, offers }
}

// Index only after a snapshot or trust policy replacement. The maintained
// directory and the review file can be updated in either order.
export function personalDirectory(directory, path = personalPath, personalDir = privatePath) {
  const privateOffers = onReplacement(personalDir, () => readPrivate(personalDir))
  const empty = []
  const reviews = onReplacement(path, async () => JSON.parse(await readBounded(path, 1024 * 1024)))
  let cache
  return async () => {
    const [source, policy, local] = await Promise.all([
      directory(),
      reviews(),
      privateOffers().catch(() => empty),
    ])
    if (cache?.source !== source || cache.policy !== policy || cache.local !== local) {
      cache = { source, policy, local, index: buildIndex(source, policy, local) }
    }
    return cache.index
  }
}
