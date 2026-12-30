import { createElement, useSyncExternalStore, type ComponentType, type ReactElement } from 'react'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { Button } from '@wegent/collaboration/markdown/Button'
import { DshSurfaceLoading } from '@/features/dsh-runtime/DshSurfaceLoading'
import { useTranslation } from '@/hooks/useTranslation'

type RenderStatus<P> = (props: P, feedback: ReactElement, failed: boolean) => ReactElement | null

export function workspaceView<P extends object>(
  resource: ReturnType<typeof createAsyncResource<ComponentType<P>>>,
  renderStatus?: RenderStatus<P>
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
    return renderStatus ? renderStatus(props, feedback, status === 'error') : feedback
  }
}

/** Optional panels share workspace loading, error and retry behavior. */
export function lazyWorkspaceView<P extends object>(
  key: string,
  load: () => Promise<ComponentType<P>>,
  renderStatus?: RenderStatus<P>
) {
  return workspaceView(createAsyncResource(key, load), renderStatus)
}
