import { useTranslation } from '@/hooks/useTranslation'
import { reportInvitedIssueViewed } from '@/telemetry/businessEvents'
import {
  canEditCollaborationIssue,
  collaborationMessages,
  createCollaborationTranslator,
  InvitedIssuePanel,
  IssueCreate,
  projectStatuses,
} from '@wegent/collaboration'
import type {
  CollaborationIssue,
  CollaborationIssueDetailRenderContext,
  CollaborationLocale,
  IssueCreateDialogOptions,
  SharedWorkspaceApi,
} from '@wegent/collaboration'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { X } from 'lucide-react'
import type { ReactNode } from 'react'
import { useCallback, useMemo, useState, useSyncExternalStore } from 'react'
import { PersonalHomeIssueDetail } from './personalHomeIssueDetail'
import { ISSUE_ASSIGNMENTS_CHANGED } from './issueAssignmentEvents'
import type { PersonalHomeIssueDetailContext } from './WeworkPersonalHome'

/** Load an authorized Issue and reuse the board's complete detail and task workflow. */
export function PersonalHomeIssuePanel({
  api,
  issue,
  project,
  active,
  onUpdated,
  onOpenIssue,
  onClose,
  renderDetail,
  onCreateTask,
  refreshKey,
  presentation,
  locale = 'zh-CN',
  dialogOptions,
  normalizePastedFiles,
  onCreateError,
}: PersonalHomeIssueDetailContext & {
  api: SharedWorkspaceApi
  renderDetail(context: CollaborationIssueDetailRenderContext): ReactNode
  onCreateTask?(issue: CollaborationIssue): Promise<void> | void
  refreshKey: number
  locale?: CollaborationLocale
  dialogOptions?: IssueCreateDialogOptions
  normalizePastedFiles?(files: File[]): Promise<File[]>
  onCreateError?(message: string): void
}) {
  const { t } = useTranslation('common')
  const [childParentId, setChildParentId] = useState<string | null>(null)
  const messages = collaborationMessages[locale]
  const translate = useMemo(() => createCollaborationTranslator(locale), [locale])
  const scope = useMemo(
    () => new PersonalHomeIssueDetail(api, issue.id, String(project.id), project.project_store),
    [api, issue.id, project.id, project.project_store]
  )
  const [activation, setActivation] = useState({ active, revision: 0 })
  if (activation.active !== active) setActivation({ active, revision: activation.revision + 1 })
  const version = String(refreshKey) + ':' + activation.revision
  const subscribe = useCallback(
    (notify: () => void) =>
      active
        ? scope.subscribe({ notify, publish: onUpdated, summary: issue }, version)
        : () => undefined,
    [active, issue, onUpdated, scope, version]
  )
  const current = useSyncExternalStore(subscribe, scope.getSnapshot, scope.getSnapshot)
  const saveIssue = scope.save
  const confirmRead = scope.confirmRead
  const error = current?.failed ? (
    <div role="alert" className="p-5 text-sm text-error">
      {t('personalHome.detailFailed')}
      <ControlButton
        variant="unstyled"
        type="button"
        data-testid="personal-home-detail-retry"
        className="ml-2 min-h-11 underline md:min-h-8"
        onClick={() => void scope.reload()}
      >
        {t('standIn.reload')}
      </ControlButton>
    </div>
  ) : null
  if (!current?.detail) {
    const content = error ?? (
      <p role="status" className="p-5 text-sm text-text-muted">
        {t('personalHome.loading')}
      </p>
    )
    if (presentation !== 'drawer') return content
    return (
      <>
        <header className="flex items-center justify-between gap-2 border-b border-border p-4">
          <span className="truncate">{issue.title}</span>
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="cloud-todo-detail-close"
            aria-label={t('independentIssues.close')}
            onClick={onClose}
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-md md:h-8 md:w-8 hover:bg-muted"
          >
            <X className="h-4 w-4" />
          </ControlButton>
        </header>
        {content}
      </>
    )
  }
  const detail = current.detail
  const canAddChild = !detail.issue.invited_only && canEditCollaborationIssue(detail.issue)
  return (
    <InvitedIssuePanel
      key={detail.issue.id}
      issue={detail.issue}
      requestedIssueId={issue.id}
      onViewed={active && !current.failed ? reportInvitedIssueViewed : undefined}
      className="relative flex h-full min-h-0 flex-1 flex-col"
      data-testid="work-item-context-panel"
    >
      {error}
      {renderDetail({
        ...detail,
        api,
        project,
        onClose: () => onClose?.(),
        onChange: saveIssue,
        onRead: confirmRead,
        onOpenRelatedIssue: onOpenIssue,
        onAddChild: canAddChild ? () => setChildParentId(detail.issue.id) : undefined,
        onCreateTask: onCreateTask ? () => void onCreateTask(detail.issue) : undefined,
      })}
      {canAddChild && childParentId === detail.issue.id ? (
        <IssueCreate
          defaults={{
            status: projectStatuses(project, messages, translate)[0]?.id ?? 'inbox',
            tags: [],
            draftScope: `child:${detail.issue.id}`,
            parent: detail.issue,
          }}
          dialogOptions={{
            ...dialogOptions,
            suspended: Boolean(dialogOptions?.suspended) || !active,
          }}
          api={api}
          project={project}
          allIssues={detail.allIssues}
          messages={messages}
          translate={translate}
          normalizePastedFiles={normalizePastedFiles}
          onClose={() => setChildParentId(null)}
          onCreated={created => {
            setChildParentId(null)
            void scope.reload()
            window.dispatchEvent(new Event(ISSUE_ASSIGNMENTS_CHANGED))
            onOpenIssue(created)
          }}
          onError={() => onCreateError?.(messages.saveFailed)}
        />
      ) : null}
    </InvitedIssuePanel>
  )
}
