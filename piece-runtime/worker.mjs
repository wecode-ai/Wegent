// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { executionPlan, load } from './load.mjs'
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
        new RegExp(spec.pattern).test(value)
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
  if (fields && !record(output)) return failure('upstream_error')
  const result = fields
    ? Object.fromEntries(
        fields.filter(field => Object.hasOwn(output, field)).map(field => [field, output[field]])
      )
    : output
  if (fields ? !Object.keys(result).length : !Number.isFinite(result))
    return failure('upstream_error')
  return { ok: true, result }
}

async function execute({ piece, name, arguments: args, auth }) {
  const { policy, schemas, version } = executionPlan(piece)
  if (
    typeof name !== 'string' ||
    !Object.hasOwn(policy.actions, name) ||
    !Object.hasOwn(schemas, name)
  )
    return failure('invalid_request')
  if (!validInputs(args, schemas[name])) return failure('invalid_arguments')
  if (!validCredentials(auth, policy.auth?.fields ?? [])) return failure('unauthorized')
  const connection = policy.auth?.connection(auth)
  if (policy.auth && !connection) return failure('unauthorized')
  const host = typeof policy.host === 'function' ? policy.host(auth) : policy.host
  const state = guardTransport(host, policy.method)
  try {
    const module = load(piece, version)
    const action = module.getAction(name)
    const result = await action.run({ auth: connection, propsValue: args })
    return resultFor(result, policy.actions[name].outputs)
  } catch (error) {
    if (state.oversized) return failure('result_too_large')
    if (state.status === 401) return failure('unauthorized')
    if (state.status === 403) return failure('forbidden')
    return failure(policy.classifyError?.(error) ?? 'upstream_error')
  }
}

async function main() {
  let size = 0
  const chunks = []
  for await (const chunk of process.stdin) {
    size += chunk.length
    if (size > 65_536) return failure('invalid_request')
    chunks.push(chunk)
  }
  const payload = JSON.parse(Buffer.concat(chunks).toString())
  const response = await execute(payload)
  if (!response.ok) return response
  const json = JSON.stringify(response)
  if (Buffer.byteLength(json) > 524_288) return failure('result_too_large')
  // Never publish a credential echoed by a provider, even in selected fields.
  for (const key of ['token', 'apiToken']) {
    const secret = payload.auth[key]
    if (secret && json.includes(JSON.stringify(secret).slice(1, -1)))
      return failure('upstream_error')
  }
  return json
}

// Each process accepts exactly one invocation. Never propagate package logs,
// stack traces or response bodies in errors.
for (const key of ['debug', 'info', 'log', 'warn', 'error']) console[key] = () => {}
const response = await main().catch(() => failure('invalid_request'))
process.stdout.write(typeof response === 'string' ? response : JSON.stringify(response))
