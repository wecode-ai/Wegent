import type {
  ProjectCoordinationBinding,
  ProjectCoordinationProcessing,
  StandInExecutorApi,
} from '@/api/standIn'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { useTranslation } from '@/hooks/useTranslation'
import { getStandInErrorMessage } from '@/lib/stand-in-error-message'
import type { ProjectChatClient } from '@wegent/chat-core'
import { formatIssueTimestamp } from '@wegent/collaboration'
import { defaultInitiativePolicy, type InitiativePolicy } from '@wegent/collaboration/automation'
import {
  CollapsiblePanel,
  CollapsibleRoot,
  CollapsibleTrigger,
} from '@wegent/collaboration/controls/Collapsible'
import { InitiativeSettings } from './InitiativeSettings'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { useMemo, useState, useSyncExternalStore } from 'react'
import { createProjectCoordinationResource } from './projectCoordinationResource'

type ProjectCoordinationPanelProps = {
  api: StandInExecutorApi
  projectChatClient?: ProjectChatClient
  userId: number
  deviceId: string
  localDeviceId: string
  deviceNamesById: Readonly<Record<string, string>>
  projectId: string
  projectStore: 'local' | 'cloud'
  groupId: string
  leaderName?: string
  onOpenIssue(issueId: string): void
}

export function ProjectCoordinationPanel(props: ProjectCoordinationPanelProps) {
  const [owner, setOwner] = useState({ api: props.api, revision: 0 })
  if (owner.api !== props.api) setOwner({ api: props.api, revision: owner.revision + 1 })
  const key = JSON.stringify([
    owner.revision,
    props.userId,
    props.deviceId,
    props.projectId,
    props.projectStore,
    props.groupId,
  ])
  return <ProjectCoordinationPanelContent key={key} {...props} />
}

