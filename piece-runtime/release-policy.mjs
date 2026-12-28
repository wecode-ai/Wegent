// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import assert from 'node:assert/strict'
import { isIP } from 'node:net'

export const MAX_RELEASES = 128
const record = value => !!value && typeof value === 'object' && !Array.isArray(value)
const text = (value, limit) =>
  typeof value === 'string' &&
  value.length <= limit &&
  value.isWellFormed() &&
  !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/.test(value)
const label = value => text(value, 128) && !!value.trim()

export function checkIdentity(piece, version) {
  assert.ok(
    typeof piece === 'string' && /^[a-z0-9][a-z0-9-]{0,76}$/.test(piece),
    'Invalid piece name'
  )
  assert.ok(
    typeof version === 'string' && version.length <= 32 && /^\d+\.\d+\.\d+$/.test(version),
    'Invalid piece version'
  )
}

export function identifier(value) {
  return (
    typeof value === 'string' &&
    /^[a-zA-Z0-9_-]{1,80}$/.test(value) &&
    !['__proto__', 'prototype', 'constructor'].includes(value)
  )
}

export function names(values, limit = 128) {
  return (
    Array.isArray(values) &&
    values.length <= limit &&
    values.every(identifier) &&
    new Set(values).size === values.length
  )
}

export function approvedAction(action) {
  return (
    !!action &&
    !action.deprecated &&
    ['ai', 'both'].includes(action.audience) &&
    action.classification === 'READ' &&
    action.aiMetadata?.idempotent === true
  )
}

const types = {
  SHORT_TEXT: ['string'],
  LONG_TEXT: ['string'],
  NUMBER: ['number', 'integer'],
  CHECKBOX: ['boolean'],
}

export function supportedInput(prop) {
  return Object.hasOwn(types, prop.type)
}

// Credentials are single-line values supplied directly to an action. Neither
// multiline signing keys nor an intermediate token exchange are supported.
export function customAuthIssue(fields) {
  // Service account JSON keys embed a signing key and need an additional
  // token exchange even when the form describes them as a single secret.
  const signingKey = /private[-_ ]?key|service[-_ ]?account[-_ ]?(?:json[-_ ]?)?key/i
  if (fields.some(({ key, label }) => signingKey.test(key) || signingKey.test(label)))
    return 'Private-key authentication is unsupported. Use a direct credential.'
  if (!fields.some(field => field.secret)) return 'No supported secret field'
}

export function inputSchema(action, fields) {
  const required = []
  const properties = {}
  for (const [name, prop] of Object.entries(action.props)) {
    if (prop.required) {
      assert.ok(Object.hasOwn(fields, name), 'Missing required input ' + name)
      required.push(name)
    }
  }
  for (const [name, constraint] of Object.entries(fields)) {
    const prop = action.props[name]
    assert.ok(
      identifier(name) && types[prop?.type]?.includes(constraint.type),
      'Unsupported input ' + name
    )
    properties[name] = { ...constraint, description: prop.displayName }
  }
  return { type: 'object', properties, required, additionalProperties: false }
}

export function annotations(remote) {
  return {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: remote,
  }
}

// A remote string may become a path segment. Never interpret review text as
// a regular expression and never allow path separators, dot segments or escapes.
export function constraint(type, remote) {
  if (type === 'SHORT_TEXT' || type === 'LONG_TEXT') {
    return remote
      ? {
          type: 'string',
          minLength: 1,
          maxLength: 512,
          pattern: '^[.]*[a-zA-Z0-9_-][a-zA-Z0-9_.-]*$',
        }
      : { type: 'string', minLength: 0, maxLength: 16384 }
  }
  if (type === 'NUMBER') return { type: 'number' }
  if (type === 'CHECKBOX') return { type: 'boolean' }
  throw new Error('Unsupported input type')
}

function checkSchema({ type, properties, required, additionalProperties }, remote) {
  assert.ok(type === 'object' && additionalProperties === false && record(properties))
  assert.ok(names(required) && required.every(name => Object.hasOwn(properties, name)))
  assert.ok(names(Object.keys(properties)))
  for (const { description, ...spec } of Object.values(properties)) {
    assert.ok(label(description))
    const prop = { string: 'SHORT_TEXT', number: 'NUMBER', boolean: 'CHECKBOX' }[spec.type]
    assert.deepEqual(spec, constraint(prop, remote), 'Unexpected input constraint')
  }
}

