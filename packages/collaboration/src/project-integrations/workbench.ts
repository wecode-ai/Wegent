import { negotiateCapabilities } from '../project-workbench/protocol'
import type { Installation } from '../project-workbench/client'
import {
  IntegrationError,
  requireValue,
  type JobTarget,
  type Binding,
  type DocumentChange,
  type Plan,
  type RunReport,
} from './contract'
import { record } from './definition'
import { digest, keyText } from './projection'
import { projectCursor, revisionConflict, type DataCall, type Observations } from './cursor.js'

function allowed(item: Installation) {
  return (
    item.enabled &&
    !item.archived &&
    item.release.granted &&
    item.approved.includes('data.read') &&
    item.approved.includes('data.write')
  )
}
export interface WorkbenchPage {
  items: Pick<Installation, 'id' | 'name' | 'revision'>[]
  cursor?: string
}

export async function availableWorkbenches(
  target: JobTarget,
  signal: AbortSignal,
  cursor?: string
): Promise<WorkbenchPage> {
  const client = target.device.workbench
  if (!client) return { items: [] }
  // summary=1 without an installation id only reads the project's default view.
  const page = await client.read(
    cursor ? { installedOnly: '1', cursor } : { installedOnly: '1' },
    signal
  )
  if (!page.canManage || page.disabled) return { items: [] }
  return {
    items: page.installations
      .filter(allowed)
      .map(({ id, name, revision }) => ({ id, name, revision })),
    cursor: page.nextCursor ?? undefined,
  }
}

export async function openData(
  target: JobTarget,
  binding: Binding,
  signal: AbortSignal,
  observations: Observations,
  preview: boolean
) {
  if (!binding.definition.collections?.length) return
  const client = target.device.workbench
  const ref = binding.installation
  requireValue(client && ref, 'workbench')
  const summary = await client.read({ summary: '1', installationId: ref.id }, signal)
  const item = summary.installations[0]
  requireValue(
    summary.canManage &&
      !summary.disabled &&
      item?.id === ref.id &&
      item.revision === ref.revision &&
      allowed(item),
    'workbench'
  )
  const session = await client.launch(ref.id, signal, undefined, true)
  const { context, sessionId } = session
  const close = () =>
    client.call(sessionId, 'session.close', {}, AbortSignal.timeout(4000)).catch(() => undefined)
  const caps = negotiateCapabilities(item.release.manifest, item.approved, [], context.capabilities)
  if (
    !caps?.includes('data.read') ||
    !caps.includes('data.write') ||
    context.user.id !== target.device.userId ||
    !['Owner', 'Maintainer'].includes(context.user.role) ||
    context.installationId !== ref.id ||
    context.project.id !== String(target.project.id) ||
    context.version !== item.release.version
  ) {
    await close()
    requireValue(false, 'permission')
  }
  const call: DataCall = (method, params) => {
    signal.throwIfAborted()
    return client.call(sessionId, method, params, signal)
  }
  const data = sessionData(call, new Set(binding.definition.collections), observations, preview)
  return {
    ...data,
    close: async () => {
      if (!signal.aborted && !target.device.account.aborted)
        await data.finish(false).catch(() => undefined)
      await close()
    },
  }
}

function advances(current: unknown, change: DocumentChange) {
  const { newerBy, value } = change
  if (!newerBy || !current) return true
  requireValue(record(current) && record(current.value) && record(value), 'conflict')
  const before = current.value[newerBy]
  const next = value[newerBy]
  if (typeof before === 'string' && typeof next === 'string') return before < next
  requireValue(
    typeof before === 'number' && Number.isSafeInteger(before) && typeof next === 'number',
    'conflict'
  )
  return before < next
}

