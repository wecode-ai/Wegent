import { Button as ControlButton } from '../markdown/Button'
import { ProjectLoadingSkeleton } from '../project-shell'
import type { createCollaborationTranslator } from '../i18n'
import { CollaborationCollapsedSidebarControl } from './CollaborationSidebarControl'

export function PlatformInvitedIssueAccess({
  error,
  loadError,
  retry,
  translate,
}: {
  error: string | null
  loadError: string | null
  retry(): void
  translate: ReturnType<typeof createCollaborationTranslator>
}) {
  if (error)
    return (
      <div className="flex items-start gap-2">
        <CollaborationCollapsedSidebarControl className="ml-3 mt-2.5" />
        <div className="collaboration-alert min-w-0 flex-1" role="alert">
          {error}
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="collaboration-issue-access-retry"
            onClick={retry}
            className="min-h-11 px-2 underline md:min-h-8"
          >
            {translate('common.retry', '重试')}
          </ControlButton>
        </div>
      </div>
    )
  if (loadError)
    return (
      <div className="flex items-start gap-2">
        <CollaborationCollapsedSidebarControl className="ml-3 mt-2.5" />
        <div className="collaboration-alert min-w-0 flex-1" role="alert">
          {loadError}
        </div>
      </div>
    )
  return <ProjectLoadingSkeleton label={translate('common.loading', '正在加载…')} layout="board" />
}