function checkAuth({ fields, credential_fields: credentials, oauth }, auth) {
  assert.ok(names(fields, 16) && Array.isArray(credentials) && fields.length === credentials.length)
  assert.ok(
    credentials.every(
      ({ key, label: text, secret }, i) =>
        key === fields[i] && label(text) && typeof secret === 'boolean'
    )
  )
  assert.ok(oauth === (auth?.type === 'OAUTH2'))
  if (auth === undefined) return assert.ok(fields.length === 0, 'Unexpected credential fields')
  assert.ok(
    record(auth) && Object.keys(auth).length === 1 && credentials.some(field => field.secret)
  )
  if (auth.type === 'CUSTOM_AUTH') {
    const issue = customAuthIssue(credentials)
    return assert.ok(!issue, issue)
  }
  if (auth.type === 'BASIC_AUTH') {
    assert.ok(
      fields.length === 2 &&
        fields[0] === 'username' &&
        fields[1] === 'password' &&
        credentials[1].secret
    )
    return
  }
  assert.ok(
    ['OAUTH2', 'SECRET_TEXT'].includes(auth.type) && fields.length === 1 && fields[0] === 'token'
  )
}

function checkDestination({ host, method, auth }) {
  if (host === undefined) {
    assert.ok(
      method === undefined && auth === undefined,
      'Remote credentials and method require a host'
    )
    return false
  }
  assert.ok(
    typeof host === 'string' &&
      host.length <= 253 &&
      host.includes('.') &&
      host.split('.').every(part => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(part)) &&
      !isIP(host) &&
      new URL('https://' + host).hostname === host,
    'Expected one exact DNS hostname'
  )
  assert.ok(['GET', 'POST'].includes(method), 'Unsupported HTTP method')
  return true
}

export function validateRelease({ bundleSha256, info, policy }) {
  assert.ok(typeof bundleSha256 === 'string' && /^[0-9a-f]{64}$/.test(bundleSha256))
  checkIdentity(info.piece, info.version)
  assert.ok(label(info.name) && text(info.description, 512), 'Invalid piece title or description')
  const remote = checkDestination(policy)
  checkAuth(info, policy.auth)
  assert.ok(Array.isArray(info.tools) && info.tools.length && info.tools.length <= 128)
  const keys = info.tools.map(tool => tool.name)
  assert.ok(names(keys) && record(policy.outputs))
  const selected = new Set(keys)
  assert.ok(
    Object.keys(policy.outputs).every(name => selected.has(name)),
    'Unexpected output selection'
  )
  for (const tool of info.tools) {
    assert.ok(
      label(tool.displayName) && text(tool.description, 2048),
      'Invalid action title or description'
    )
    assert.deepEqual(tool.annotations, annotations(remote), 'Expected a read-only action')
    checkSchema(tool.inputSchema, remote)
    if (remote || Object.hasOwn(policy.outputs, tool.name)) {
      const fields = policy.outputs[tool.name]
      assert.ok(names(fields) && fields.length, 'Select output fields for ' + tool.name)
    }
  }
}

function pointer(value) {
  return (
    typeof value === 'string' &&
    value.length <= 128 &&
    value.startsWith('/') &&
    value.slice(1).split('/').every(identifier)
  )
}

// A change detector may use only a projected output of a reviewed action.
// No npm metadata or client input can grant access or select an event source.
export function toolsWithChanges(tools, changes = {}, outputs) {
  assert.ok(record(changes))
  const selected = new Set(tools.map(tool => tool.name))
  for (const [name, change] of Object.entries(changes)) {
    assert.ok(selected.has(name) && record(change) && pointer(change.path), 'Invalid observation')
    assert.ok(Object.keys(change).every(key => ['path', 'id', 'version'].includes(key)))
    assert.ok(outputs[name]?.includes(change.path.split('/')[1]), 'Unselected observation field')
    if (change.id !== undefined || change.version !== undefined) {
      assert.ok(pointer(change.id) && (change.version === undefined || pointer(change.version)))
    }
  }
  return tools.map(({ name, displayName, description }) => ({
    name,
    ...(displayName ? { title: displayName } : {}),
    description: description ?? '',
    ...(Object.hasOwn(changes, name) ? { change: changes[name] } : {}),
  }))
}

export function releaseSummary(digest, info) {
  const { piece, version, name, description, tools, fields } = info
  return {
    digest,
    piece,
    version,
    name,
    description,
    tool_count: tools.length,
    auth_type: fields.length ? 'bearer' : 'none',
  }
}