export async function saveDocuments(
  session: Pick<ReturnType<typeof sessionData>, 'put' | 'separateSnapshot'> | undefined,
  plan: Pick<Plan, 'data' | 'incomplete'>,
  report?: Pick<RunReport, 'records'>,
  issues: readonly { key: string; issueId?: string }[] = []
) {
  // A claim checks its output's existence on the next attempt. A partial
  // snapshot there would suppress the retry, even with a failed cursor.
  if (plan.incomplete && session)
    for (const change of plan.data) requireValue(session.separateSnapshot(change), 'invalidOutput')
  let ids: Map<string, string | undefined> | undefined
  for (const change of plan.data) {
    requireValue(session, 'permission')
    let document = change
    if (change.issueKey !== undefined) {
      ids ??= new Map(issues.map(item => [item.key, item.issueId]))
      const issueId = ids.get(change.issueKey)
      requireValue(issueId && record(change.value), 'invalidOutput')
      document = { ...change, value: { ...change.value, issueId } }
    }
    if ((await session.put(document)) && report) report.records++
  }
  // The caller releases claims as failed and keeps the previous checkpoint.
  if (plan.incomplete) throw new IntegrationError(plan.incomplete)
}

export function sessionData(
  call: DataCall,
  collections: Set<string>,
  observations: Observations,
  preview = false
) {
  const claims = new Map<
    string,
    { cursor: ReturnType<typeof projectCursor>; signature: string; target: string }
  >()
  const outputs = new Set<string>()
  const cache = new Map<string, unknown>()
  const identity = (collection: string, key: string) => JSON.stringify([collection, key])
  function check(collection: unknown, key: unknown) {
    requireValue(typeof collection === 'string' && collections.has(collection), 'permission')
    keyText(key)
    return { collection, key }
  }
  async function get(collection: unknown, key: unknown) {
    const point = check(collection, key)
    const id = identity(point.collection, point.key)
    if (!cache.has(id)) {
      const result = await call('data.get', { scope: 'project', ...point })
      cache.set(id, result)
    }
    return cache.get(id)
  }
  function separateSnapshot(change: DocumentChange) {
    const id = identity(change.collection, change.key)
    return !claims.has(id) && !outputs.has(id)
  }
  async function put(change: DocumentChange) {
    const id = identity(change.collection, change.key)
    requireValue(!preview && !claims.has(id), 'permission')
    const { collection, key, value, newerBy } = change
    let current = await get(collection, key)
    let revision = change.revision
    if (!newerBy && record(current) && digest(current.value) === digest(value)) return false
    for (let attempt = 0; ; attempt++) {
      if (!advances(current, change)) return false
      requireValue((record(current) ? current.revision : 0) === revision, 'conflict')
      try {
        const saved = await call('data.put', { scope: 'project', collection, key, revision, value })
        cache.set(id, saved)
        return true
      } catch (error) {
        // Only opt-in, complete snapshots can be reconciled once against a concurrent
        // writer. An ordinary optimistic edit must never be replayed on a new revision.
        if (!newerBy || attempt !== 0 || !revisionConflict(error)) throw error
        cache.delete(id)
        current = await get(collection, key)
        requireValue(record(current) && typeof current.revision === 'number', 'conflict')
        revision = current.revision
      }
    }
  }
  const status = { occupied: false, seen: false, claimed: false }
  async function claim({ collection, key, signature, output, detail }: Record<string, unknown>) {
    const point = check(collection, key)
    requireValue(detail === undefined || typeof detail === 'boolean', 'program')
    keyText(signature)
    requireValue(record(output), 'program')
    const destination = check(output.collection, output.key)
    const id = identity(point.collection, point.key)
    const target = identity(destination.collection, destination.key)
    requireValue(!claims.has(id) && id !== target, 'program')
    const cursor = projectCursor(call, point, observations, !preview)
    claims.set(id, { cursor, signature, target })
    outputs.add(target)
    const seen = await cursor.has(signature, destination)
    status.occupied ||= cursor.occupied
    status.seen ||= seen
    status.claimed ||= !seen
    if (!seen) cache.set(target, null)
    return detail ? cursor.result : !seen
  }
  async function finish(success: boolean, write?: DataCall) {
    for (const { cursor, signature, target } of claims.values()) {
      if (!cursor.acquired) continue
      // Acquiring a claim initializes its absent target to null. Only a confirmed
      // write can populate that cache entry. A failure never advances the signature.
      const outcome = !success ? 'failed' : cache.get(target) ? 'written' : 'empty'
      await cursor.finish(success ? signature : undefined, write, outcome)
    }
  }
  return { claim, get, put, finish, status, separateSnapshot }
}
