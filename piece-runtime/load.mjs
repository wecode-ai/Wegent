// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createRequire, isBuiltin } from 'node:module'
import { compileFunction } from 'node:vm'
import { policies } from './policies.mjs'

const require = createRequire(import.meta.url)
export const MAX_BUNDLE_BYTES = 8 * 1024 * 1024
export const MAX_MANIFEST_BYTES = 128 * 1024

export class UnsupportedBundleError extends Error {
  code = 'unsupported_bundle'
}

function checkPiece(piece) {
  if (typeof piece !== 'string' || !Object.hasOwn(policies, piece))
    throw new Error('Unregistered piece')
}

export function executionPlan(piece) {
  checkPiece(piece)
  const { version, schemas } = require('./dist/' + piece + '.json')
  return { version, schemas, policy: policies[piece]() }
}

export function load(piece, expectedVersion) {
  checkPiece(piece)
  const name = '@activepieces/piece-' + piece
  const { version } = require(name + '/package.json')
  if (expectedVersion !== version) throw new Error('Unexpected piece version')
  return findPiece(require(name))
}

function builtinOnly(id) {
  if (!isBuiltin(id)) throw new UnsupportedBundleError('Expected a self-contained CommonJS bundle')
  return require(id)
}

// For reviewed bundles only. Compile the exact bytes checked by the caller,
// without resolving a package path or reopening a potentially replaced file.
export function loadBundle(bytes) {
  if (!Buffer.isBuffer(bytes) || !bytes.length || bytes.length > MAX_BUNDLE_BYTES)
    throw new Error('Invalid bundle size')
  const module = { exports: {} }
  const evaluate = compileFunction(bytes.toString('utf8'), [
    'exports',
    'require',
    'module',
    '__filename',
    '__dirname',
  ])
  evaluate.call(module.exports, module.exports, builtinOnly, module, '/piece/index.js', '/piece')
  return findPiece(module.exports)
}

function findPiece(exports) {
  // Bundles inline their own framework, so instanceof is not portable.
  const matches = Object.values(exports).filter(
    value => typeof value?.getAction === 'function' && typeof value.metadata === 'function'
  )
  if (matches.length !== 1 || matches[0].getContextInfo?.().version !== '2') {
    throw new UnsupportedBundleError('Unsupported piece or context version')
  }
  return matches[0]
}
