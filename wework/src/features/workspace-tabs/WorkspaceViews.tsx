import { createElement, useSyncExternalStore, type ComponentType, type ReactNode } from 'react'
import type { createAsyncResource } from '@wegent/chat-core/async-resource'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { Button } from '@wegent/collaboration/markdown/Button'
import { DshSurfaceLoading } from '@/features/dsh-runtime/DshSurfaceLoading'
import { useTranslation } from '@/hooks/useTranslation'
import { workspaceViewModules } from './workspaceViewModules'

function workspaceView<P extends object>(
  resource: ReturnType<typeof createAsyncResource<ComponentType<P>>>,
  renderStatus?: (content: ReactNode, props: P) => ReactNode
) {
  return function WorkspaceView(props: P) {
    const { t } = useTranslation('common')
    const { status, data } = useSyncExternalStore(resource.subscribe, resource.getSnapshot)
    if (data) return createElement(data, props)
    const feedback =
      status === 'error' ? (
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
      ) : (
        <DshSurfaceLoading testId={`workspace-view-loading-${resource.key}`} />
      )
    return renderStatus ? renderStatus(feedback, props) : feedback
  }
}

export const PersonalStandInWorkspace = workspaceView(workspaceViewModules.assistant)
export const WeworkCollaborationPlatform = workspaceView(workspaceViewModules.board)
export const RuntimeInteractionsPage = workspaceView(workspaceViewModules.pending)

export const WorkspaceAppSidebarContent = workspaceView(workspaceViewModules.appSidebar)
export const WorkspaceSearchDialog = workspaceView(
  workspaceViewModules.search,
  (content, { onClose }) => (
    <DialogSurface
      inline={false}
      onClose={onClose}
      onOutsidePress={onClose}
      render={
        <div className="flex w-full max-w-[520px] justify-center rounded-2xl border border-border bg-popover p-4 shadow-xl" />
      }
    >
      {content}
    </DialogSurface>
  )
)
