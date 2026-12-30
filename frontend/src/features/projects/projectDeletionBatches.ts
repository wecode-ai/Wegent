// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { ApiError } from '@/apis/client'
import type { taskApis } from '@/apis/tasks'

const BATCH_SIZE = 10
export const MAX_DELETION_PASSES = 3
const BATCH_INTERVAL_MS = 50
const RETRY_BATCH_INTERVAL_MS = 1_000
const PROGRESS_REFRESH_MS = 5_000
const MAX_RETRY_DELAY_MS = 30_000
const MAX_STATUS_CHECK_IDS = 50
const FINAL_STATUS_CHECK_MS = 10_000
const MAX_FAILED_REQUEST_GAP_MS = 5_000
const REJECTED_REQUEST_STATUSES = new Set([400, 401, 403, 404, 405, 410, 413, 415, 422])

type BatchResult = Awaited<ReturnType<typeof taskApis.bulkDeleteProjectTasks>>

export interface ProjectDeletionProgress {
  total: number
  deleted: number
  remaining: number
  batchSize: number
  retrying: number
  retainedChat: number
  unconfirmed: number
}

function waitForBatch(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer)
      signal.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    signal.addEventListener('abort', finish, { once: true })
  })
}

function waitForStatusCheck(check: Promise<void>, stop: AbortSignal): Promise<void> {
  if (stop.aborted) return Promise.resolve()
  return new Promise(resolve => {
    const finish = () => {
      stop.removeEventListener('abort', finish)
      resolve()
    }
    stop.addEventListener('abort', finish, { once: true })
    void check.then(finish)
  })
}

