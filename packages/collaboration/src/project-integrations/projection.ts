import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'
import {
  requireValue,
  type Action,
  type Binding,
  type Delivery,
  type Plan,
  type State,
} from './contract'
import { record, sourceGrant } from './definition'

export function digest(value: unknown) {
  return bytesToHex(sha256(new TextEncoder().encode(JSON.stringify(value))))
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
  const actions = new Map(def.actions?.map(item => [item.id, item.url]))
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
  const issues = entries(raw.issues).map(({ key, title, description, status }) => {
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
    return { key, title: title.trim(), description: description.trim(), status }
  })
  const data = entries(raw.data).map(({ collection, key, revision, value, newerBy }) => {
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
  const outbox = entries(raw.actions).map(({ id, key, body }) => {
    requireValue(typeof id === 'string' && actions.has(id), 'permission')
    keyText(key)
    unique('action', id, key)
    requireValue(body !== undefined, 'invalidOutput')
    return { id, key, body }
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
    ...action,
    integration,
    eventId: eventId(scope, binding, url, action.id, action.key),
  }
}
