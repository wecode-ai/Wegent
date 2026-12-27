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
    state: { user, devices, runtimeWork },
  } = useWorkbenchPaneContext()
  const experimental = useExperimentalFeaturesEnabled()

  const subscribe = useCallback(
    () =>
      source?.attach({
        experimental,
        services,
        createLocalRuntimeProject,
        updateLocalRuntimeProject,
        updateProjectName,
        removeProject,
        state: { user, devices, runtimeWork },
      }) ?? (() => {}),
    [
      source,
      experimental,
      services,
      createLocalRuntimeProject,
      updateLocalRuntimeProject,
      updateProjectName,
      removeProject,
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
      { name: string; roots: string[]; editing?: boolean },
      'project_management'
    >(
      ['project_management'],
      async (_, args, current, verify, confirm, expiresAt) => {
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
            confirm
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
  const label = pending.editing
    ? t('workbench.edit_project', '编辑项目')
    : t('workbench.create_project', '创建项目')
  return (
    <ConfirmDialog
      open
      title={label}
      description={
        <>
          <bdi>{pending.name}</bdi>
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
        pending.editing ? 'workbench-project-edit-confirm' : 'workbench-project-create-confirm'
      }
      focusCancel
      onClose={() => pending.settle(false)}
      onConfirm={() => pending.settle(true)}
    />
  )
}
