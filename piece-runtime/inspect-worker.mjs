// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { readFileSync } from 'node:fs'
import { loadBundle } from './load.mjs'
import { approvedAction, identifier, supportedInput } from './release-policy.mjs'
import { guardTransport } from './transport.mjs'

// Export only display metadata and primitive types. Never forward functions,
// defaults, authorization endpoints or other provider configuration.
function properties(props) {
  return Object.fromEntries(
    Object.entries(props).map(([key, prop]) => [
      key,
      { type: prop.type, displayName: prop.displayName, required: prop.required },
    ])
  )
}

function authChoice({ type, displayName, props = {}, username, password }) {
  return {
    type,
    displayName,
    props: properties(props),
    username: username?.displayName,
    password: password?.displayName,
  }
}

function describe(module) {
  const metadata = module.metadata()
  if (metadata.deprecated) throw new Error('Deprecated piece')
  const auth = [metadata.auth ?? []].flat().map(authChoice)
  const actions = []
  for (const key of Object.keys(metadata.actions)) {
    if (!identifier(key)) continue
    const action = module.getAction(key)
    if (!approvedAction(action) || action.name !== key || typeof action.run !== 'function') continue
    const { name, displayName, description, props, requireAuth, outputSchema } = action
    if (Object.values(props).some(prop => prop.required && !supportedInput(prop))) continue
    actions.push({
      name,
      displayName,
      description,
      requireAuth: auth.length > 0 && requireAuth !== false,
      props: properties(props),
      outputs: outputSchema?.fields?.map(field => field.key).filter(identifier),
    })
  }
  return { name: metadata.displayName, description: metadata.description, auth, actions }
}

// The short-lived inspector receives only the exact bytes being reviewed.
const write = process.stdout.write.bind(process.stdout)
process.stdout.write = () => true
const transport = guardTransport()
const metadata = describe(loadBundle(readFileSync(0)))
if (transport.denied) throw new Error('Unexpected request during inspection')
write(JSON.stringify(metadata), () => process.exit(0))
