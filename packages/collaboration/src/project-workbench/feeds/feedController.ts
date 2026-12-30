import { notifyWorkbenchIssue } from '../events'
import { IntegrationError } from '../../project-integrations/contract'
import { createFeedQueue } from './feedQueue'
import type { Observations } from '../../project-integrations/cursor.js'
import type { WorkbenchClient } from '../client'
import {
  readCapture,
  syncProjectFeed,
  type FeedModel,
  type FeedTarget,
  type Outcome,
  type Progress,
} from './deviceFeed'

export interface FeedStatus {
  active: boolean
  watching: boolean
  model?: string
  phase?: Progress | 'parsing' | 'queued'
  failed?: Progress | 'parsing' | 'queued'
  outcome?: Outcome
  checkedAt?: number
}

const sessions = new WeakMap<AbortSignal, Map<string, ReturnType<typeof createController>>>()
const idle: FeedStatus = { active: false, watching: false }
const interval = 120_000
const schedule = createFeedQueue()

function createController(account: AbortSignal, remove: () => void) {
  const observations: Observations = new Map()
  const listeners = new Map<() => void, WorkbenchClient>()
  let status = idle
  let task: AbortController | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  const emit = (value: FeedStatus) => {
    status = value
    for (const listener of listeners.keys()) listener()
  }
  const release = () => {
    if (!listeners.size && !task) remove()
  }
  const stop = () => {
    clearTimeout(timer)
    task?.abort()
    task = undefined
    account.removeEventListener('abort', stop)
    emit({ ...idle, outcome: status.outcome, checkedAt: status.checkedAt })
    release()
  }
  const start = (target: FeedTarget, model: FeedModel, watch: boolean, file?: File) => {
    if (task || account.aborted || (watch && file)) return
    const run = new AbortController()
    task = run
    account.addEventListener('abort', stop, { once: true })
    const progress = (phase: FeedStatus['phase']) => {
      if (task === run)
        emit({
          active: true,
          watching: watch,
          phase,
          model: model.label,
          checkedAt: status.checkedAt,
        })
    }
    const notify = () => {
      for (const client of new Set(listeners.values()))
        notifyWorkbenchIssue(client, '', Date.now(), 'data.changed')
    }
    const tick = async () => {
      const writes = { records: 0 }
      try {
        progress('queued')
        const outcome = await schedule(run.signal, async () => {
          if (file) progress('parsing')
          const capture = file ? await readCapture(file) : undefined
          return syncProjectFeed(target, model, capture, run.signal, progress, observations, writes)
        })
        if (task !== run) return
        if (status.phase === 'saving') notify()
        emit({ active: watch, watching: watch, outcome, checkedAt: Date.now(), model: model.label })
        if (watch && task === run) {
          timer = setTimeout(() => void tick(), interval)
          return
        }
      } catch (error) {
        if (task !== run) return
        if (writes.records) notify()
        const code = error instanceof IntegrationError ? error.code : undefined
        const failed =
          code === 'model'
            ? 'analyzing'
            : code === 'read'
              ? 'reading'
              : (status.phase ?? 'checking')
        emit({ ...idle, failed, checkedAt: status.checkedAt })
      }
      if (task === run) {
        task = undefined
        account.removeEventListener('abort', stop)
        release()
      }
    }
    void tick()
  }
  return {
    read: () => status,
    subscribe(listener: () => void, client: WorkbenchClient) {
      listeners.set(listener, client)
      return () => {
        listeners.delete(listener)
        queueMicrotask(release)
      }
    },
    start,
    stop,
  }
}

// Leave the renderer free to switch projects or unmount the workbench frame.
// Retain a controller only while a view is subscribed or the user has opted in.
export function projectFeed(target: FeedTarget) {
  const { account } = target.device
  const key = target.client.projectId + '/' + target.installation.id
  const existing = sessions.get(account)
  const current = existing?.get(key)
  if (current) return current
  const entries = existing ?? new Map<string, ReturnType<typeof createController>>()
  const controller = createController(account, () => {
    if (entries.get(key) === controller) entries.delete(key)
  })
  entries.set(key, controller)
  sessions.set(account, entries)
  return controller
}
