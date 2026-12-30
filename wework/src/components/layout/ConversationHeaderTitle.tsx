import { formatOperationError } from '@/lib/operation-error'
import { Popover, PopoverContent, PopoverTrigger } from '@wegent/collaboration/controls/Popover'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { ArrowUpRight, Folder, MessageCircle, Pin, Settings } from 'lucide-react'
import { memo, useState } from 'react'

import { TextInputDialog } from '@/components/common/TextInputDialog'
import { useWorkbenchPaneContext } from '@/features/workbench/useWorkbench'
import { useTranslation } from '@/hooks/useTranslation'
import { isLocalTerminalAvailable, openLocalWorkspace } from '@/lib/local-terminal'
import {
  getLocalRuntimeStateDeviceId,
  getRuntimeProjectSidebarStateKey,
} from '@/lib/runtime-project-state'
import { cn } from '@/lib/utils'
import type { RuntimeProjectWork, RuntimeTaskAddress } from '@/types/api'
import { ConversationProjectEditor } from './ConversationProjectEditor'
import { getRuntimeSidebarTaskItems, shortenSidebarHomePath } from './runtimeTaskSidebarHelpers'
import { Tooltip } from '@/components/ui/tooltip'

export const ConversationHeaderTitle = memo(function ConversationHeaderTitle({
  title,
  displayTitle,
  address,
  projectWork,
}: {
  title: string
  displayTitle: string
  address: RuntimeTaskAddress
  projectWork?: RuntimeProjectWork
}) {
  const { t } = useTranslation('common')
  const { state, renameRuntimeTask, setRuntimeProjectPinned } = useWorkbenchPaneContext()
  const [renaming, setRenaming] = useState(false)
  const [pinning, setPinning] = useState(false)
  const [actionError, setActionError] = useState<string | null>(null)
  const [openingRoot, setOpeningRoot] = useState(false)
  const [projectOpen, setProjectOpen] = useState(false)
  const [editingProject, setEditingProject] = useState(false)
  const project = projectWork?.project
  const workspacePath = address.workspacePath
  const projectLabel = project?.name ?? t('workbench.conversation_workspace')

  const openRoot = async (path: string) => {
    if (openingRoot) return
    setOpeningRoot(true)
    setActionError(null)
    try {
      await openLocalWorkspace({ opener: 'file-manager', path })
      setProjectOpen(false)
    } catch (error) {
      setActionError(formatOperationError(error, t('workbench.open_project_folder_failed')))
    } finally {
      setOpeningRoot(false)
    }
  }

  const togglePin = async () => {
    if (!project || pinning) return
    setPinning(true)
    setActionError(null)
    try {
      await setRuntimeProjectPinned({
        deviceId:
          getLocalRuntimeStateDeviceId(state.devices) ?? project.stateDeviceId ?? address.deviceId,
        projectKey: getRuntimeProjectSidebarStateKey(project),
        pinned: !project.pinned,
      })
    } catch (error) {
      setActionError(formatOperationError(error, t('workbench.save_failed')))
    } finally {
      setPinning(false)
    }
  }

  return (
    <div className="workbench-icon-label electron-titlebar-interactive-region pointer-events-auto max-w-full">
      {/* Align the 16px glyph while keeping the full 28px project target. */}
      {(project || workspacePath) && (
        <Popover open={projectOpen} onOpenChange={setProjectOpen}>
          <PopoverTrigger
            render={
              <button
                type="button"
                data-testid="conversation-project-button"
                aria-label={t('workbench.conversation_project_details')}
                className="electron-titlebar-interactive-region -mx-1.5 flex size-7 shrink-0 items-center justify-center rounded-lg text-text-secondary hover:bg-muted hover:text-text-primary data-[open]:bg-muted data-[open]:text-text-primary focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-primary"
              />
            }
          >
            <Folder className="h-4 w-4" />
          </PopoverTrigger>
          <>
            <PopoverContent
              data-testid="conversation-project-popover"
              aria-label={projectLabel}
              align="start"
              sideOffset={6}
              collisionPadding={8}
              finalFocus={editingProject ? 'none' : 'trigger'}
              className="electron-titlebar-interactive-region z-popover max-h-[var(--available-height)] w-[336px] max-w-[calc(100vw-1rem)] overflow-y-auto rounded-xl border border-border/60 bg-popover p-2 text-base text-text-primary shadow-sm outline-none"
            >
              <div className="flex h-7 min-w-0 items-center gap-2 px-1">
                <Folder className="h-4 w-4 shrink-0" />
                <span className="min-w-0 flex-1 truncate text-base font-medium">
                  {projectLabel}
                </span>
                {project && (
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    data-testid="conversation-project-pin"
                    disabled={pinning}
                    aria-label={t(
                      project.pinned ? 'workbench.unpin_project' : 'workbench.pin_project'
                    )}
                    aria-pressed={Boolean(project.pinned)}
                    onClick={() => void togglePin()}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md text-text-secondary hover:bg-muted disabled:opacity-50"
                  >
                    <Pin className={cn('h-4 w-4 rotate-45', project.pinned && 'fill-current')} />
                  </ControlButton>
                )}
              </div>
              <ProjectLocations
                projectWork={projectWork}
                address={address}
                openingRoot={openingRoot}
                onOpen={openRoot}
              />
              {projectWork && (
                <div className="mt-1 border-t border-border/60 pt-1">
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    data-testid="conversation-project-edit"
                    onClick={() => {
                      setEditingProject(true)
                      setProjectOpen(false)
                    }}
                    className="flex h-7 w-full items-center gap-2 rounded-lg px-1 text-left hover:bg-muted focus-visible:bg-muted focus-visible:outline-none"
                  >
                    <Settings className="h-4 w-4 shrink-0 text-text-muted" />
                    <span>{t('workbench.edit_project')}</span>
                  </ControlButton>
                </div>
              )}
              {actionError && (
                <p role="alert" className="mt-2 text-xs text-destructive">
                  {actionError}
                </p>
              )}
            </PopoverContent>
          </>
        </Popover>
      )}
      <ControlButton
        variant="unstyled"
        type="button"
        data-testid="conversation-rename-button"
        aria-label={t('workbench.rename_chat')}
        onClick={event => {
          if (event.detail > 0) event.currentTarget.blur()
          setRenaming(true)
        }}
        className="electron-titlebar-interactive-region -ml-0.5 h-7 min-w-0 truncate rounded-md pl-0.5 pr-1 text-left hover:bg-muted focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-primary"
      >
        {displayTitle}
      </ControlButton>
      <TextInputDialog
        open={renaming}
        title={t('workbench.rename_chat')}
        label={t('workbench.chat_name')}
        initialValue={title}
        confirmLabel={t('workbench.save')}
        cancelLabel={t('workbench.cancel')}
        inputTestId="conversation-rename-input"
        confirmTestId="conversation-rename-confirm"
        onClose={() => setRenaming(false)}
        onSubmit={value => renameRuntimeTask(address, value)}
      />
      {editingProject && projectWork && (
        <ConversationProjectEditor
          projectWork={projectWork}
          onClose={() => setEditingProject(false)}
        />
      )}
    </div>
  )
})

