import { useCallback, useState, useSyncExternalStore } from 'react'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { createWorkbenchControlOwner } from '@/desktop/workbenchControlOwner'
import { useTranslation } from '@/hooks/useTranslation'
import { useWorkbenchPaneContext } from './useWorkbench'
import type { WorkbenchPaneContextValue } from './workbenchContextTypes'

export type ProjectControlInput = Pick<
  WorkbenchPaneContextValue,
  'services' | 'createLocalRuntimeProject' | 'updateProjectName' | 'removeProject'
> & { state: Pick<WorkbenchPaneContextValue['state'], 'devices' | 'user' | 'runtimeWork'> }
function createProjectControl() {
  return createWorkbenchControlOwner<
    ProjectControlInput,
    { name: string; roots: string[] },
    'project_management'
  >(
    ['project_management'],
    async (_, args, current, verify, confirm) => {
      const { manageProject } = await import('./manageProject')
      return manageProject(args, current, verify, (name, roots) => confirm({ name, roots }))
    },
    (a, b) => a.services === b.services && a.state.user?.id === b.state.user?.id
  )
}
export function ProjectControl() {
  const {
    services,
    createLocalRuntimeProject,
    updateProjectName,
    removeProject,
    state: { user, devices, runtimeWork },
  } = useWorkbenchPaneContext()
  const { t } = useTranslation('common')
  const [store] = useState(createProjectControl)
  const subscribe = useCallback(
    (listener: () => void) =>
      store.subscribe(
        {
          services,
          createLocalRuntimeProject,
          updateProjectName,
          removeProject,
          state: { user, devices, runtimeWork },
        },
        listener
      ),
    [
      store,
      services,
      createLocalRuntimeProject,
      updateProjectName,
      removeProject,
      user,
      devices,
      runtimeWork,
    ]
  )
  const pending = useSyncExternalStore(subscribe, store.snapshot)
  if (!pending) return null
  const label = t('workbench.create_project', '创建项目')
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
      confirmTestId="workbench-project-create-confirm"
      focusCancel
      onClose={() => pending.settle(false)}
      onConfirm={() => pending.settle(true)}
    />
  )
}
