import { useCopyFeedback } from '@wegent/collaboration/useCopyFeedback'
import {
  Check,
  CircleAlert,
  Copy,
  FolderOpen,
  GitBranch,
  GitCompareArrows,
  Server,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { useTranslation } from '@/hooks/useTranslation'
import { copyTextToClipboard } from '@/lib/clipboard'
import { cn } from '@/lib/utils'
import { shortenSidebarHomePath } from './runtimeTaskSidebarHelpers'

interface TaskSidebarHoverCardContentProps {
  taskId: string
  title: string
  projectLabel?: string
  repositoryLabel?: string | null
  branchLabel?: string | null
  workspacePath?: string | null
  hostLabel?: string | null
  hostId?: string | null
  updatedLabel?: string | null
  branchWarning?: boolean
  worktree?: boolean
}

const fieldIcons = {
  title: null,
  project: FolderOpen,
  repository: GitBranch,
  branch: GitBranch,
  path: FolderOpen,
  device: Server,
  device_id: null,
}

interface TaskFieldProps {
  taskId: string
  field: keyof typeof fieldIcons
  value: string
}

function CopyFieldButton({ taskId, field, value }: TaskFieldProps) {
  const { t } = useTranslation('common')
  const { copy, status } = useCopyFeedback(copyTextToClipboard)
  const label =
    status === 'copied'
      ? t('workbench.environment_copied')
      : status === 'failed'
        ? t('workbench.environment_copy_failed')
        : t(`workbench.task_hover_copy_${field}`)
  const CopyIcon = status === 'copied' ? Check : status === 'failed' ? CircleAlert : Copy
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      data-testid={`runtime-local-task-copy-${field}-${taskId}`}
      aria-label={label}
      aria-live="polite"
      showTooltip
      className={cn(
        'shrink-0 text-text-muted hover:text-text-primary',
        status === 'idle' && 'opacity-0 group-hover/field:opacity-100 focus-visible:opacity-100',
        status === 'failed' && 'text-destructive hover:text-destructive'
      )}
      onMouseDown={event => {
        // Pointer focus would keep the preview open when hovering another task.
        if (event.button === 0) event.preventDefault()
      }}
      onClick={() => copy(value).catch(() => false)}
    >
      <CopyIcon aria-hidden="true" />
    </Button>
  )
}

function HoverRow({
  taskId,
  field,
  value,
  updatedLabel,
}: TaskFieldProps & { updatedLabel?: string | null }) {
  const { t } = useTranslation('common')
  const FieldIcon = fieldIcons[field]
  return (
    <div className={cn('group/field flex min-w-0 items-center gap-2', field !== 'title' && 'px-1')}>
      {FieldIcon && <FieldIcon aria-hidden="true" className="h-4 w-4 shrink-0 text-text-muted" />}
      <span
        className={cn(
          'min-w-0 flex-1 py-0.5 text-sm leading-5 text-text-primary',
          field === 'title' && 'line-clamp-2 break-words text-base font-medium',
          field === 'path' && 'break-all font-mono text-xs',
          field === 'device_id' && 'pl-6 font-mono text-xs text-text-muted',
          field !== 'title' && field !== 'path' && 'truncate'
        )}
      >
        {field === 'path'
          ? shortenSidebarHomePath(value)
          : field === 'device_id'
            ? t('workbench.device_id', { id: value })
            : value}
      </span>
      {updatedLabel && (
        <span className="shrink-0 py-0.5 text-sm leading-5 text-text-muted">{updatedLabel}</span>
      )}
      <CopyFieldButton key={`${field}:${value}`} taskId={taskId} field={field} value={value} />
    </div>
  )
}

export function TaskSidebarHoverCardContent({
  taskId,
  title,
  projectLabel,
  repositoryLabel,
  branchLabel,
  workspacePath,
  hostLabel,
  hostId,
  updatedLabel,
  branchWarning = false,
  worktree = false,
}: TaskSidebarHoverCardContentProps) {
  const { t } = useTranslation('common')
  return (
    <div
      data-testid={`runtime-local-task-hover-content-${taskId}`}
      className="select-text space-y-2.5"
    >
      <HoverRow taskId={taskId} field="title" value={title} updatedLabel={updatedLabel} />
      <div className="space-y-1">
        {projectLabel && <HoverRow taskId={taskId} field="project" value={projectLabel} />}
        {worktree && (
          <div className="flex items-center gap-2 px-1 py-0.5 text-sm leading-5">
            <GitCompareArrows
              data-testid={`runtime-local-task-worktree-icon-${taskId}`}
              className="h-4 w-4 shrink-0 text-text-muted"
              aria-hidden="true"
            />
            {t('workbench.git_worktree_session')}
          </div>
        )}
        {repositoryLabel && repositoryLabel !== projectLabel && (
          <HoverRow taskId={taskId} field="repository" value={repositoryLabel} />
        )}
        {branchLabel && <HoverRow taskId={taskId} field="branch" value={branchLabel} />}
        {workspacePath && <HoverRow taskId={taskId} field="path" value={workspacePath} />}
        {hostLabel && (
          <div>
            <HoverRow taskId={taskId} field="device" value={hostLabel} />
            {hostId && <HoverRow taskId={taskId} field="device_id" value={hostId} />}
          </div>
        )}
      </div>
      {branchWarning && (
        <div className="flex items-start gap-2 text-sm leading-5 text-warning wework:text-orange-500">
          <CircleAlert className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{t('workbench.runtime_task_branch_warning')}</span>
        </div>
      )}
    </div>
  )
}
