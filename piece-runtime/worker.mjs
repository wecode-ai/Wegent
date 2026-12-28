// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { listReleases, readRelease } from './library.mjs'
import { executionPlan, load, loadBundle } from './load.mjs'
import { approvedAction } from './release-policy.mjs'
import { guardTransport } from './transport.mjs'

const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const failure = error => ({ ok: false, error })

function validValue(value, spec) {
  switch (spec.type) {
    case 'string':
      return (
        typeof value === 'string' &&
        value.length >= spec.minLength &&
        value.length <= spec.maxLength &&
        (!spec.pattern || new RegExp(spec.pattern).test(value))
      )
    case 'number':
      return Number.isFinite(value)
    case 'integer':
      return Number.isSafeInteger(value) && value >= spec.minimum && value <= spec.maximum
    case 'boolean':
      return typeof value === 'boolean'
    default:
      return false
  }
}

function validInputs(value, { properties, required }) {
  return (
    record(value) &&
    required.every(field => Object.hasOwn(value, field)) &&
    Object.entries(value).every(
      ([key, input]) => Object.hasOwn(properties, key) && validValue(input, properties[key])
    )
  )
}

function validCredentials(value, fields) {
  return (
    record(value) &&
    fields.length === Object.keys(value).length &&
    fields.every(key => {
      const field = value[key]
      return (
        Object.hasOwn(value, key) &&
        typeof field === 'string' &&
        field.length <= 16_384 &&
        field.trim().length > 0 &&
        !/[\u0000-\u001f\u007f]/.test(field)
      )
    })
  )
}

function resultFor(output, fields) {
  if (!fields) {
    return Number.isFinite(output) || typeof output === 'string' || typeof output === 'boolean'
      ? { ok: true, result: output }
      : failure('upstream_error')
  }
  if (!record(output)) return failure('upstream_error')
  const result = Object.fromEntries(
    fields.filter(field => Object.hasOwn(output, field)).map(field => [field, output[field]])
  )
  return Object.keys(result).length ? { ok: true, result } : failure('upstream_error')
}

function bundledPlan({ piece, name }) {
  const { policy, schemas, version } = executionPlan(piece)
  if (
    typeof name !== 'string' ||
    !Object.hasOwn(policy.actions, name) ||
    !Object.hasOwn(schemas, name)
  )
    return failure('invalid_request')
  return {
    ...policy,
    schema: schemas[name],
    outputs: policy.actions[name].outputs,
    secrets: ['token', 'apiToken'],
    load: () => load(piece, version),
  }
}

function connection(type, fields) {
  switch (type) {
    case 'SECRET_TEXT':
      return { type, secret_text: fields.token }
    case 'OAUTH2':
      return { type, access_token: fields.token, data: {} }
    case 'BASIC_AUTH':
      return { type, username: fields.username, password: fields.password }
    case 'CUSTOM_AUTH':
      return { type, props: { ...fields } }
  }
}

async function releasePlan({ digest, version, name, listing }) {
  const libraries = process.argv.slice(2)
  if (listing) {
    const results = await Promise.allSettled(libraries.map(listReleases))
    const available = results.filter(result => result.status === 'fulfilled')
    if (!available.length) return failure('library_unavailable')
    const unique = new Map()
    for (const { value } of available) {
      for (const item of value) unique.set(item.digest, item)
    }
    // A partial outage must not make an unavailable library look empty.
    if (!unique.size && available.length !== libraries.length) return failure('library_unavailable')
    return { ok: true, result: [...unique.values()] }
  }
  let release
  let unavailable = false
  for (const directory of libraries) {
    try {
      release = await readRelease(directory, digest)
    } catch {
      unavailable = true
    }
    if (release) break
  }
  if (!release) return failure(unavailable ? 'library_unavailable' : 'not_found')
  const { info, policy, bytes } = release
  if (version === undefined && name === undefined) return { ok: true, result: { ...info, digest } }
  const tool = info.tools.find(candidate => candidate.name === name)
  if (version !== info.version || !tool) return failure('not_found')
  return {
    host: policy.host,
    method: policy.method,
    auth: policy.auth && {
      fields: info.fields,
      oauth: info.oauth,
      connection: fields => connection(policy.auth.type, fields),
    },
    schema: tool.inputSchema,
    outputs: Object.hasOwn(policy.outputs, name) ? policy.outputs[name] : undefined,
    secrets: info.credential_fields.filter(field => field.secret).map(field => field.key),
    load: () => loadBundle(bytes),
  }
}

async function execute(plan, { name, arguments: args, auth, bearer }) {
  if ((bearer && !plan.auth?.oauth) || !validCredentials(auth, plan.auth?.fields ?? []))
    return failure('unauthorized')
  if (!validInputs(args, plan.schema)) return failure('invalid_arguments')
  const identity = plan.auth?.connection(auth)
  if (plan.auth && !identity) return failure('unauthorized')
  const host = typeof plan.host === 'function' ? plan.host(auth) : plan.host
  const state = guardTransport(host, plan.method)
  try {
    const module = plan.load()
    const action = module.getAction(name)
    if (!approvedAction(action) || action.name !== name || module.metadata().deprecated)
      return failure('invalid_request')
    // A denied request is terminal, even for SDKs that would retry it internally.
    const result = await Promise.race([
      state.blocked,
      action.run({ auth: identity, propsValue: args }),
    ])
    if (state.denied || state.oversized) throw new Error('Transport rejected response')
    return resultFor(result, plan.outputs)
  } catch (error) {
    if (state.oversized) return failure('result_too_large')
    if (state.status === 401) return failure('unauthorized')
    if (state.status === 403) return failure('forbidden')
    return failure(plan.classifyError?.(error) ?? 'upstream_error')
  }
}

async function main() {
  let size = 0
  const chunks = []
  for await (const chunk of process.stdin) {
    size += chunk.length
    // The request body, credential header and routing envelope are bounded separately.
    if (size > 128 * 1024) return failure('invalid_request')
    chunks.push(chunk)
  }
  const payload = JSON.parse(Buffer.concat(chunks).toString())
  const plan =
    payload.listing || payload.digest !== undefined
      ? await releasePlan(payload).catch(() => failure('library_unavailable'))
      : bundledPlan(payload)
  if (plan.ok !== undefined) return plan
  const response = await execute(plan, payload)
  if (!response.ok) return response
  const json = JSON.stringify(response)
  if (Buffer.byteLength(json) > 524_288) return failure('result_too_large')
  // Never publish a credential echoed by a provider, even in nested selected fields.
  for (const key of plan.secrets) {
    const secret = payload.auth[key]
    if (secret && json.includes(JSON.stringify(secret).slice(1, -1)))
      return failure('upstream_error')
  }
  return json
}

// Only the worker protocol can write to stdout. Suppress package diagnostics
// independently of the result and never propagate stack traces or provider bodies.
const write = process.stdout.write.bind(process.stdout)
process.stdout.write = process.stderr.write = (...args) => {
  const callback = args.at(-1)
  if (typeof callback === 'function') queueMicrotask(callback)
  return true
}
const response = await main().catch(() => failure('invalid_request'))
write(typeof response === 'string' ? response : JSON.stringify(response), () => process.exit(0))
