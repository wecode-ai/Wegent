import { useCallback, useState, useSyncExternalStore } from 'react'
import { useExperimentalFeaturesEnabled } from '@/features/experimental-features/useExperimentalFeaturesEnabled'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { createWorkbenchControlOwner } from '@/desktop/workbenchControlOwner'
import { useTranslation } from '@/hooks/useTranslation'
import { useWorkbenchPaneContext } from './useWorkbench'
import type { WorkbenchPaneContextValue } from './workbenchContextTypes'

export type ProjectControlInput = Pick<
  WorkbenchPaneContextValue,
  | 'services'
  | 'createLocalRuntimeProject'
  | 'updateProjectName'
  | 'updateLocalRuntimeProject'
  | 'removeProject'
> & {
  experimental: boolean
  state: Pick<WorkbenchPaneContextValue['state'], 'devices' | 'user' | 'runtimeWork'>
}
function createProjectControl() {
  return createWorkbenchControlOwner<
    ProjectControlInput,
    { name: string; roots: string[]; editing?: boolean },
    'project_management'
  >(
    ['project_management'],
    async (_, args, current, verify, confirm) => {
      const { manageProject } = await import('./manageProject')
      return manageProject(args, current, verify, confirm)
    },
    (a, b) => a.services === b.services && a.state.user?.id === b.state.user?.id
  )
}
export function ProjectControl() {
  const {
    services,
    createLocalRuntimeProject,
    updateLocalRuntimeProject,
    updateProjectName,
    removeProject,
    state: { user, devices, runtimeWork },
  } = useWorkbenchPaneContext()
  const experimental = useExperimentalFeaturesEnabled()
  const { t } = useTranslation('common')
  const [store] = useState(createProjectControl)
  const subscribe = useCallback(
    (listener: () => void) =>
      store.subscribe(
        {
          experimental,
          services,
          createLocalRuntimeProject,
          updateLocalRuntimeProject,
          updateProjectName,
          removeProject,
          state: { user, devices, runtimeWork },
        },
        listener
      ),
    [
      store,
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
