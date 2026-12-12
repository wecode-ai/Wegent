// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import { ApiError, apiClient } from '@/apis/client'
import { projectApis } from '@/apis/projects'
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
import { useTranslation } from '@/hooks/useTranslation'
import { useTaskSession } from '@/features/tasks/session/TaskSession'
import { getFirstSearchParam } from '@/lib/search-params'
import { dispatchProjectTasksChangedEvent } from '../events'
import { useProjectContext } from '../contexts/projectContext'
import { ProjectWithTasks } from '@/types/api'

const DELETE_BATCH_SIZE = 10
const DELETE_BATCH_INTERVAL_MS = 50
const MAX_TASKS_PER_DELETION = 10_000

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
  const nextBatchAt = useRef(0)
  const [deleteTasks, setDeleteTasks] = useState(false)
  const [taskCount, setTaskCount] = useState<number | null>(null)
  const [previewError, setPreviewError] = useState(false)
  const [hasPendingCleanup, setHasPendingCleanup] = useState(false)
  const [previewAttempt, setPreviewAttempt] = useState(0)
  const [isDeleting, setIsDeleting] = useState(false)
  const [deletedCount, setDeletedCount] = useState(0)
  const [remaining, setRemaining] = useState<{
    ids: string[]
    keepFolder: boolean
    busyCount: number
    queuedCount: number
  } | null>(null)
  const [hasNewTasks, setHasNewTasks] = useState(false)
  const [deletionError, setDeletionError] = useState(false)
  const [previewChanged, setPreviewChanged] = useState(false)

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  useEffect(() => {
    if (!deleteTasks) return
    const controller = new AbortController()
    void projectApis.getTaskDeletionCount(project.id, controller.signal).then(
      result => {
        if (!controller.signal.aborted) {
          setTaskCount(result.count)
          setHasPendingCleanup(result.has_pending_cleanup === true)
        }
      },
      () => {
        if (!controller.signal.aborted) setPreviewError(true)
      }
    )
    return () => controller.abort()
  }, [deleteTasks, previewAttempt, project.id])

  const exceedsLimit = (taskCount ?? 0) > MAX_TASKS_PER_DELETION
  const limitedDeletionComplete = remaining?.keepFolder && !remaining.ids.length

  const handleDelete = async () => {
    const isSameScope = () => apiClient.getCacheScope() === requestScope
    const isCurrent = () => mounted.current && isSameScope()
    if (!isCurrent()) {
      onOpenChange(false)
      return
    }
    setIsDeleting(true)
    setDeletionError(false)
    setPreviewChanged(false)
    let folderDeleted = false
    let batchStarted = false
    const failed: string[] = []
    const busy = new Set<string>()
    const queued = new Set<string>()
    try {
      if (!deleteTasks) {
        if ((await deleteProject(project.id)) && isCurrent()) onOpenChange(false)
        return
      }
      const scope = remaining ? null : await projectApis.getTaskDeletionScope(project.id)
      if (!isCurrent()) return
      const scopeExceedsLimit = scope?.has_more_tasks === true
      if (
        scope &&
        taskCount !== null &&
        (scope.count > taskCount || scopeExceedsLimit !== exceedsLimit)
      ) {
        setTaskCount(scopeExceedsLimit ? MAX_TASKS_PER_DELETION + 1 : scope.count)
        setPreviewChanged(true)
        return
      }

      batchStarted = true
      const keepFolder = remaining?.keepFolder ?? scopeExceedsLimit
      const targetIds = remaining?.ids ?? scope?.task_ids ?? []
      let removed = deletedCount
      for (let start = 0; start < targetIds.length; start += DELETE_BATCH_SIZE) {
        const batch = targetIds.slice(start, start + DELETE_BATCH_SIZE)
        const waitMs = Math.ceil(nextBatchAt.current - performance.now())
        if (waitMs > 0) {
          await new Promise<void>(resolve => setTimeout(resolve, waitMs))
          if (!isCurrent()) return
        }
        try {
          const result = await taskApis.bulkDeleteProjectTasks(project.id, batch).finally(() => {
            nextBatchAt.current = performance.now() + DELETE_BATCH_INTERVAL_MS
          })
          if (!isCurrent()) return
          removed += result.deleted_task_ids.length
          setDeletedCount(removed)
          failed.push(...result.failed_task_ids)
          for (const id of result.busy_task_ids ?? []) busy.add(id)
          for (const id of result.queued_task_ids ?? []) queued.add(id)
          const url = new URL(window.location.href)
          const taskParams = ['taskId', 'task_id', 'taskid']
          const taskId = getFirstSearchParam(url.searchParams, taskParams)
          if (taskId && result.deleted_task_ids.includes(taskId)) {
            selectTask(null)
            taskParams.forEach(param => url.searchParams.delete(param))
            router.replace(url.pathname + url.search)
          }
        } catch {
          if (!isCurrent()) return
          failed.push(...batch)
        }
        if (failed.length > 0) {
          failed.push(...targetIds.slice(start + batch.length))
          break
        }
      }
      const retryIds = Array.from(new Set([...busy, ...queued, ...failed]))
      setRemaining({ ids: retryIds, keepFolder, busyCount: busy.size, queuedCount: queued.size })
      if (
        retryIds.length === 0 &&
        !keepFolder &&
        (await deleteProject(project.id, true)) &&
        isCurrent()
      ) {
        folderDeleted = true
        onOpenChange(false)
      }
    } catch (error) {
      if (!isCurrent()) return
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
      if (mounted.current) {
        setIsDeleting(false)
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
  const confirmText = remaining
    ? t('delete.retry')
    : exceedsLimit
      ? t('delete.confirmLimited', { count: MAX_TASKS_PER_DELETION })
      : t('delete.confirmAll', { count: taskCount ?? 0 })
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
            disabled={isDeleting || remaining !== null}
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
            {isDeleting && t('delete.progress', { count: deletedCount })}
            {!isDeleting && hasPendingCleanup && !remaining && t('delete.pendingCleanup')}
            {!isDeleting && hasNewTasks && t('delete.newTasks', { count: deletedCount })}
            {!isDeleting && !hasNewTasks && remaining?.ids.length
              ? t('delete.partial', { count: deletedCount, remaining: remaining.ids.length })
              : null}
            {!isDeleting && !!remaining?.busyCount && (
              <p>{t('delete.busyTasks', { count: remaining.busyCount })}</p>
            )}
            {!isDeleting && !!remaining?.queuedCount && (
              <p>{t('delete.queuedTasks', { count: remaining.queuedCount })}</p>
            )}
            {!isDeleting && !remaining && exceedsLimit && t('delete.scopeLimited')}
            {!isDeleting &&
              limitedDeletionComplete &&
              t('delete.limitedComplete', { count: deletedCount })}
            {previewError && t('delete.previewFailed')}
            {deletionError && !remaining?.ids.length && t('delete.requestFailed')}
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
          <AlertDialogCancel disabled={isDeleting}>
            {t(hasNewTasks || limitedDeletionComplete ? 'common:actions.close' : 'delete.cancel')}
          </AlertDialogCancel>
          {!hasNewTasks && !limitedDeletionComplete && (
            <Button
              data-testid="project-delete-confirm"
              variant="destructive"
              className="min-h-11"
              onClick={handleDelete}
              disabled={isDeleting || (deleteTasks && taskCount === null)}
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
