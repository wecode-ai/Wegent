import type { CollaborationIssue } from '../types'
import {
  requireValue,
  IssueConflict,
  IntegrationError,
  type RunReport,
  type ReceiptStatus,
  type Binding,
  type Change,
  type Link,
  type JobTarget,
  type Delivery,
  type Plan,
  type State,
  type SourcePage,
  type Model,
} from './contract'
import { keyText, digest, delivery, eventId, permissions } from './projection'
import { failure } from './report'
import { record, httpRequest } from './definition'
import { type openData, saveDocuments } from './workbench'

export type Phase = 'checking' | 'reading' | 'analyzing' | 'saving' | 'sending'
export type Progress = (phase: Phase) => void
export interface Run {
  target: JobTarget
  binding: Binding
  signal: AbortSignal
  progress: Progress
  data?: Awaited<ReturnType<typeof openData>>
  observed: Map<string, CollaborationIssue>
  grants: ReturnType<typeof permissions>
  pages?: Map<string, SourcePage>
  report: RunReport
  modelCalls?: number
  unconfirmed?: Set<string>
  receiptReads?: Map<string, ReceiptStatus | 'none'>
  modelCache?: Map<string, string>
  model?: Model
  review?: IssueConflict
}
export type Item = Change & {
  result: 'preview' | 'created' | 'updated' | 'unchanged'
  issueId?: string
}
export type Outgoing = {
  event: Delivery
  digest: string
  status: 'preview' | 'ready' | ReceiptStatus
}
export interface Summary {
  items: Item[]
  outgoing: Outgoing[]
  data: Plan['data']
  report: RunReport
  state: State
  proposed?: State
}

function checkIssue(target: JobTarget, issue: CollaborationIssue, id: string) {
  requireValue(
    issue.id === id &&
      String(issue.cloud_project_id) === String(target.project.id) &&
      issue.can_view_detail !== false &&
      !issue.archived_at,
    'permission'
  )
}

function recordId(run: Run, key: string) {
  return digest([run.binding.definition.id, key])
}
async function lookup(run: Run, key: string) {
  const { target, binding, signal } = run
  requireValue(binding.definition.issues, 'permission')
  if (!binding.revision) return null
  const id = recordId(run, key)
  const link = (await target.device.links(binding, [id], signal))[id]
  if (!link) return null
  const result = await target.api.issues.get(link.id, signal, String(target.project.id))
  signal.throwIfAborted()
  checkIssue(target, result, link.id)
  run.observed.set(id, result)
  const { title, description, status, version } = result
  return { id: result.id, title, description, status, version }
}

async function generate(run: Run, params: State) {
  const { target, signal, binding, progress, modelCache } = run
  const { instruction, input } = params
  requireValue(
    binding.definition.model && binding.model && typeof instruction === 'string',
    'permission'
  )
  requireValue(params.cache === undefined || typeof params.cache === 'boolean', 'program')
  // Match a preview call by its position AND input. A second sample in the same run is independent.
  const order = run.modelCalls ?? 0
  run.modelCalls = order + 1
  const key =
    params.cache !== false && modelCache && order < 16
      ? digest([order, binding.model, instruction, input])
      : undefined
  if (key && modelCache?.has(key)) {
    const steps = run.report.steps
    steps[steps.length - 1] += ' (cache)'
    return modelCache.get(key)
  }
  progress('analyzing')
  try {
    const model = (run.model ??= (await target.device.models()).find(
      item => item.id === binding.model
    ))
    requireValue(model, 'model')
    signal.throwIfAborted()
    const result = await model.generate(instruction, input, signal)
    signal.throwIfAborted()
    if (key && modelCache && modelCache.size < 16) modelCache.set(key, result)
    return result
  } catch (error) {
    signal.throwIfAborted()
    if (error instanceof IntegrationError) throw error
    throw new IntegrationError('model')
  }
}

const pageReads = new Set(['inspect', 'text', 'html', 'queryAll', 'waitFor', 'scroll', 'close'])
const siteReads = new Set(['goto', 'get', 'watch', 'response'])
const interactions = new Set(['click', 'fill', 'select'])