export async function runProjectDeletionBatches({
  taskIds,
  stop,
  isCurrent,
  deleteBatch,
  checkDeleted,
  onDeleted,
  onProgress,
}: {
  taskIds: string[]
  stop: AbortSignal
  isCurrent: () => boolean
  deleteBatch: (ids: string[], finalPass: boolean) => Promise<BatchResult>
  checkDeleted: (ids: string[], signal: AbortSignal) => Promise<string[]>
  onDeleted: (ids: string[]) => void
  onProgress: (progress: ProjectDeletionProgress) => void
}) {
  const targetIds = Array.from(new Set(taskIds))
  const pendingIds = new Set(targetIds)
  const retrying = new Set<string>()
  const unconfirmed = new Map<string, symbol>()
  const uncheckedIds = new Set<string>()
  const batchWait = new AbortController()
  const progress: ProjectDeletionProgress = {
    total: targetIds.length,
    deleted: 0,
    remaining: targetIds.length,
    batchSize: Math.min(targetIds.length, BATCH_SIZE),
    retrying: 0,
    retainedChat: 0,
    unconfirmed: 0,
  }
  const canSend = () => !stop.aborted && isCurrent()
  const publish = () => {
    progress.remaining = pendingIds.size + progress.retainedChat
    progress.retrying = retrying.size
    progress.unconfirmed = unconfirmed.size
    if (isCurrent()) onProgress({ ...progress })
  }
  const settle = (id: string) => {
    retrying.delete(id)
    unconfirmed.delete(id)
    uncheckedIds.delete(id)
    const settled = pendingIds.delete(id)
    if (!pendingIds.size) batchWait.abort()
    return settled
  }
  const acknowledge = (ids: string[]) => {
    const confirmed = ids.filter(settle)
    progress.deleted += confirmed.length
    if (confirmed.length) onDeleted(confirmed)
  }
  const verification = new AbortController()
  const needsCheck = (id: string) => uncheckedIds.has(id)
  const stopWaiting = () => {
    verification.abort()
    batchWait.abort()
  }
  stop.addEventListener('abort', stopWaiting, { once: true })
  let checking: Promise<void> | undefined
  const reconcile = async (ids: string[], periodic: boolean) => {
    const attempts = ids.map(id => [id, unconfirmed.get(id)] as const)
    try {
      const deleted = new Set(await checkDeleted(ids, verification.signal))
      if (verification.signal.aborted || !isCurrent()) return
      const previouslyDeleted = progress.deleted
      acknowledge(ids.filter(id => deleted.has(id)))
      // Rotate still-unconfirmed IDs so a slow batch can't starve later checks.
      for (const [id, attempt] of attempts) {
        if (attempt && unconfirmed.get(id) === attempt) {
          unconfirmed.delete(id)
          unconfirmed.set(id, attempt)
        }
      }
      if (periodic && progress.deleted > previouslyDeleted) publish()
    } catch {
      // The scoped retry still rechecks each ID if this status read fails.
    } finally {
      for (const [id, attempt] of attempts) {
        if (attempt && unconfirmed.get(id) === attempt) uncheckedIds.delete(id)
      }
    }
  }
  const startStatusCheck = (ids: string[], periodic = false) => {
    checking = reconcile(ids, periodic).finally(() => {
      checking = undefined
    })
    return checking
  }
  let pending = targetIds
  let batchDelay = 0
  let retryDelay = PROGRESS_REFRESH_MS
  let requestFailureGap = 0
  let requestRejected = false
  let lastUncertainBatch: string[] = []
  let finishing = false
  publish()
  const progressTimer = setInterval(() => {
    publish()
    if (finishing || checking || !canSend() || !unconfirmed.size) return
    const ids: string[] = []
    for (const id of unconfirmed.keys()) {
      ids.push(id)
      if (ids.length === MAX_STATUS_CHECK_IDS) break
    }
    void startStatusCheck(ids, true)
  }, PROGRESS_REFRESH_MS)
  try {
    for (
      let pass = 0;
      pass < MAX_DELETION_PASSES &&
      pending.length &&
      pendingIds.size &&
      canSend() &&
      !requestRejected;
      pass++
    ) {
      const remainingBeforePass = pendingIds.size
      const nextPass: string[] = []
      const interval = pass === 0 ? BATCH_INTERVAL_MS : RETRY_BATCH_INTERVAL_MS
      for (let start = 0; start < pending.length; start += BATCH_SIZE) {
        if (!canSend() || !pendingIds.size) break
        const candidates = pending.slice(start, start + BATCH_SIZE)
        if (!candidates.some(id => pendingIds.has(id))) continue
        if (batchDelay) await waitForBatch(batchDelay, batchWait.signal)
        if (!canSend()) break

        if (interval === RETRY_BATCH_INTERVAL_MS && candidates.some(needsCheck)) {
          if (checking) await waitForStatusCheck(checking, stop)
          if (!canSend()) break
          const unchecked = candidates.filter(needsCheck)
          if (unchecked.length) await waitForStatusCheck(startStatusCheck(unchecked), stop)
          if (!canSend()) break
        }
        const batch = candidates.filter(id => pendingIds.has(id))
        if (!batch.length) continue
        progress.batchSize = batch.length
        let result: BatchResult | undefined
        try {
          // Replaying an uncertain batch rechecks each ID server-side. Already
          // deleted tasks are acknowledged without repeating runtime cleanup.
          result = await deleteBatch(batch, pass === MAX_DELETION_PASSES - 1)
        } catch (error) {
          if (error instanceof ApiError && REJECTED_REQUEST_STATUSES.has(error.status)) {
            requestRejected = true
            break
          }
          // The response may have been lost after some deletions committed.
        }
        if (!isCurrent()) break

        if (!result) lastUncertainBatch = batch
        const deleted = new Set(result?.deleted_task_ids)
        const retainedChat = new Set(result?.retained_chat_task_ids)
        const failed = new Set([
          ...(result?.failed_task_ids ?? []),
          ...(result?.busy_task_ids ?? []),
          ...(result?.queued_task_ids ?? []),
        ])
        const confirmedDeleted: string[] = []
        for (const id of batch) {
          if (!pendingIds.has(id)) continue
          if (retainedChat.has(id) && settle(id)) {
            progress.retainedChat++
            continue
          }
          if (!result) {
            unconfirmed.set(id, Symbol())
            uncheckedIds.add(id)
          }
          if (!deleted.has(id) && (!result || failed.has(id))) {
            nextPass.push(id)
            retrying.add(id)
            continue
          }
          // Omissions in a successful response mean the ID is no longer in scope.
          if (deleted.has(id)) confirmedDeleted.push(id)
          else settle(id)
        }
        acknowledge(confirmedDeleted)
        progress.batchSize = 0
        // A cleanup service outage can return HTTP 200 with every ID failed.
        // Busy and queued tasks already follow the paced retry schedule.
        if (result && result.failed_task_ids.length < batch.length) requestFailureGap = 0
        else if (requestFailureGap === 0) requestFailureGap = BATCH_INTERVAL_MS
        else {
          requestFailureGap = Math.min(
            Math.max(RETRY_BATCH_INTERVAL_MS, requestFailureGap * 2),
            MAX_FAILED_REQUEST_GAP_MS
          )
        }
        batchDelay = Math.max(interval, requestFailureGap)
      }

      pending = nextPass
      batchDelay = Math.max(retryDelay, requestFailureGap)
      retryDelay =
        pendingIds.size < remainingBeforePass
          ? PROGRESS_REFRESH_MS
          : Math.min(retryDelay * 2, MAX_RETRY_DELAY_MS)
    }
    finishing = true
    if (canSend() && !requestRejected && unconfirmed.size) {
      const timeout = setTimeout(() => verification.abort(), FINAL_STATUS_CHECK_MS)
      try {
        if (checking) await waitForStatusCheck(checking, verification.signal)
        if (canSend() && !verification.signal.aborted) {
          const ids = new Set<string>()
          for (const id of lastUncertainBatch) {
            if (unconfirmed.has(id)) ids.add(id)
          }
          for (const id of uncheckedIds) {
            if (ids.size === MAX_STATUS_CHECK_IDS) break
            ids.add(id)
          }
          if (ids.size) {
            await waitForStatusCheck(startStatusCheck([...ids]), verification.signal)
          }
        }
      } finally {
        clearTimeout(timeout)
      }
    }
  } finally {
    clearInterval(progressTimer)
    stop.removeEventListener('abort', stopWaiting)
    verification.abort()
    progress.batchSize = 0
    publish()
  }
  return { ...progress, requestRejected }
}