function ProjectCoordinationPanelContent({
  api,
  projectChatClient,
  userId,
  deviceId,
  localDeviceId,
  deviceNamesById,
  projectId,
  projectStore,
  groupId,
  leaderName,
  onOpenIssue,
}: ProjectCoordinationPanelProps) {
  const { t } = useTranslation('common')
  const { t: initiative } = useTranslation('initiative')
  const [error, setError] = useState<{ receipt: unknown; message: string }>()
  const [actionError, setActionError] = useState<string>()
  const [pending, setPending] = useState(false)
  const [takeover, setTakeover] = useState<ProjectCoordinationBinding | null>(null)
  const [draft, setDraft] = useState<{ generation: string | null; policy: InitiativePolicy }>()
  const [expanded, setExpanded] = useState(false)
  const target = useMemo(
    () => ({ projectId, projectStore, groupId }),
    [projectId, projectStore, groupId]
  )
  const resource = useMemo(
    () => createProjectCoordinationResource(api, userId, deviceId, target, projectChatClient),
    [api, userId, deviceId, target, projectChatClient]
  )
  const snapshot = useSyncExternalStore(
    resource.subscribe,
    resource.getSnapshot,
    resource.getSnapshot
  )
  const state = snapshot.data?.state
  const processing = snapshot.data?.processing
  const readError = snapshot.error ?? snapshot.data?.processingError
  const displayedError =
    error && error.receipt === snapshot.data
      ? error.message
      : snapshot.status === 'error' || readError !== undefined
        ? getStandInErrorMessage(readError)
        : undefined
  const binding = state?.binding
  const mine = snapshot.data?.mine
  const generation = binding?.generation ?? null
  const saved = binding?.initiative ?? defaultInitiativePolicy(binding ? 'reactive' : 'autonomous')
  const editing = draft && draft.generation === generation
  const policy = editing
    ? draft.policy
    : binding && !mine && (binding.enabled || binding.userId !== userId)
      ? defaultInitiativePolicy()
      : saved
  const planning = mine && saved.mode !== 'reactive'
  const scope = [
    initiative(policy.mode),
    policy.mode !== 'reactive' &&
      t(
        policy.includeExistingIssues
          ? 'standIn.project_coordinator.existing'
          : 'standIn.project_coordinator.new_only'
      ),
    policy.mode === 'autonomous' &&
      t(
        policy.allowCreateIssue
          ? 'standIn.project_coordinator.create_allowed'
          : 'standIn.project_coordinator.create_disabled'
      ),
  ]
    .filter(Boolean)
    .join(' · ')
  const deviceName = (id: string) =>
    id === localDeviceId
      ? t('standIn.current_device')
      : Object.hasOwn(deviceNamesById, id)
        ? deviceNamesById[id]
        : undefined
  const selectedDeviceName =
    deviceName(deviceId) ?? t('standIn.project_coordinator.selected_device')
  const ownerStatus = (owner: ProjectCoordinationBinding, selected: boolean) => {
    const ownerName = t(
      owner.userId === userId
        ? 'standIn.project_coordinator.coordination_self'
        : 'standIn.project_coordinator.coordination_member'
    )
    const device = selected
      ? selectedDeviceName
      : (deviceName(owner.deviceId) ?? t('standIn.project_coordinator.other_device'))
    return t('standIn.project_coordinator.coordination_owner', { owner: ownerName, device })
  }

  const update = async (enabled: boolean, takingOver = false) => {
    if (!state || pending) return
    setPending(true)
    setActionError(undefined)
    try {
      const result = await api.projectCoordination(userId, deviceId, target, {
        enabled,
        ...(enabled ? { initiative: policy } : {}),
        expectedGeneration: takingOver
          ? (takeover?.generation ?? null)
          : (binding?.generation ?? null),
        ...(takingOver ? { takeover: true } : {}),
      })
      resource.update(() => ({ state: result, mine: enabled }))
      setTakeover(null)
      setDraft(undefined)
      setExpanded(false)
      void resource.reload()
    } catch (cause) {
      setActionError(getStandInErrorMessage(cause))
      // A competing enable/takeover invalidates the displayed generation.
      void resource.reload()
    } finally {
      setPending(false)
    }
  }

  return (
    <div
      className="max-h-[45dvh] shrink-0 overflow-y-auto border-b border-border px-5 py-3 text-sm"
      data-testid="project-coordination-panel"
      aria-busy={pending}
    >
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">
          {t('standIn.project_coordinator.coordination', {
            leader: leaderName ?? t('standIn.project_coordinator.leader'),
          })}
        </span>
        <span className="min-w-0 flex-1 break-words text-text-muted" role="status">
          {!state
            ? t('standIn.loading')
            : !binding?.enabled
              ? t('standIn.project_coordinator.coordination_off')
              : ownerStatus(binding, mine === true)}
        </span>
        {state && (!binding?.enabled || !mine) && state.canEnable && (
          <ControlButton
            variant="primary"
            size="sm"
            type="button"
            data-testid="project-coordination-enable"
            disabled={pending}
            onClick={() => (binding?.enabled ? setTakeover(binding) : void update(true))}
            className="min-h-11 rounded-md bg-text-primary px-3 text-background disabled:opacity-40 md:min-h-8"
          >
            {t(
              binding?.enabled
                ? 'standIn.project_coordinator.takeover'
                : 'standIn.project_coordinator.enable_coordination'
            )}
          </ControlButton>
        )}
        {binding?.enabled && state?.canStop && (
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="project-coordination-stop"
            disabled={pending}
            onClick={() => void update(false)}
            className="min-h-11 rounded-md px-2 hover:bg-muted disabled:opacity-40 md:min-h-8"
          >
            {t('standIn.project_coordinator.stop_coordination')}
          </ControlButton>
        )}
        {mine && (
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="project-coordination-check"
            disabled={pending}
            className="min-h-11 rounded-md px-2 hover:bg-muted disabled:opacity-40 md:min-h-8"
            onClick={async () => {
              setPending(true)
              try {
                await resource.checkProcessing()
                setError(undefined)
              } catch (cause) {
                setError({
                  receipt: resource.getSnapshot().data,
                  message: getStandInErrorMessage(cause),
                })
              } finally {
                setPending(false)
              }
            }}
          >
            {t(
              planning
                ? 'standIn.project_coordinator.plan_now'
                : 'standIn.project_coordinator.check_coordination'
            )}
          </ControlButton>
        )}
      </div>
      {state?.canEnable && (
        <CollapsibleRoot open={expanded} onOpenChange={setExpanded}>
          <CollapsibleTrigger data-testid="project-coordination-settings">
            <span className="shrink-0">{initiative('mode')}</span>
            <span className="text-xs text-text-muted">{scope}</span>
            {editing && <span className="text-xs">{t('standIn.project_coordinator.unsaved')}</span>}
          </CollapsibleTrigger>
          <CollapsiblePanel keepMounted={false}>
            <InitiativeSettings
              scope="project"
              value={policy}
              disabled={pending}
              onChange={value => setDraft({ generation, policy: value })}
            />
            <p className="mt-1 text-xs text-text-muted">
              {t('standIn.project_coordinator.coordination_help')}
            </p>
            {editing && (
              <div className="mt-2 flex flex-wrap items-center justify-end gap-2">
                <ControlButton
                  type="button"
                  size="sm"
                  variant="unstyled"
                  disabled={pending}
                  className="min-h-11 px-2 md:min-h-8"
                  data-testid="project-coordination-discard"
                  onClick={() => setDraft(undefined)}
                >
                  {t('standIn.project_coordinator.discard')}
                </ControlButton>
                {mine ? (
                  <ControlButton
                    type="button"
                    size="sm"
                    variant="primary"
                    disabled={pending}
                    className="min-h-11 md:min-h-8"
                    data-testid="project-coordination-save"
                    onClick={() => void update(true)}
                  >
                    {t('standIn.project_coordinator.save')}
                  </ControlButton>
                ) : (
                  <span className="text-xs text-text-muted">
                    {t('standIn.project_coordinator.apply_on_enable')}
                  </span>
                )}
              </div>
            )}
          </CollapsiblePanel>
        </CollapsibleRoot>
      )}
      {processing && planning && !expanded && (
        <PlanningReview processing={processing} onOpenIssue={onOpenIssue} />
      )}
      {processing &&
        (!planning || processing.running) &&
        !processing.error &&
        !processing.dispatchFailed && (
          <p className="mt-1 text-xs text-text-muted">
            {t(
              processing.running
                ? 'standIn.project_coordinator.coordination_running'
                : 'standIn.project_coordinator.coordination_waiting'
            )}
          </p>
        )}
      {processing?.dispatchFailed && (
        <p role="alert" className="mt-2 text-error">
          {t(
            planning
              ? 'standIn.project_coordinator.planning_failed'
              : 'standIn.project_coordinator.coordination_dispatch_failed'
          )}
        </p>
      )}
      {(actionError || displayedError || processing?.error) && (
        <div role="alert" className="mt-2 text-error">
          <p>{actionError ?? displayedError ?? processing?.error}</p>
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="project-coordination-retry"
            className="min-h-11 underline md:min-h-8"
            onClick={() => void resource.reload()}
          >
            {t('standIn.reload')}
          </ControlButton>
        </div>
      )}
      {processing &&
        Object.values(processing.questions ?? {}).map(question => (
          <div key={question.issueId} className="mt-2 flex flex-wrap items-center gap-2">
            <p className="min-w-0 flex-1 break-words">{question.question}</p>
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid={`project-coordination-question-${question.issueId}`}
              className="min-h-11 underline md:min-h-8"
              onClick={() => onOpenIssue(question.issueId)}
            >
              {t('standIn.project_coordinator.answer_in_issue')}
            </ControlButton>
          </div>
        ))}
      <ConfirmDialog
        open={takeover !== null}
        pending={pending}
        title={t('standIn.project_coordinator.takeover_title')}
        description={
          takeover
            ? t('standIn.project_coordinator.takeover_help', {
                scope,
                current: ownerStatus(takeover, false),
                device: selectedDeviceName,
              })
            : undefined
        }
        cancelLabel={t('standIn.cancel')}
        confirmLabel={t('standIn.project_coordinator.takeover')}
        confirmTestId="project-coordination-takeover-confirm"
        onClose={() => setTakeover(null)}
        onConfirm={() => void update(true, true)}
      />
    </div>
  )
}