async function browserRequest(run: Run, action: string, params: State) {
  const { device } = run.target
  const { id, ...args } = params
  const source = typeof id === 'string' && run.grants.sources.get(id)
  requireValue(source && source.kind === 'browser' && device.openPage, 'permission')
  const { access = 'page' } = source
  requireValue(
    pageReads.has(action) ||
      (access !== 'page' && siteReads.has(action)) ||
      (access === 'interact' && interactions.has(action)),
    'permission',
    source.id
  )
  const pages = (run.pages ??= new Map())
  const page = pages.get(source.id)
  if (action === 'close') {
    await page?.close()
    pages.delete(source.id)
    return null
  }
  run.progress('reading')
  const current = page ?? device.openPage(source, run.signal)
  if (!page) pages.set(source.id, current)
  const result = await current.step({ ...args, action })
  run.signal.throwIfAborted()
  return result
}

const methods = new Set([
  'sources.read',
  'debug.inspect',
  'model.generate',
  'issues.get',
  'actions.status',
  'data.get',
  'data.claim',
])

function stepName(run: Run, method: string, params: State) {
  const id = typeof params.id === 'string' ? params.id : ''
  if (method === 'actions.status') return run.grants.actions.has(id) ? method + '.' + id : method
  if (method === 'sources.read' || method.startsWith('browser.')) {
    const source = run.grants.sources.get(id)
    if (!source) return 'source'
    if (method === 'sources.read') return source.kind + '.' + source.id
    const action = method.slice(8)
    if (pageReads.has(action) || siteReads.has(action) || interactions.has(action))
      return 'browser.' + source.id + '.' + action
    return 'browser'
  }
  return methods.has(method) ? method : 'unknown'
}

/** Show structural diagnostics locally without including records or arbitrary text in a trace. */
function shape(value: unknown, depth = 0): string {
  if (value === null) return 'null'
  if (typeof value !== 'object') return typeof value
  if (Array.isArray(value))
    return (
      '[' + value.length + ']' + (depth < 2 && value.length ? ' ' + shape(value[0], depth + 1) : '')
    )
  const keys: string[] = []
  for (const key in value) {
    if (!Object.hasOwn(value, key)) continue
    if (keys.length === 8) {
      keys.push('…')
      break
    }
    keys.push(
      /^[a-zA-Z_][\w-]{0,30}$/.test(key) && !/token|password|secret|auth|cookie/i.test(key)
        ? key
        : '…'
    )
  }
  return '{' + keys.join(', ') + '}'
}

export async function request(run: Run, method: string, params: unknown): Promise<unknown> {
  run.signal.throwIfAborted()
  requireValue(record(params), 'program')
  const steps = run.report.steps
  const index = steps.push(stepName(run, method, params)) - 1
  try {
    const value = await dispatch(run, method, params)
    if (
      run.report.mode === 'preview' &&
      (method === 'sources.read' || method.startsWith('browser.'))
    )
      steps[index] += ' ' + shape(value)
    if (method === 'actions.status' || method === 'data.claim') steps[index] += ' (' + value + ')'
    if (method === 'data.claim' && !params.detail)
      return value === 'acquired' || value === 'available'
    return value
  } catch (error) {
    const reason = run.signal.aborted ? run.signal.reason : error
    const code =
      reason instanceof Error && reason.name === 'AbortError'
        ? 'canceled'
        : reason instanceof Error && reason.name === 'TimeoutError'
          ? 'timeout'
          : failure(reason).code
    steps[index] += ' !' + code
    throw error
  }
}

