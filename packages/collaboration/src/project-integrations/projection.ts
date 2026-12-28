import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import { isTagNameTooLong, MAX_TAGS_PER_ITEM } from '../tagging'
import {
  requireValue,
  type Action,
  type Binding,
  type Delivery,
  type Plan,
  type State,
} from './contract'
import { actionTargets, postBody, postSettings } from './browserPost'
import { record, sourceGrant } from './definition'

export function digest(value: unknown) {
  return digestBytes(new TextEncoder().encode(JSON.stringify(value)))
}
function digestBytes(bytes: Uint8Array) {
  return bytesToHex(sha256(bytes))
}

export function keyText(value: unknown): asserts value is string {
  requireValue(
    typeof value === 'string' &&
      value.trim() &&
      value.length <= 256 &&
      !/[\u0000-\u001f]/.test(value),
    'invalidOutput'
  )
}
function entries(value: unknown): State[] {
  if (value === undefined) return []
  requireValue(Array.isArray(value) && value.every(record), 'invalidOutput')
  return value
}
export function permissions(binding: Binding) {
  const { definition: def } = binding
  const sources = new Map(def.sources?.map(item => [item.id, sourceGrant(item)]))
  const collections = new Set(def.collections)
  const actions = actionTargets(def, sources)
  for (const key of postSettings(def)) {
    const value = binding.postValues?.[key]
    requireValue(typeof value === 'string' && value.trim() && value.length <= 256, 'permission')
  }
  const automatic = new Set(binding.automatic)
  requireValue(!def.model || binding.model, 'model')
  requireValue(!collections.size || binding.installation, 'workbench')
  for (const id of automatic) requireValue(actions.has(id), 'permission')
  for (const item of def.actions ?? [])
    requireValue(item.review !== 'required' || !automatic.has(item.id), 'permission')
  return { sources, collections, actions, automatic }
}

export function validatePlan(
  raw: unknown,
  binding: Binding,
  statuses: Set<string>,
  state: State,
  { collections, actions } = permissions(binding)
): Plan {
  requireValue(
    record(raw) &&
      Object.keys(raw).every(key =>
        ['data', 'actions', 'state', 'issues', 'incomplete'].includes(key)
      ),
    'invalidOutput'
  )
  const seen = new Set<string>()
  function unique(...keys: string[]) {
    const id = JSON.stringify(keys)
    requireValue(!seen.has(id), 'invalidOutput')
    seen.add(id)
  }
  const issues = entries(raw.issues).map(({ key, title, description, status, createTags }) => {
    requireValue(binding.definition.issues, 'permission')
    keyText(key)
    unique('issue', key)
    requireValue(
      typeof title === 'string' &&
        title.trim() &&
        typeof description === 'string' &&
        typeof status === 'string' &&
        statuses.has(status),
      'invalidOutput'
    )
    const change = { key, title: title.trim(), description: description.trim(), status }
    if (createTags === undefined) return change
    requireValue(
      Array.isArray(createTags) && createTags.length <= MAX_TAGS_PER_ITEM,
      'invalidOutput'
    )
    const tags = createTags.map(tag => {
      keyText(tag)
      requireValue(!isTagNameTooLong(tag), 'invalidOutput')
      return tag.trim()
    })
    requireValue(new Set(tags).size === tags.length, 'invalidOutput')
    return { ...change, createTags: tags }
  })
  const data = entries(raw.data).map(({ collection, key, revision, value, newerBy, issueKey }) => {
    requireValue(typeof collection === 'string' && collections.has(collection), 'permission')
    keyText(key)
    unique('data', collection, key)
    requireValue(
      typeof revision === 'number' &&
        Number.isSafeInteger(revision) &&
        revision >= 0 &&
        value !== undefined,
      'invalidOutput'
    )
    if (issueKey !== undefined) {
      keyText(issueKey)
      requireValue(
        newerBy === undefined &&
          record(value) &&
          !Object.hasOwn(value, 'issueId') &&
          seen.has(JSON.stringify(['issue', issueKey])),
        'invalidOutput'
      )
      return { collection, key, revision, value, issueKey }
    }
    if (newerBy !== undefined) {
      keyText(newerBy)
      requireValue(record(value) && Object.hasOwn(value, newerBy), 'invalidOutput')
      const order = value[newerBy]
      if (typeof order === 'string') keyText(order)
      else requireValue(Number.isSafeInteger(order), 'invalidOutput')
      return { collection, key, revision, value, newerBy }
    }
    return { collection, key, revision, value }
  })
  let postBytes = 0
  const outbox = entries(raw.actions).map(({ id, key, body }) => {
    requireValue(typeof id === 'string' && actions.has(id), 'permission')
    keyText(key)
    unique('action', id, key)
    requireValue(body !== undefined, 'invalidOutput')
    const post = actions.get(id)?.post
    if (!post) return { id, key, body }
    const resolved = postBody(post, body, binding)
    const bytes = new TextEncoder().encode(JSON.stringify(resolved))
    postBytes += bytes.length
    requireValue(bytes.length <= 65536 && postBytes <= 2 * 1024 * 1024, 'limit')
    return { id, key, body: resolved, bodyDigest: digestBytes(bytes) }
  })
  if (raw.incomplete !== undefined) {
    // Only explicitly ordered snapshots may outlive an incomplete read. Never
    // write an ordinary edit, create an Issue, dispatch an action or advance state.
    requireValue(
      (raw.incomplete === 'read' || raw.incomplete === 'model') &&
        raw.state === undefined &&
        !issues.length &&
        !outbox.length &&
        data.every(change => change.newerBy !== undefined),
      'invalidOutput'
    )
    return { issues, data, actions: outbox, state, incomplete: raw.incomplete }
  }
  const next = raw.state === undefined ? state : raw.state
  if (next === state) return { issues, data, actions: outbox, state }
  requireValue(record(next), 'invalidOutput')
  const serialized = JSON.stringify(next)
  requireValue(serialized.length <= 512 * 1024, 'invalidOutput')
  return {
    issues,
    data,
    actions: outbox,
    state: serialized === JSON.stringify(state) ? state : next,
  }
}
export function eventId(scope: string, binding: Binding, url: string, id: string, key: string) {
  return digest([scope, binding.definition.id, url, id, key])
}

export function delivery(scope: string, binding: Binding, action: Action, url: string): Delivery {
  const integration = binding.definition.id
  return {
    id: action.id,
    key: action.key,
    body: action.body,
    integration,
    eventId: eventId(scope, binding, url, action.id, action.key),
  }
}