function PlanningReview({
  processing,
  onOpenIssue,
}: {
  processing: ProjectCoordinationProcessing
  onOpenIssue(issueId: string): void
}) {
  const { t } = useTranslation('common')
  const { t: initiative } = useTranslation('initiative')
  const { lastReview: review, lastReviewAt, nextReviewAt } = processing
  const issueId = review?.issueId
  return (
    <div
      aria-live="polite"
      className="mt-2 space-y-1.5 break-words border-t border-border pt-2"
      data-testid="project-coordination-review"
    >
      {!review && !processing.running && !processing.error && (
        <p className="text-xs text-text-muted">{t('standIn.project_coordinator.goals_hint')}</p>
      )}
      {review && (
        <>
          <p>
            <span className="text-xs text-text-secondary">
              {issueId && review.kind === 'create_issue'
                ? t('standIn.project_coordinator.issue_created')
                : t(`standIn.project_coordinator.review_${review.kind}`)}
            </span>
            {review.title && <span className="ml-2 font-medium">{review.title}</span>}
            {issueId && (
              <ControlButton
                type="button"
                variant="unstyled"
                className="ml-2 min-h-11 underline md:min-h-8"
                data-testid="project-coordination-open-issue"
                onClick={() => onOpenIssue(issueId)}
              >
                {t('standIn.project_coordinator.open_issue')}
              </ControlButton>
            )}
          </p>
          <p>{review.reason}</p>
          {review.description && (
            <p className="whitespace-pre-wrap text-text-secondary">{review.description}</p>
          )}
          {review.acceptance && (
            <p className="whitespace-pre-wrap">
              {t('standIn.project_coordinator.acceptance', { value: review.acceptance })}
            </p>
          )}
        </>
      )}
      <div className="flex flex-wrap gap-x-3 text-xs text-text-muted">
        {lastReviewAt && (
          <time dateTime={lastReviewAt}>
            {initiative('last', {
              time: formatIssueTimestamp(lastReviewAt),
            })}
          </time>
        )}
        {nextReviewAt && (
          <time dateTime={nextReviewAt}>
            {initiative('next', {
              time: formatIssueTimestamp(nextReviewAt),
            })}
          </time>
        )}
      </div>
    </div>
  )
}
