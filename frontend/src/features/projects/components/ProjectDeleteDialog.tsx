// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { ApiError, apiClient } from '@/apis/client'
import { projectApis } from '@/apis/projects'
import { MAX_TASKS_PER_DELETION } from '@/apis/projectDeletionContract'
import { taskApis } from '@/apis/tasks'
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '@/components/ui/alert-dialog'
import { Button } from '@/components/ui/button'
import { Checkbox } from '@/components/ui/checkbox'
import { Progress } from '@/components/ui/progress'
import { useTranslation } from '@/hooks/useTranslation'
import { useTaskSession } from '@/features/tasks/session/TaskSession'
import { getFirstSearchParam } from '@/lib/search-params'
import { dispatchProjectTasksChangedEvent } from '../events'
import { useProjectContext } from '../contexts/projectContext'
import {
  MAX_DELETION_PASSES,
  runProjectDeletionBatches,
  type ProjectDeletionProgress,
} from '../projectDeletionBatches'
import { ProjectWithTasks } from '@/types/api'

type DeletionStatus =
  | 'idle'
  | 'loading'
  | 'running'
  | 'stopping'
  | 'stopped'
  | 'blocked'
  | 'exhausted'
  | 'finalizing'
  | 'limited'

interface ProjectDeleteDialogProps {
  open: boolean
  onOpenChange: (open: boolean) => void
  project: ProjectWithTasks | null
}

export function ProjectDeleteDialog({ open, onOpenChange, project }: ProjectDeleteDialogProps) {
  if (!open || !project) return null
  return (
    <ProjectDeleteConfirmation key={project.id} project={project} onOpenChange={onOpenChange} />
  )
}

