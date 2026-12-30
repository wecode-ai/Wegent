// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { mkdirSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { load } from './load.mjs'
import { policies } from './policies.mjs'
import { annotations, approvedAction, inputSchema } from './release-policy.mjs'

const { dependencies } = createRequire(import.meta.url)('./package.json')

function compile(piece, policy) {
  const version = dependencies['@activepieces/piece-' + piece]
  const module = load(piece, version)
  const metadata = module.metadata()
  assert.equal(!!metadata.auth, !!policy.auth, 'Unexpected piece authentication')
  const tools = Object.entries(policy.actions).map(([name, definition]) => {
    const action = module.getAction(name)
    assert.ok(!metadata.deprecated && approvedAction(action), 'Unavailable action ' + name)
    return {
      name,
      description: action.description,
      inputSchema: inputSchema(action, definition.inputs),
      annotations: annotations(!!policy.host),
    }
  })
  return {
    info: { version, fields: policy.auth?.fields ?? [], oauth: policy.auth?.oauth ?? false },
    tools,
  }
}

// The HTTP service owns the full discovery catalog. A worker reads only
// its selected package's version and schemas, indexed at build time.
const catalog = {}
const output = new URL('./dist/', import.meta.url)
mkdirSync(output, { recursive: true })
for (const [piece, createPolicy] of Object.entries(policies)) {
  assert.match(piece, /^[a-z0-9-]+$/)
  const entry = compile(piece, createPolicy())
  catalog[piece] = entry
  const schemas = Object.fromEntries(entry.tools.map(tool => [tool.name, tool.inputSchema]))
  writeFileSync(
    new URL(piece + '.json', output),
    JSON.stringify({ version: entry.info.version, schemas })
  )
}
writeFileSync(new URL('./catalog.json', import.meta.url), JSON.stringify(catalog))
