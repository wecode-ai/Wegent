// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { approvedAction, identifier, supportedInput } from './release-policy.mjs'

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

export function describe(metadata, module) {
  if (metadata.deprecated) throw new Error('Deprecated piece')
  const auth = [metadata.auth ?? []].flat().map(authChoice)
  const actions = []
  for (const key of Object.keys(metadata.actions)) {
    if (!identifier(key)) continue
    const action = module ? module.getAction(key) : metadata.actions[key]
    if (
      !approvedAction(action) ||
      action.name !== key ||
      (module && typeof action.run !== 'function')
    )
      continue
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
  return { name: metadata.displayName, description: metadata.description ?? '', auth, actions }
}
