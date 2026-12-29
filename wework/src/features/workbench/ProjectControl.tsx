import { useCreatePermanentWorktree } from '@/components/layout/useCreatePermanentWorktree'
import type { ProjectConfirmationDetails } from './manageProject'
import { useMemo, useContext, useCallback, useState, useSyncExternalStore } from 'react'
import { useExperimentalFeaturesEnabled } from '@/features/experimental-features/useExperimentalFeaturesEnabled'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { createWorkbenchControlOwner } from '@/desktop/workbenchControlOwner'
import { useTranslation } from '@/hooks/useTranslation'
import { useWorkbenchPaneContext } from './useWorkbench'
import { ProjectSource, createProjectSource, idle } from './projectSource'

export function ProjectBridge() {
  const source = useContext(ProjectSource)
  const {
    services,
    createLocalRuntimeProject,
    updateLocalRuntimeProject,
    updateProjectName,
    removeProject,
    archiveProjectConversations,
    refreshWorkLists,
    state: { user, devices, runtimeWork },
  } = useWorkbenchPaneContext()
  const experimental = useExperimentalFeaturesEnabled()

  const register = useCallback(
    async (deviceId: string, workspacePath: string, label?: string) => {
      const result = await services.runtimeWorkApi?.openRuntimeWorkspace({
        deviceId,
        workspacePath,
        label,
      })
      if (!result?.accepted) throw new Error('Workspace registration failed')
    },
    [services.runtimeWorkApi]
  )
  const createWorktree = useCreatePermanentWorktree(services.runtimeWorkApi, register)
  const subscribe = useCallback(
    () =>
      source?.attach({
        experimental,
        createWorktree,
        services,
        createLocalRuntimeProject,
        updateLocalRuntimeProject,
        updateProjectName,
        removeProject,
        archiveProjectConversations,
        refreshWorkLists,
        state: { user, devices, runtimeWork },
      }) ?? (() => {}),
    [
      source,
      createWorktree,
      experimental,
      services,
      createLocalRuntimeProject,
      updateLocalRuntimeProject,
      updateProjectName,
      removeProject,
      archiveProjectConversations,
      refreshWorkLists,
      user,
      devices,
      runtimeWork,
    ]
  )
  useSyncExternalStore(subscribe, idle)
  return null
}
export function ProjectControl({
  children,
  ownershipKey,
}: {
  children: React.ReactNode
  ownershipKey: string
}) {
  const source = useMemo(() => createProjectSource(ownershipKey), [ownershipKey])
  return (
    <ProjectSource.Provider value={source}>
      <ProjectConfirmation key={source.ownershipKey} source={source} />
      {children}
    </ProjectSource.Provider>
  )
}
function ProjectConfirmation({ source }: { source: ReturnType<typeof createProjectSource> }) {
  const { t } = useTranslation('common')
  const [store] = useState(() =>
    createWorkbenchControlOwner<
      typeof source,
      ProjectConfirmationDetails,
      'project_management' | 'supervisor_control'
    >(
      ['project_management', 'supervisor_control'],
      async (scope, args, current, verify, confirm, expiresAt) => {
        if (scope === 'supervisor_control') {
          const { controlSupervisor } = await import('./controlSupervisor')
          return current().run(async () => {
            await current().prepare(expiresAt, false)
            return controlSupervisor(args, () => current().current(), verify, expiresAt)
          })
        }
        const { manageProject } = await import('./manageProject')
        return current().run(async () => {
          const needsInventory = args.target !== undefined || args.patch !== undefined
          await current().prepare(expiresAt, needsInventory)
          const read = () => current().current()
          return manageProject(
            args,
            read,
            async () => {
              await current().prepare(expiresAt, needsInventory)
              await verify()
            },
            confirm,
            () => current().approveArchive(expiresAt),
            ticket => current().consumeArchive(ticket)
          )
        })
      },
      Object.is
    )
  )
  const subscribe = useCallback(
    (listener: () => void) => store.subscribe(source, listener),
    [store, source]
  )
  const pending = useSyncExternalStore(subscribe, store.snapshot)
  if (!pending) return null
  const archive = pending.count !== undefined
  const label = archive
    ? t('workbench.archive_project_dialog_confirm', '全部归档')
    : pending.worktree
      ? t('workbench.create_permanent_worktree')
      : pending.editing
        ? t('workbench.edit_project', '编辑项目')
        : t('workbench.create_project', '创建项目')
  return (
    <ConfirmDialog
      open
      title={
        archive ? t('workbench.archive_project_dialog_title', { count: pending.count }) : label
      }
      description={
        <>
          <bdi>
            {archive
              ? t('workbench.archive_project_dialog_desc', { projectName: pending.name })
              : pending.name}
          </bdi>
          {pending.worktree && (
            <div>
              <bdi>{pending.worktree}</bdi>
            </div>
          )}
          {pending.roots.map(root => (
            <div key={root}>
              <bdi>{root}</bdi>
            </div>
          ))}
        </>
      }
      cancelLabel={t('common.cancel', '取消')}
      confirmLabel={label}
      confirmTestId={
        archive
          ? 'workbench-project-archive-confirm'
          : pending.worktree
            ? 'workbench-project-worktree-confirm'
            : pending.editing
              ? 'workbench-project-edit-confirm'
              : 'workbench-project-create-confirm'
      }
      focusCancel
      onClose={() => pending.settle(false)}
      onConfirm={() => pending.settle(true)}
    />
  )
}