// Mount project inventory work with the popover, including its exit transition.
function ProjectLocations({
  projectWork,
  address,
  openingRoot,
  onOpen,
}: {
  projectWork?: RuntimeProjectWork
  address: RuntimeTaskAddress
  openingRoot: boolean
  onOpen(path: string): Promise<void>
}) {
  const { t } = useTranslation('common')
  const project = projectWork?.project
  const roots = new Set<string>()
  const localRoots = new Set<string>()
  const explicitRoots = project?.roots
  const { state } = useWorkbenchPaneContext()
  const localDeviceId = getLocalRuntimeStateDeviceId(state.devices)
  const local = Boolean(
    localDeviceId &&
    isLocalTerminalAvailable() &&
    project?.source !== 'remote_project' &&
    project?.kind !== 'remote'
  )
  const localOwner = projectWork
    ? Boolean(explicitRoots?.length && project?.stateDeviceId === localDeviceId)
    : address.deviceId === localDeviceId
  if (explicitRoots?.length) {
    for (const root of explicitRoots) {
      const path = root.path.trim()
      if (path) roots.add(path)
    }
  }
  if (projectWork && (!explicitRoots?.length || (local && !localOwner))) {
    for (const workspace of projectWork.deviceWorkspaces) {
      const path = workspace.workspacePath.trim()
      if (!path) continue
      if (!explicitRoots?.length) roots.add(path)
      if (workspace.deviceId === localDeviceId && workspace.workspaceSource !== 'remote')
        localRoots.add(path)
    }
  } else if (!projectWork) {
    const path = address.workspacePath?.trim()
    if (path) roots.add(path)
  }
  const taskCount = projectWork
    ? (projectWork.totalTasks ?? getRuntimeSidebarTaskItems(projectWork.deviceWorkspaces).length)
    : null
  return (
    <>
      {taskCount !== null && (
        <div
          data-testid="conversation-project-task-count"
          className="flex h-7 items-center gap-2 px-1"
        >
          <MessageCircle className="h-4 w-4 shrink-0 text-text-muted" />
          <span>{t('workbench.project_hover_task_count', { count: taskCount })}</span>
        </div>
      )}
      {roots.size > 0 && (
        <div className="my-1 border-t border-border/60 pt-1">
          {Array.from(roots, path => {
            const enabled = local && (localOwner || localRoots.has(path))
            return (
              <ControlButton
                variant="unstyled"
                key={path}
                type="button"
                data-testid="conversation-project-root"
                disabled={openingRoot || !enabled}
                onClick={() => enabled && void onOpen(path)}
                aria-label={t('workbench.open_project_source', {
                  source: shortenSidebarHomePath(path),
                })}
                className="group/root flex min-h-6 w-full items-center gap-2 rounded-lg px-1 text-left enabled:hover:bg-muted focus-visible:bg-muted focus-visible:outline-none disabled:cursor-default"
              >
                <Folder className="h-4 w-4 shrink-0 text-text-muted" />
                <Tooltip label={path} onlyWhenTruncated="not-full">
                  <span className="min-w-0 flex-1 break-all">{shortenSidebarHomePath(path)}</span>
                </Tooltip>
                {enabled && (
                  <ArrowUpRight
                    aria-hidden="true"
                    className="h-4 w-4 shrink-0 text-text-muted opacity-0 group-hover/root:opacity-100 group-focus-visible/root:opacity-100"
                  />
                )}
              </ControlButton>
            )
          })}
        </div>
      )}
    </>
  )
}