async function dispatch(run: Run, method: string, params: State): Promise<unknown> {
  const { target, signal, grants, data } = run
  if (method.startsWith('browser.')) return browserRequest(run, method.slice(8), params)
  if (method === 'debug.inspect') {
    if (run.report.mode !== 'preview') return null
    const { label, value } = params
    requireValue(
      typeof label === 'string' && label.trim() && label.length <= 80 && value !== undefined,
      'arguments'
    )
    const samples = (run.report.samples ??= [])
    requireValue(samples.length < 16 && JSON.stringify(value).length <= 16_384, 'limit')
    samples.push({ label, value })
    return null
  }
  if (method === 'sources.read') {
    const { id, args = {} } = params
    const source = typeof id === 'string' ? grants.sources.get(id) : null
    requireValue(source && source.kind !== 'browser' && record(args), 'permission')
    if (source.kind === 'table') requireValue(!Object.keys(args).length, 'arguments', source.id)
    run.progress('reading')
    if (source.kind === 'http') return target.device.read(httpRequest(source, args), {}, signal)
    return target.device.read(source, args, signal, run.binding)
  }
  if (method === 'model.generate') return generate(run, params)
  keyText(params.key)
  if (method === 'actions.status') {
    const { id } = params
    requireValue(typeof id === 'string', 'permission')
    const url = grants.actions.get(id)
    requireValue(url, 'permission')
    if (!run.binding.revision) return 'none'
    const identity = eventId(target.device.scope, run.binding, url, id, params.key)
    // Reads share one snapshot during evaluation. Applying any action rechecks its digest on disk.
    const reads = (run.receiptReads ??= new Map())
    const cached = reads.get(identity)
    if (cached) return cached
    const status = await target.device.receipt(run.binding, id, params.key, signal)
    reads.set(identity, status)
    if (status === 'pending') markPending(run, identity)
    return status
  }
  if (method === 'issues.get') return lookup(run, params.key)
  if (method === 'data.claim') {
    requireValue(data, 'permission')
    requireValue(params.detail === undefined || typeof params.detail === 'boolean', 'program')
    return data.claim({ ...params, detail: true })
  }
  if (method === 'data.get') {
    const collection = params.collection
    requireValue(
      data && typeof collection === 'string' && grants.collections.has(collection),
      'permission'
    )
    return data.get(collection, params.key)
  }
  requireValue(false, 'permission')
}

function matches(issue: CollaborationIssue, row: Change) {
  return (
    issue.status === row.status &&
    issue.description.trim() === row.description &&
    issue.title.trim() === row.title
  )
}
function content(
  key: string,
  current: Pick<CollaborationIssue, 'title' | 'description' | 'status'>
) {
  return {
    key,
    title: current.title.trim(),
    description: current.description.trim(),
    status: current.status,
  }
}

async function writeIssue(run: Run, row: Change, old: Link | undefined, key: string) {
  const { target, signal, observed } = run
  const { api, project } = target
  const edit = { title: row.title, description: row.description, status: row.status }
  const review = run.review?.proposed.key === row.key ? run.review : undefined
  let id = old?.id ?? review?.current.id
  signal.throwIfAborted()
  if (!id) {
    // The collaboration API can resolve a stable request ID to an earlier device's issue.
    const saved = await api.issues.create(
      project.id,
      { ...edit, requestId: key, notifyAssignee: false },
      signal
    )
    signal.throwIfAborted()
    checkIssue(target, saved, saved.id)
    if (matches(saved, row)) return saved
    id = saved.id
  }
  const current = observed.get(key) ?? (await api.issues.get(id, signal, String(project.id)))
  signal.throwIfAborted()
  checkIssue(target, current, id)
  requireValue(current.can_edit !== false, 'permission')
  if (matches(current, row)) return current
  const existing = digest(content(row.key, current))
  // Explicit review is valid for exactly one proposed value and one observed issue version.
  if (review) {
    requireValue(current.id === review.current.id, 'changed')
    if (
      current.version !== review.current.version ||
      existing !== digest(content(row.key, review.current))
    )
      throw new IssueConflict(current, row)
  } else if (old?.digest !== existing) throw new IssueConflict(current, row)
  return api.issues.update(current.id, { ...edit, version: current.version }, signal)
}

