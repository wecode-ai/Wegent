import { defineIntegration } from '../../../smart-app-sdk/integration.js'
import { projectStatusIds } from '../projectStatuses'
import { createFeedQueue } from '../project-workbench/feeds/feedQueue'
import {
  requireValue,
  IntegrationError,
  canManageSources,
  type Binding,
  type State,
  type Plan,
  type RunMode,
  type RunReport,
  type ReviewedDelivery,
  type IssueConflict,
  type JobTarget,
} from './contract'
import { newReport, recordFailure } from './report'
import { definition } from './definition'
import {
  applyPlan,
  outgoing,
  request,
  sendAction,
  type Progress,
  type Run,
  type Summary,
} from './effects'
import { digest, permissions, validatePlan } from './projection'
import { execute } from './sandbox'
import { openData } from './workbench'
import type { Observations } from './cursor.js'

const queue = createFeedQueue()

async function authorize(target: JobTarget, signal: AbortSignal) {
  signal.throwIfAborted()
  const project = await target.api.projects.get(target.project.id, signal).catch(error => {
    if (error instanceof Error && error.name === 'TimeoutError' && !signal.aborted)
      throw new IntegrationError('offline')
    throw error
  })
  signal.throwIfAborted()
  requireValue(
    canManageSources(project) &&
      String(project.id) === String(target.project.id) &&
      project.project_store === target.project.project_store &&
      (target.project.status === undefined || project.status === target.project.status),
    'permission'
  )
  // Recovery starts with just the project address. Pin its first authorized status
  // for the entire watch, including the recheck immediately before any writes.
  if (target.project.status === undefined)
    target.project = { ...target.project, status: project.status }
  return { id: String(project.id), name: project.name, statuses: projectStatusIds(project) }
}

export interface Options {
  preview?: boolean
  confirm?: ReviewedDelivery
  review?: IssueConflict
  progress?: Progress
  modelCache?: Map<string, string>
  observations?: Observations
  record?: (report: RunReport) => void
}

async function readProgram(run: Run, input: import('./isolate').Input) {
  const { target, binding, signal } = run
  const def = binding.definition
  if (typeof def.program !== 'string') {
    run.report.steps.push('http.' + def.id)
    return target.device.read({ id: def.id, kind: 'http', url: def.program.url }, {}, signal)
  }
  const reads = new AbortController()
  const reading = { ...run, signal: AbortSignal.any([signal, reads.signal]) }
  try {
    // Keep user source on its original lines. The optional SDK is a standalone function.
    const program = def.sdk
      ? '(() => { const fn = (' +
        def.program +
        '\n)\nreturn (' +
        defineIntegration.toString() +
        ')(fn) })()'
      : def.program
    return await (target.device.execute ?? execute)(
      program,
      input,
      (method, params) => request(method === 'sources.read' ? reading : run, method, params),
      signal
    )
  } finally {
    reads.abort()
    if (run.pages?.size) await Promise.all(Array.from(run.pages.values(), page => page.close()))
  }
}

function mode({ preview, review, confirm }: Options): RunMode {
  if (preview) return 'preview'
  if (review) return 'review'
  if (!confirm) return 'sync'
  if (confirm.decline) return 'decline'
  return confirm.status === 'pending' ? 'retry' : 'confirm'
}

async function decide(
  run: Run,
  plan: Plan,
  state: State,
  decision: ReviewedDelivery
): Promise<Summary> {
  const { event: expected, status, decline } = decision
  const { report } = run
  requireValue(!decline || status === 'ready', 'changed')
  const selected = plan.actions.find(item => item.id === expected.id && item.key === expected.key)
  requireValue(selected, 'changed')
  const actions = await outgoing(run, { ...plan, actions: [selected] }, false)
  const [current] = actions
  requireValue(
    current && current.status === status && digest(current.event) === digest(expected),
    'changed'
  )
  report.outcome = await sendAction(run, current, decline ? 'decline' : status)
  // A decision applies to a single event. Only a complete synchronization can advance the cursor.
  return { outgoing: actions, items: [], data: [], report, state }
}

async function evaluatePlan(
  run: Run,
  options: Options,
  project: Awaited<ReturnType<typeof authorize>>,
  state: State
) {
  const { target, binding, signal, progress, report } = run
  progress('reading')
  run.data = await openData(
    target,
    binding,
    signal,
    options.observations ?? new Map(),
    !!options.preview || !!options.confirm
  )
  try {
    const output = await readProgram(run, {
      project: {
        ...project,
        model: !!binding.definition.model,
        modelLabel: binding.modelLabel,
        now: report.at,
      },
      run: { mode: report.mode, revision: binding.revision },
      state,
    })
    signal.throwIfAborted()
    const plan = validatePlan(output, binding, new Set(project.statuses), state, run.grants)
    if (!options.preview) {
      await authorize(target, signal)
      if (options.confirm) return await decide(run, plan, state, options.confirm)
    }
    const summary = await applyPlan(run, plan, state, !!options.preview)
    if (!options.preview) await run.data?.finish(report.outcome === 'complete')
    return summary
  } finally {
    await run.data?.close()
  }
}

async function runProgram(run: Run, options: Options): Promise<Summary> {
  const { target, binding, signal, report } = run
  const { device } = target
  const begin = options.preview
    ? undefined
    : { at: report.at, mode: report.mode, outcome: report.outcome }
  const { state } = binding.revision
    ? await device.checkpoint(binding, signal, begin)
    : { state: {} }
  if (begin) options.record?.(report)
  try {
    // Record preflight failures on the device too. Never hand state to the
    // program or open a project session before authorization succeeds.
    const project = await authorize(target, signal)
    const result = await evaluatePlan(run, options, project, state)
    signal.throwIfAborted()
    if (options.preview) return result
    await device.finish(binding, signal, report, result.state === state ? undefined : result.state)
    options.record?.(report)
    return result
  } catch (error) {
    const reason = signal.aborted ? signal.reason : error
    recordFailure(report, reason)
    options.record?.(report)
    if (!options.preview && !device.account.aborted) {
      const audit = AbortSignal.any([device.account, AbortSignal.timeout(3000)])
      // An interrupted header remains visible if completion cannot be recorded.
      await device.finish(binding, audit, report).catch(() => undefined)
    }
    throw reason
  }
}

export function synchronize(
  target: JobTarget,
  binding: Binding,
  cancel: AbortSignal,
  options: Options = {}
): Promise<Summary> {
  const def = definition(binding.definition)
  const grants = permissions(binding)
  requireValue(binding.revision || options.preview, 'changed')
  const signal = AbortSignal.any([cancel, target.device.account])
  if (target.device.remote) {
    requireValue(options.preview, 'permission')
    return import('./remote').then(({ remotePreview }) =>
      remotePreview(target.device, binding, signal, options)
    )
  }
  const progress = options.progress ?? (() => {})
  progress('checking')
  return target.device.exclusive(def.id, signal, () =>
    queue(signal, () =>
      runProgram(
        {
          target,
          binding,
          // Queue time is independent of the execution budget.
          signal: AbortSignal.any([signal, AbortSignal.timeout(120000)]),
          progress,
          grants,
          report: newReport(mode(options)),
          modelCache: options.modelCache,
          review: options.review,
          observed: new Map(),
        },
        options
      )
    )
  )
}
