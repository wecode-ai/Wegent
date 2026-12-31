import { pendingReadConcurrency } from './pendingReads'
import { projectIssueKey } from '@/domain/pendingProjects'
import { interactionId } from '@/domain/pendingRuntime'
import type { PendingEntry } from '@/domain/pendingWork'
import type { ConversationItem } from '@/types/runtime'
import { runtimeTaskKey } from '@/domain/runtimeTaskLifecycle'
import type { Collaboration } from './collaboration'
import { enrichPendingRuntime } from './pendingProjects'

// A failed transcript initially has a generic placeholder if the account
// archive is still loading. Only replace those placeholders, never live rows.
export function restoreFailedLinks(
  batch: { raw?: PendingEntry[]; rows: PendingEntry[]; taskErrors?: ReadonlyMap<string, unknown> },
  issues?: PendingEntry[]
) {
  if (!batch.raw || !batch.taskErrors?.size || !issues?.length) return false
  const missing = new Set<string>()
  for (const row of batch.rows) {
    const address = row.conversation?.address
    if (
      address &&
      row.cached &&
      batch.taskErrors.has(address.taskId) &&
      row.id === interactionId(address, 'unavailable')
    )
      missing.add(row.id)
  }
  if (!missing.size) return false
  const replaced = new Set<string>()
  const restored = issues.filter(row => {
    if (!row.conversation || !row.cached) return false
    const id = interactionId(row.conversation.address, 'unavailable')
    if (!missing.has(id)) return false
    replaced.add(id)
    return true
  })
  if (!restored.length) return false
  const keep = (row: PendingEntry) => !replaced.has(row.id)
  batch.rows = batch.rows.filter(keep)
  batch.raw = batch.raw.filter(keep).concat(restored)
  return true
}

type Group = {
  input: PendingEntry[]
  rows: PendingEntry[]
  errors: unknown[]
  offset?: number
  controller?: AbortController
}

// Linked questions are executed on the phone but validated by their cloud issue.
export class LinkedPending {
  private groups = new Map<string, Group>()
  readonly conversations = new Map<string, ConversationItem>()
  private published?: PendingEntry[]
  private completed = new Set<Group>()
  private timer?: ReturnType<typeof setTimeout>
  private pending = 0
  private failed = new Map<string, Group>()
  private waiting = new Map<string, () => void>()
  private tasks = new Map<string, Set<string>>()
  constructor(
    private service: Collaboration,
    private publish: () => void
  ) {}

  get empty() {
    return this.groups.size === 0
  }

  get busy() {
    return this.waiting.size > 0 || this.pending > 0 || this.timer != null
  }

  // Most checks only unlock a row. Keep its slot and avoid regrouping every issue.
  snapshot() {
    if (this.published && this.completed.size) {
      const slots: number[] = []
      const rows = this.published.slice()
      for (const group of this.completed) {
        let index = group.offset!
        for (const row of group.rows) {
          slots.push(index)
          rows[index++] = row
        }
      }
      this.completed.clear()
      this.published = rows
      return { rows, errors: [] as unknown[], slots }
    }
    this.completed.clear()
    const rows: PendingEntry[] = []
    const errors: unknown[] = []
    for (const group of this.groups.values()) {
      group.offset = rows.length
      rows.push(...group.rows)
      errors.push(...group.errors)
    }
    this.published = errors.length ? undefined : rows
    return { rows, errors, slots: undefined }
  }

  private cancel() {
    for (const group of this.groups.values()) {
      group.controller?.abort()
      group.controller = undefined
    }
    this.waiting.clear()
    this.failed.clear()
    this.completed.clear()
    this.published = undefined

    this.pending = 0
    clearTimeout(this.timer)
    this.timer = undefined
  }

  pause() {
    this.cancel()
    for (const group of this.groups.values()) {
      group.errors = []
      group.rows = group.rows.map(row => ({ ...row, cached: true, replyTarget: undefined }))
    }
  }

  stop() {
    this.cancel()
    this.groups.clear()
    this.tasks.clear()
    this.conversations.clear()
  }

  update(
    rows: PendingEntry[],
    ready: Promise<void> | undefined,
    online: boolean,
    changed?: Set<string>
  ) {
    const next = new Map<string, PendingEntry[]>()
    if (!changed) this.stop()
    else
      for (const task of changed) {
        for (const key of this.tasks.get(task) ?? []) next.set(key, [])
        this.tasks.delete(task)
      }
    for (const row of rows) {
      if (!row.issue) continue
      const key = projectIssueKey(row.issue)
      let batch = next.get(key)
      if (!batch) next.set(key, (batch = []))
      batch.push(row)
      if (row.conversation) {
        const task = row.conversation.address.taskId
        let keys = this.tasks.get(task)
        if (!keys) this.tasks.set(task, (keys = new Set()))
        keys.add(key)
      }
    }
    for (const [key, input] of next) {
      this.failed.delete(key)
      const old = this.groups.get(key)
      if (old?.controller) {
        old.controller.abort()
        this.pending--
      }
      this.waiting.delete(key)
      for (const row of old?.input ?? []) {
        if (!row.conversation) continue
        if (changed?.has(row.conversation.address.taskId))
          this.conversations.delete(runtimeTaskKey(row.conversation.address))
        else input.push(row)
      }
      if (!input.length) {
        this.groups.delete(key)
        continue
      }
      const group: Group = {
        input,
        rows: input.map(row => ({ ...row, cached: true, replyTarget: undefined })),
        errors: [],
      }
      this.groups.set(key, group)
      this.waiting.set(key, () => void this.check(key, group, ready, online))
    }
    for (const row of rows)
      if (row.conversation)
        this.conversations.set(runtimeTaskKey(row.conversation.address), row.conversation)
    if (!changed || next.size) {
      this.published = undefined
      this.completed.clear()
    }
    this.drain()
    return !changed || next.size > 0
  }

  retryFailed() {
    if (!this.failed.size) return false
    for (const [key, group] of this.failed) {
      group.errors = []
      this.waiting.set(key, () => void this.check(key, group, undefined, true))
    }
    this.failed.clear()
    this.drain()
    return true
  }

  private drain() {
    for (const [key, start] of this.waiting) {
      if (this.pending >= pendingReadConcurrency) break
      this.waiting.delete(key)
      start()
    }
  }

  private async check(
    key: string,
    group: Group,
    ready: Promise<void> | undefined,
    online: boolean
  ) {
    const controller = new AbortController()
    group.controller = controller
    const { signal } = controller
    this.pending++
    try {
      await ready
      if (online && !signal.aborted) {
        const rows = await enrichPendingRuntime(this.service, group.input, signal, e => {
          if (!signal.aborted) group.errors.push(e)
        })
        if (!signal.aborted) group.rows = rows
      }
    } catch (error) {
      if (!signal.aborted) group.errors.push(error)
    } finally {
      if (!signal.aborted) {
        if (
          this.published &&
          !group.errors.length &&
          group.rows.length === group.input.length &&
          group.rows.every((row, i) => row === group.input[i])
        )
          this.completed.add(group)
        else this.published = undefined
        if (group.errors.length) this.failed.set(key, group)
        group.controller = undefined
        this.pending--
        this.drain()
        if (!this.pending) {
          clearTimeout(this.timer)
          this.timer = undefined
          this.publish()
        } else if (!this.timer) {
          this.timer = setTimeout(() => {
            this.timer = undefined
            this.publish()
          }, 50)
        }
      }
    }
  }
}