async function reconcile(run: Run, rows: Change[]): Promise<Item[]> {
  const { target, binding, signal } = run
  if (run.review) {
    const expected = run.review.proposed
    const proposed = rows.find(row => row.key === expected.key)
    requireValue(proposed && digest(proposed) === digest(expected), 'changed')
  }
  if (!rows.length) return []
  const keys = rows.map(row => recordId(run, row.key))
  const links = await target.device.links(binding, keys, signal)
  const results: Item[] = []
  const changes: CollaborationIssue[] = []
  let updates: Record<string, Link> = {}
  let committed = 0
  async function flush() {
    if (changes.length === committed || signal.aborted) return
    const batch = updates
    committed = changes.length
    updates = {}
    await target.device.commit(binding, batch, signal)
  }
  try {
    for (const [index, row] of rows.entries()) {
      const key = keys[index]
      const old = links[key]
      const signature = digest(row)
      const seen = run.observed.get(key)
      if (old?.digest === signature && (!seen || matches(seen, row))) {
        results.push({ ...row, issueId: old.id, result: 'unchanged' })
        continue
      }
      const issue = await writeIssue(run, row, old, key)
      signal.throwIfAborted()
      checkIssue(target, issue, old?.id ?? issue.id)
      requireValue(matches(issue, row), 'conflict')
      updates[key] = { id: issue.id, digest: signature }
      changes.push(issue)
      run.report.issues++
      if (changes.length - committed === 32) await flush()
      results.push({
        ...row,
        issueId: issue.id,
        result: old || run.review?.proposed.key === row.key ? 'updated' : 'created',
      })
    }
    return results
  } finally {
    // Keep links for already-applied rows even when a later row requires review.
    try {
      await flush()
    } finally {
      if (changes.length && !signal.aborted) target.changed(changes)
    }
  }
}

export async function outgoing(run: Run, plan: Plan, preview: boolean): Promise<Outgoing[]> {
  const {
    target: { device },
    binding,
    grants,
    signal,
  } = run
  const events = plan.actions.map(action =>
    delivery(device.scope, binding, action, grants.actions.get(action.id)!)
  )
  const checks = events.map(({ eventId, body }) => ({ eventId, digest: digest(body) }))
  const receipts = preview || !events.length ? {} : await device.receipts(binding, checks, signal)
  return events.map((event, i) => ({
    event,
    digest: checks[i].digest,
    status: preview ? 'preview' : (receipts[event.eventId] ?? 'ready'),
  }))
}

function markPending(run: Run, id: string) {
  const pending = (run.unconfirmed ??= new Set())
  pending.add(id)
  run.report.pending = pending.size
  run.report.eventId = id
}

export async function sendAction(
  run: Run,
  action: Outgoing,
  reviewed?: 'pending' | 'ready' | 'decline'
) {
  const { target, binding, signal, report } = run
  const id = action.event.eventId
  report.eventId = id
  run.progress(reviewed === 'decline' ? 'saving' : 'sending')
  try {
    await target.device.deliver(binding, action.event, signal, reviewed)
  } catch (error) {
    if (
      reviewed !== 'decline' &&
      (signal.aborted || (error instanceof IntegrationError && error.code === 'unconfirmed'))
    )
      markPending(run, id)
    throw error
  }
  if (run.unconfirmed?.delete(id)) report.pending = run.unconfirmed.size
  const status = reviewed === 'decline' ? 'declined' : 'sent'
  action.status = status
  report[status]++
  return status
}

export async function applyPlan(
  run: Run,
  plan: Plan,
  state: State,
  preview: boolean
): Promise<Summary> {
  const { grants, signal, progress, report } = run
  if (preview && plan.incomplete) throw new IntegrationError(plan.incomplete)
  const actions = await outgoing(run, plan, preview)
  const summary = { outgoing: actions, data: plan.data, report, state }
  if (preview)
    return {
      ...summary,
      proposed: plan.state,
      items: plan.issues.map(row => ({ ...row, result: 'preview' })),
    }
  progress('saving')
  const batch = run.target.api.issues.batchNotifications
  const items =
    batch && plan.issues.length
      ? await batch(signal, () => reconcile(run, plan.issues))
      : await reconcile(run, plan.issues)
  await saveDocuments(run.data, plan, report)
  let awaitingReceipt = false
  for (const action of actions) {
    if (action.status === 'pending') {
      awaitingReceipt = true
      markPending(run, action.event.eventId)
    }
    if (action.status === 'declined') report.declined++
    if (action.status !== 'ready') continue
    if (!grants.automatic.has(action.event.id)) {
      report.waiting++
      continue
    }
    await sendAction(run, action)
  }
  // A program can observe a lost HTTP reply yet reconcile the business outcome from a ledger.
  const blocked = !!(
    report.waiting ||
    awaitingReceipt ||
    report.declined ||
    run.data?.status.occupied
  )
  report.outcome = blocked ? 'waiting' : 'complete'
  return {
    ...summary,
    items,
    state: blocked ? state : plan.state,
    proposed: blocked ? plan.state : undefined,
  }
}
