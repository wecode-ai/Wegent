// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import type { taskApis } from '@/apis/tasks'

const BATCH_SIZE = 10
const BATCH_INTERVAL_MS = 50
const RETRY_BATCH_INTERVAL_MS = 1_000
const PROGRESS_REFRESH_MS = 5_000
const MAX_RETRY_DELAY_MS = 30_000
const MAX_STATUS_CHECK_IDS = 50

type BatchResult = Awaited<ReturnType<typeof taskApis.bulkDeleteProjectTasks>>

export interface ProjectDeletionProgress {
  total: number
  deleted: number
  remaining: number
  batchSize: number
  retrying: number
  unconfirmed: number
}

function waitForBatch(ms: number, stop: AbortSignal): Promise<void> {
  return new Promise(resolve => {
    const finish = () => {
      clearTimeout(timer)
      stop.removeEventListener('abort', finish)
      resolve()
    }
    const timer = setTimeout(finish, ms)
    stop.addEventListener('abort', finish, { once: true })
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
  deleteBatch: (ids: string[]) => Promise<BatchResult>
  checkDeleted: (ids: string[], signal: AbortSignal) => Promise<string[]>
  onDeleted: (ids: string[]) => void
  onProgress: (progress: ProjectDeletionProgress) => void
}) {
  const targetIds = Array.from(new Set(taskIds))
  const pendingIds = new Set(targetIds)
  const retrying = new Set<string>()
  const unconfirmed = new Set<string>()
  const progress: ProjectDeletionProgress = {
    total: targetIds.length,
    deleted: 0,
    remaining: targetIds.length,
    batchSize: Math.min(targetIds.length, BATCH_SIZE),
    retrying: 0,
    unconfirmed: 0,
  }
  const canSend = () => !stop.aborted && isCurrent()
  const publish = () => {
    progress.remaining = pendingIds.size
    progress.retrying = retrying.size
    progress.unconfirmed = unconfirmed.size
    if (isCurrent()) onProgress({ ...progress })
  }
  const settle = (id: string) => {
    retrying.delete(id)
    unconfirmed.delete(id)
    return pendingIds.delete(id)
  }
  const acknowledge = (ids: string[]) => {
    const confirmed = ids.filter(settle)
    progress.deleted += confirmed.length
    if (confirmed.length) onDeleted(confirmed)
  }
  const verification = new AbortController()
  let checking = false
  const reconcile = async () => {
    if (checking || !canSend() || !unconfirmed.size) return
    const ids: string[] = []
    for (const id of unconfirmed) {
      ids.push(id)
      if (ids.length === MAX_STATUS_CHECK_IDS) break
    }
    checking = true
    try {
      const deleted = new Set(await checkDeleted(ids, verification.signal))
      if (verification.signal.aborted || !isCurrent()) return
      acknowledge(ids.filter(id => deleted.has(id)))
      // Rotate still-unconfirmed IDs so a slow batch can't starve later checks.
      for (const id of ids) {
        if (unconfirmed.delete(id)) unconfirmed.add(id)
      }
      publish()
    } catch {
      // The scoped retry still rechecks each ID if this status read fails.
    } finally {
      checking = false
    }
  }
  let pending = targetIds
  let batchDelay = 0
  let retryDelay = PROGRESS_REFRESH_MS
  let batchSize = BATCH_SIZE
  publish()
  const progressTimer = setInterval(() => {
    publish()
    void reconcile()
  }, PROGRESS_REFRESH_MS)
  try {
    while (pending.length && pendingIds.size && canSend()) {
      const remainingBeforePass = pendingIds.size
      const nextPass: string[] = []
      const interval = pending === targetIds ? BATCH_INTERVAL_MS : RETRY_BATCH_INTERVAL_MS
      for (let start = 0; start < pending.length; start += batchSize) {
        if (!canSend() || !pendingIds.size) break
        const candidates = pending.slice(start, start + batchSize)
        if (!candidates.some(id => pendingIds.has(id))) continue
        if (batchDelay) await waitForBatch(batchDelay, stop)
        if (!canSend()) break

        const batch = candidates.filter(id => pendingIds.has(id))
        if (!batch.length) continue
        progress.batchSize = batch.length
        let result: BatchResult | undefined
        try {
          // Replaying an uncertain batch rechecks each ID server-side. Already
          // deleted tasks are acknowledged without repeating runtime cleanup.
          result = await deleteBatch(batch)
        } catch {
          // The response may have been lost after some deletions committed.
        }
        if (!isCurrent()) break

        const deleted = new Set(result?.deleted_task_ids)
        const failed = new Set([
          ...(result?.failed_task_ids ?? []),
          ...(result?.busy_task_ids ?? []),
          ...(result?.queued_task_ids ?? []),
        ])
        const confirmedDeleted: string[] = []
        for (const id of batch) {
          if (!pendingIds.has(id)) continue
          if (!result) unconfirmed.add(id)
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
        batchDelay = interval
      }

      pending = nextPass
      batchDelay = retryDelay
      if (pendingIds.size < remainingBeforePass) {
        retryDelay = PROGRESS_REFRESH_MS
      } else {
        // The backend can stop a batch at its first blocked task. Smaller
        // retry batches let later tasks make progress even if that ID fails.
        batchSize = Math.max(1, Math.floor(batchSize / 2))
        retryDelay = Math.min(retryDelay * 2, MAX_RETRY_DELAY_MS)
      }
    }
  } finally {
    clearInterval(progressTimer)
    verification.abort()
    progress.batchSize = 0
    publish()
  }
  return progress
}
