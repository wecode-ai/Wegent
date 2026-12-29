import { createElement, useSyncExternalStore, type ComponentType } from 'react'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { Button } from '@wegent/collaboration/markdown/Button'
import { DshSurfaceLoading } from '@/features/dsh-runtime/DshSurfaceLoading'
import { useTranslation } from '@/hooks/useTranslation'
import { workspaceViewModules } from './workspaceViewModules'

function workspaceView<P extends object>(
  resource: ReturnType<typeof createAsyncResource<ComponentType<P>>>
) {
  return function WorkspaceView(props: P) {
    const { t } = useTranslation('common')
    const { status, data } = useSyncExternalStore(resource.subscribe, resource.getSnapshot)
    if (data) return createElement(data, props)
    if (status === 'error') {
      return (
        <div
          role="alert"
          className="flex flex-1 items-center justify-center gap-2 text-sm text-text-secondary"
        >
          {t('workbench.load_failed')}
          <Button
            data-testid={`workspace-view-retry-${resource.key}`}
            variant="ghost"
            size="sm"
            onClick={() => void resource.reload()}
          >
            {t('workbench.retry')}
          </Button>
        </div>
      )
    }
    return <DshSurfaceLoading testId={`workspace-view-loading-${resource.key}`} />
  }
}

export const PersonalStandInWorkspace = workspaceView(workspaceViewModules.assistant)
export const WeworkCollaborationPlatform = workspaceView(workspaceViewModules.board)
export const RuntimeInteractionsPage = workspaceView(workspaceViewModules.pending)

// Keep AG Grid out of the idle preload queue until an AI table is opened.
export const AITableView = workspaceView(
  createAsyncResource(
    'ai-table',
    async () => (await import('@/features/todo/AITableView')).AITableView
  )
)
