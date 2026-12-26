// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createRequire } from 'node:module'
import { policies } from './policies.mjs'

const require = createRequire(import.meta.url)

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

  // Bundles inline their own framework, so instanceof is not portable.
  const matches = Object.values(require(name)).filter(
    value => typeof value?.getAction === 'function' && typeof value.metadata === 'function'
  )
  if (matches.length !== 1 || matches[0].getContextInfo?.().version !== '2') {
    throw new Error('Unsupported piece or context version')
  }
  return matches[0]
}