function ProjectDeleteConfirmation({
  project,
  onOpenChange,
}: {
  project: ProjectWithTasks
  onOpenChange: (open: boolean) => void
}) {
  const { t } = useTranslation('projects')
  const router = useRouter()
  const { selectTask } = useTaskSession()
  const { deleteProject, reloadProjectTasks } = useProjectContext()
  const [requestScope] = useState(() => apiClient.getCacheScope())
  const mounted = useRef(false)
  const stopSignal = useRef<AbortController | null>(null)
  const stopButton = useRef<HTMLButtonElement>(null)
  const closeButton = useRef<HTMLButtonElement>(null)
  const [deleteTasks, setDeleteTasks] = useState(false)
  const [taskCount, setTaskCount] = useState<number | null>(null)
  const [previewError, setPreviewError] = useState(false)
  const [hasPendingCleanup, setHasPendingCleanup] = useState(false)
  const [previewAttempt, setPreviewAttempt] = useState(0)
  const [status, setStatus] = useState<DeletionStatus>('idle')
  const [progress, setProgress] = useState<ProjectDeletionProgress | null>(null)
  const [hasNewTasks, setHasNewTasks] = useState(false)
  const [deletionError, setDeletionError] = useState(false)
  const [previewChanged, setPreviewChanged] = useState(false)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
      stopSignal.current?.abort()
    }
  }, [])

  useEffect(() => {
    if (!deleteTasks) return
    const controller = new AbortController()
    const isCurrent = () => !controller.signal.aborted && apiClient.getCacheScope() === requestScope
    void projectApis.getTaskDeletionCount(project.id, controller.signal).then(
      result => {
        if (isCurrent()) {
          setTaskCount(result.count)
          setHasPendingCleanup(result.has_pending_cleanup === true)
        }
      },
      () => {
        if (isCurrent()) setPreviewError(true)
      }
    )
    return () => controller.abort()
  }, [deleteTasks, previewAttempt, project.id, requestScope])

  useEffect(() => {
    if (status === 'loading' || status === 'running') stopButton.current?.focus()
    if (
      status === 'stopped' ||
      status === 'blocked' ||
      status === 'exhausted' ||
      status === 'limited'
    ) {
      closeButton.current?.focus()
    }
  }, [status])

  const exceedsLimit = (taskCount ?? 0) > MAX_TASKS_PER_DELETION
  const stopped = status === 'stopped'
  const blocked = status === 'blocked'
  const exhausted = status === 'exhausted'
  const deletionEnded = stopped || blocked || exhausted
  const limitedDeletionComplete = status === 'limited'
  const deletedCount = progress?.deleted ?? 0
  const canRetryFolderRemoval = progress !== null && progress.remaining === 0
  const isDeleting = status !== 'idle' && !deletionEnded && !limitedDeletionComplete
  const showStop =
    status === 'running' ||
    status === 'stopping' ||
    (status === 'loading' && deleteTasks && !canRetryFolderRemoval)
  const showProgress =
    showStop || deletionEnded || status === 'finalizing' || (canRetryFolderRemoval && deletionError)

  const stopDeletion = () => {
    if (!stopSignal.current) return
    stopSignal.current.abort()
    setStatus(status === 'loading' ? 'stopped' : 'stopping')
  }

  const handleDelete = async () => {
    const isSameScope = () => apiClient.getCacheScope() === requestScope
    const isCurrent = () => mounted.current && isSameScope()
    if (!isCurrent()) {
      onOpenChange(false)
      return
    }
    const stop = deleteTasks && !canRetryFolderRemoval ? new AbortController() : null
    stopSignal.current = stop
    setStatus('loading')
    setDeletionError(false)
    setPreviewChanged(false)
    let folderDeleted = false
    let batchStarted = false
    const removeEmptyFolder = async () => {
      setStatus('finalizing')
      if ((await deleteProject(project.id, true)) && isCurrent()) {
        folderDeleted = true
        onOpenChange(false)
      } else if (isCurrent()) {
        setDeletionError(true)
      }
    }
    try {
      if (!deleteTasks) {
        if ((await deleteProject(project.id)) && isCurrent()) onOpenChange(false)
        return
      }
      if (!stop) {
        await removeEmptyFolder()
        return
      }
      const scope = await projectApis.getTaskDeletionScope(project.id, stop.signal)
      if (!isCurrent() || stop.signal.aborted) return
      const scopeExceedsLimit = scope.has_more_tasks === true
      if (taskCount !== null && (scope.count > taskCount || scopeExceedsLimit !== exceedsLimit)) {
        setTaskCount(scopeExceedsLimit ? MAX_TASKS_PER_DELETION + 1 : scope.count)
        setPreviewChanged(true)
        return
      }

      batchStarted = true
      setStatus('running')
      const result = await runProjectDeletionBatches({
        taskIds: scope.task_ids,
        stop: stop.signal,
        isCurrent,
        deleteBatch: (ids, finalPass) =>
          finalPass
            ? taskApis.bulkDeleteProjectTasks(project.id, ids, true)
            : taskApis.bulkDeleteProjectTasks(project.id, ids),
        checkDeleted: (ids, signal) =>
          projectApis.getDeletedProjectTaskIds(project.id, ids, signal),
        onProgress: setProgress,
        onDeleted: ids => {
          const url = new URL(window.location.href)
          const taskParams = ['taskId', 'task_id', 'taskid']
          const taskId = getFirstSearchParam(url.searchParams, taskParams)
          if (taskId && ids.includes(taskId)) {
            selectTask(null)
            taskParams.forEach(param => url.searchParams.delete(param))
            router.replace(url.pathname + url.search)
          }
        },
      })
      if (!isCurrent()) return
      stopSignal.current = null
      if (stop.signal.aborted) {
        setStatus('stopped')
        return
      }
      if (result.requestRejected) {
        setStatus('blocked')
        return
      }
      if (result.remaining > 0) {
        setStatus('exhausted')
        return
      }
      if (scopeExceedsLimit) {
        setStatus('limited')
        return
      }
      await removeEmptyFolder()
    } catch (error) {
      if (!isCurrent() || stop?.signal.aborted) return
      if (error instanceof ApiError && error.status === 409) {
        if (deleteTasks) setHasNewTasks(true)
        else {
          setHasPendingCleanup(true)
          setDeleteTasks(true)
        }
      } else {
        setDeletionError(true)
      }
    } finally {
      stopSignal.current = null
      if (mounted.current) {
        setStatus(current =>
          current === 'stopped' ||
          current === 'blocked' ||
          current === 'exhausted' ||
          current === 'limited'
            ? current
            : 'idle'
        )
        if (!isCurrent()) {
          onOpenChange(false)
        }
      }
      if (batchStarted && !folderDeleted && isSameScope()) {
        dispatchProjectTasksChangedEvent()
        void reloadProjectTasks(project.id)
      }
    }
  }

  const folderName = project.name
  const confirmText = canRetryFolderRemoval
    ? t('delete.retryFolder')
    : exceedsLimit
      ? t('delete.confirmLimited', { count: MAX_TASKS_PER_DELETION })
      : t('delete.confirmAll', { count: taskCount ?? 0 })
  const skippedCount = progress ? progress.total - progress.remaining - progress.deleted : 0
  const unconfirmedCount = progress?.unconfirmed ?? 0
  const progressPercent = progress?.total
    ? ((progress.deleted + skippedCount) / progress.total) * 100
    : 0
  return (
    <AlertDialog open onOpenChange={open => !isDeleting && onOpenChange(open)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t('delete.title')}</AlertDialogTitle>
          <AlertDialogDescription>
            {t(deleteTasks ? 'delete.descriptionAll' : 'delete.description', { name: folderName })}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <label className="flex min-h-11 cursor-pointer items-center gap-2 text-sm">
          <Checkbox
            data-testid="project-delete-include-tasks"
            checked={deleteTasks}
            disabled={isDeleting || stopped || progress !== null}
            onCheckedChange={checked => {
              setTaskCount(null)
              setPreviewError(false)
              setPreviewChanged(false)
              setDeleteTasks(checked === true)
            }}
          />
          {t('delete.includeTasks')}
        </label>
        {deleteTasks && (
          <div role="status" className="text-sm text-text-muted">
            {status === 'loading' && t('delete.preparing')}
            {!isDeleting && hasPendingCleanup && !progress && t('delete.pendingCleanup')}
            {!isDeleting && hasNewTasks && t('delete.newTasks', { count: deletedCount })}
            {stopped && !progress && t('delete.stopped')}
            {progress && showProgress && (
              <div className="space-y-3">
                <p>{t('delete.confirmedScope', { count: progress.total })}</p>
                <div className="grid grid-cols-2 gap-4">
                  <div>
                    <p>{t('delete.deletedLabel')}</p>
                    <p className="text-2xl font-semibold tabular-nums text-text-primary">
                      {t('delete.progressCount', { count: progress.deleted })}
                    </p>
                  </div>
                  <div>
                    <p>{t('delete.remainingLabel')}</p>
                    <p className="text-2xl font-semibold tabular-nums text-text-primary">
                      {t('delete.progressCount', { count: progress.remaining - unconfirmedCount })}
                    </p>
                  </div>
                </div>
                <div className="flex items-center gap-3">
                  <Progress
                    className="h-1.5 flex-1"
                    aria-label={t('delete.progressLabel')}
                    aria-valuenow={progressPercent}
                    value={progressPercent}
                  />
                  <span className="tabular-nums" aria-hidden="true">
                    {t('delete.progressPercent', { percent: Math.floor(progressPercent) })}
                  </span>
                </div>
                <div className="rounded-md bg-surface p-3">
                  <p className="font-medium text-text-primary">
                    {status === 'stopping' && t('delete.stopping')}
                    {stopped &&
                      t(unconfirmedCount ? 'delete.stoppedUnconfirmed' : 'delete.stopped')}
                    {blocked &&
                      t(
                        unconfirmedCount
                          ? 'delete.requestRejectedUnconfirmed'
                          : 'delete.requestRejected'
                      )}
                    {exhausted &&
                      (progress.remaining === progress.retainedChat
                        ? t('delete.retainedChatComplete')
                        : t('delete.retryExhausted', { count: MAX_DELETION_PASSES }))}
                    {status === 'finalizing' && t('delete.finalizing')}
                    {status === 'running' &&
                      (progress.batchSize
                        ? t('delete.currentBatch', { count: progress.batchSize })
                        : t('delete.nextBatch'))}
                  </p>
                  {status === 'running' && <p>{t('delete.refreshInterval')}</p>}
                  {status === 'running' && progress.retrying > 0 && (
                    <p>{t('delete.retryPending', { count: progress.retrying })}</p>
                  )}
                  {progress.retainedChat > 0 && (
                    <p>{t('delete.retainedChat', { count: progress.retainedChat })}</p>
                  )}
                  {unconfirmedCount > 0 && (
                    <p>{t('delete.unconfirmed', { count: unconfirmedCount })}</p>
                  )}
                  {skippedCount > 0 && <p>{t('delete.skipped', { count: skippedCount })}</p>}
                </div>
              </div>
            )}
            {!isDeleting && !progress && exceedsLimit && t('delete.scopeLimited')}
            {!isDeleting &&
              limitedDeletionComplete &&
              t('delete.limitedComplete', { count: deletedCount })}
            {previewError && t('delete.previewFailed')}
            {deletionError &&
              t(canRetryFolderRemoval ? 'delete.folderRemovalFailed' : 'delete.requestFailed')}
            {previewChanged && t('delete.previewChanged')}
            {taskCount === null && !previewError && t('delete.loadingScope')}
          </div>
        )}
        <AlertDialogFooter>
          {deleteTasks && previewError && (
            <Button
              data-testid="project-delete-preview-retry"
              variant="outline"
              className="min-h-11"
              onClick={() => {
                setPreviewError(false)
                setPreviewAttempt(attempt => attempt + 1)
              }}
            >
              {t('delete.retryPreview')}
            </Button>
          )}
          {showStop ? (
            <Button
              ref={stopButton}
              data-testid="project-delete-stop"
              variant="outline"
              className="min-h-11 text-error"
              disabled={status === 'stopping'}
              onClick={stopDeletion}
            >
              {t(status === 'stopping' ? 'delete.stoppingButton' : 'delete.stop')}
            </Button>
          ) : (
            <AlertDialogCancel ref={closeButton} disabled={isDeleting}>
              {t(
                hasNewTasks || limitedDeletionComplete || deletionEnded
                  ? 'common:actions.close'
                  : 'delete.cancel'
              )}
            </AlertDialogCancel>
          )}
          {!hasNewTasks && !limitedDeletionComplete && !deletionEnded && !showStop && (
            <Button
              data-testid="project-delete-confirm"
              variant="destructive"
              className="min-h-11"
              onClick={handleDelete}
              disabled={isDeleting || (deleteTasks && (taskCount === null || previewError))}
            >
              {isDeleting || !deleteTasks
                ? t(isDeleting ? 'common:actions.deleting' : 'delete.confirm')
                : confirmText}
            </Button>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  )
}
