import { AssistantMarkdown } from '@/components/chat/AssistantMarkdown'
import { useRuntimeConversationSnapshot } from '@/features/workbench/useRuntimeConversationSnapshot'
import { useCallback, useMemo, useState, useSyncExternalStore, type ReactNode } from 'react'
import { ArrowRight, LoaderCircle, RotateCw } from 'lucide-react'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import type {
  StandInExecutorApi,
  StandInGhostRevision,
  StandInLearningReport,
  StandInLearningResult,
} from '@/api/standIn'
import { useTranslation } from '@/hooks/useTranslation'
import { getStandInErrorMessage } from '@/lib/stand-in-error-message'
import { Button } from '@wegent/collaboration/markdown/Button'
import { StandInReviewAdoption, StandInReviewUndo } from './StandInReviewAdoption'
import { standInReviewCandidate, standInReviewSummary } from './standInReviewText'
import { useReferencedTeamPrompt } from './useReferencedTeamPrompt'
import { StandInLearningDimensions } from './StandInLearningDimensions'
import { StandInSettingsError } from './StandInSettingsLayout'

function LearningSummary({
  report,
  identityName,
  refresh,
  onViewProposal,
}: {
  report: StandInLearningReport
  identityName: string
  refresh: ReactNode
  onViewProposal?: () => void
}) {
  const { t, i18n } = useTranslation('common')
  const language = i18n.resolvedLanguage
  const number = new Intl.NumberFormat(language, { maximumFractionDigits: 1 })
  const date = new Intl.DateTimeFormat(language, { dateStyle: 'medium', timeStyle: 'short' })
  const { latest } = report
  const excludedCount = latest?.excludedCount ?? 0
  const outcome = (result: StandInLearningResult) => {
    if (result.status !== 'unchanged') return null
    if (result.blockedBy) return t(`standIn.workspace.learning_report.outcome.${result.blockedBy}`)
    return result.baselineScore != null && result.baselineScore === result.candidateScore
      ? t('standIn.workspace.learning_report.outcome.tie')
      : null
  }
  const comparison = [
    ['baseline_score', latest?.baselineScore],
    ['candidate_score', latest?.candidateScore],
  ] as const
  const baseline = latest?.baselineScore
  const candidate = latest?.candidateScore
  const change = baseline != null && candidate != null ? candidate - baseline : null
  const unavailable = t('standIn.workspace.learning_report.unavailable')
  const formatScore = (value: number | null | undefined) =>
    value == null ? unavailable : number.format(value)
  const delta = new Intl.NumberFormat(language, {
    maximumFractionDigits: 1,
    signDisplay: 'exceptZero',
  })
  return (
    <section className="space-y-4 py-2 text-sm" data-testid="stand-in-learning-report">
      <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-1">
        <p className="min-w-0 break-words font-medium" data-testid="stand-in-learning-identity">
          {identityName}
        </p>
        {refresh}
      </div>
      <div className="space-y-4 rounded-xl bg-muted p-4">
        {latest && (
          <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
            <h3 className="text-base font-medium">
              {t('standIn.workspace.learning_report.comparison')}
            </h3>
            {change != null && (
              <span
                className="font-medium tabular-nums"
                data-testid="stand-in-learning-score-change"
              >
                {t('standIn.workspace.learning_report.score_change', {
                  points: delta.format(change),
                })}
              </span>
            )}
          </div>
        )}
        {!latest && (
          <p className="text-text-secondary">
            {report.independentCases == null
              ? t('standIn.workspace.learning_report.empty')
              : t('standIn.workspace.learning_report.case_progress', {
                  total: report.independentCases,
                })}
          </p>
        )}
        <div className="relative">
          <dl className={change == null ? 'grid grid-cols-2 gap-3' : 'grid grid-cols-2 gap-10'}>
            {comparison.map(([key, value], index) => (
              <div key={key}>
                <dt className="text-text-secondary">
                  {t(`standIn.workspace.learning_report.${key}`)}
                </dt>
                <dd className="mt-1">
                  <span
                    className={value == null ? 'text-text-secondary' : 'heading-lg tabular-nums'}
                    data-testid={`stand-in-learning-${key}`}
                  >
                    {formatScore(value)}
                  </span>
                  {value != null && (
                    <span
                      aria-hidden="true"
                      className="mt-2 block h-1 rounded-full bg-text-primary/10"
                    >
                      <span
                        className={
                          index === 1
                            ? 'block h-full rounded-full bg-text-primary'
                            : 'block h-full rounded-full bg-text-primary/50'
                        }
                        style={{ width: `${value}%` }}
                      />
                    </span>
                  )}
                </dd>
              </div>
            ))}
          </dl>
          {change != null && (
            <ArrowRight
              aria-hidden="true"
              className="pointer-events-none absolute left-1/2 top-1/2 size-4 -translate-x-1/2 -translate-y-1/2 text-text-secondary"
            />
          )}
        </div>
        {latest && (
          <p className="flex flex-wrap gap-x-2 border-t border-border pt-3 text-xs">
            <span className="font-medium">
              {outcome(latest) ?? t(`standIn.workspace.learning_report.status.${latest.status}`)}
            </span>
            <time className="text-text-secondary" dateTime={latest.evaluatedAt}>
              {t('standIn.workspace.learning_report.evaluated_at', {
                date: date.format(new Date(latest.evaluatedAt)),
              })}
            </time>
          </p>
        )}
        {excludedCount > 0 && (
          <p className="text-sm text-text-secondary" data-testid="stand-in-learning-excluded">
            {t('standIn.workspace.learning_report.excluded', { count: excludedCount })}
          </p>
        )}
        {latest?.blockReason && (
          <p
            className="break-words text-sm text-text-secondary"
            data-testid="stand-in-learning-block-reason"
          >
            {latest.blockReason}
          </p>
        )}
        {latest?.status === 'pending' && onViewProposal && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-11 md:min-h-8"
            data-testid="stand-in-learning-view-proposal"
            onClick={onViewProposal}
          >
            {t('standIn.workspace.learning_report.view_proposal')}
          </Button>
        )}
        {latest?.status === 'pending' && !onViewProposal && (
          <p className="text-xs text-text-secondary">
            {t('standIn.workspace.learning_report.pending_configuration_help')}
          </p>
        )}
        {!!latest?.dimensions?.length && <StandInLearningDimensions axes={latest.dimensions} />}
      </div>
      <dl className="grid grid-cols-2 gap-3 border-b border-border pb-4">
        <div>
          <dt className="text-text-secondary">
            {t('standIn.workspace.learning_report.current_score')}
          </dt>
          <dd
            className="mt-1 text-base font-medium tabular-nums"
            data-testid="stand-in-learning-current_score"
          >
            {formatScore(latest?.currentScore)}
          </dd>
          {latest?.currentScore == null && report.lastAcceptedScore != null && (
            <dd className="text-xs text-text-secondary">
              {t('standIn.workspace.learning_report.last_accepted_score', {
                score: formatScore(report.lastAcceptedScore),
              })}
            </dd>
          )}
        </div>
        <div>
          <dt className="text-text-secondary">
            {t('standIn.workspace.learning_report.iterations')}
          </dt>
          <dd
            className="mt-1 text-base font-medium tabular-nums"
            data-testid="stand-in-learning-iterations"
          >
            {number.format(report.iterations)}
          </dd>
        </div>
      </dl>
      {latest && (
        <p className="text-text-secondary">
          {latest.sampleCount != null
            ? t('standIn.workspace.learning_report.score_help', { count: latest.sampleCount })
            : latest.blockedBy && latest.checked
              ? t('standIn.workspace.learning_report.stopped', { count: latest.checked })
              : t('standIn.workspace.learning_report.no_score')}
        </p>
      )}
      {!!report.history?.length && (
        <section data-testid="stand-in-learning-history">
          <h3 className="font-medium">{t('standIn.workspace.learning_report.history')}</h3>
          <ol className="divide-y divide-border">
            {report.history.map(round => (
              <li
                key={round.id}
                className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-2"
                data-testid={`stand-in-learning-round-${round.iteration}`}
              >
                <div>
                  <p>
                    {t('standIn.workspace.learning_report.round', { number: round.iteration })} ·{' '}
                    {t(`standIn.workspace.learning_report.status.${round.status}`)}
                  </p>
                  {outcome(round) && (
                    <p className="text-xs text-text-secondary">{outcome(round)}</p>
                  )}
                  <time className="text-xs text-text-secondary" dateTime={round.evaluatedAt}>
                    {date.format(new Date(round.evaluatedAt))}
                  </time>
                </div>
                <div className="text-text-secondary tabular-nums">
                  {round.baselineScore == null && round.candidateScore == null
                    ? t('standIn.workspace.learning_report.unscored')
                    : t('standIn.workspace.learning_report.scores', {
                        before: formatScore(round.baselineScore),
                        after: formatScore(round.candidateScore),
                      })}
                  {report.revision?.id === round.id && (
                    <p className="text-xs">{t('standIn.workspace.learning_report.can_undo')}</p>
                  )}
                </div>
              </li>
            ))}
          </ol>
        </section>
      )}
    </section>
  )
}

export function StandInGhostRevisionPanel({
  api,
  userId,
  deviceId,
  roleId,
  identityName,
  requestLeave,
  pendingProposal,
  onReviewHistory,
  currentPrompt,
  version,
  teamRef,
  onApply,
  onUndo,
  onOpenConversation,
  conversationTaskId,
}: {
  api: StandInExecutorApi
  userId: number
  deviceId: string
  roleId?: string
  identityName: string
  conversationTaskId: string
  onReviewHistory(prompt: string): Promise<void>
  version: number
  currentPrompt: string
  teamRef?: string | null
  onUndo(): void
  onApply(before: string, after: string, expectedVersion?: number): Promise<number>
  onOpenConversation(): void
  requestLeave(action: () => void): void
  pendingProposal?: { id: string; open(): void }
}) {
  const { t } = useTranslation('common')
  const address = useMemo(
    () => ({ deviceId, taskId: conversationTaskId }),
    [deviceId, conversationTaskId]
  )
  const { messages, turns } = useRuntimeConversationSnapshot(address)
  const teamPrompt = useReferencedTeamPrompt(api, userId, deviceId, roleId ?? '@primary', teamRef)
  const effectivePrompt = teamPrompt.linked ? teamPrompt.prompt : currentPrompt
  const prompts = ['zh-CN', 'en'].map(lng =>
    t('standIn.workspace.learning_report.review_request', { lng })
  )
  const message = messages.findLast(
    item => item.role === 'user' && prompts.some(prompt => item.content.includes(prompt))
  )
  const prompt = message && prompts.find(value => message.content.includes(value))
  const request =
    message && prompt
      ? {
          message,
          baseline: message.content
            .slice(message.content.indexOf(prompt) + prompt.length)
            .replace(/^\n\n/, ''),
        }
      : undefined
  const reviewTurn = request?.message.turnId
    ? turns.findLast(turn => turn.id === request.message.turnId)
    : undefined
  const review = reviewTurn?.id
    ? messages.findLast(message => message.role === 'assistant' && message.turnId === reviewTurn.id)
    : undefined
  const candidate =
    reviewTurn?.status === 'done' && review?.content
      ? standInReviewCandidate(review.content, request?.baseline ?? '')
      : undefined
  const resource = useMemo(
    () =>
      createAsyncResource(JSON.stringify([userId, deviceId, roleId]), () =>
        api.learningReport(userId, deviceId, roleId)
      ),
    [api, userId, deviceId, roleId]
  )
  const [restoredVersion, setRestoredVersion] = useState(0)
  const reportVersion = Math.max(version, restoredVersion)
  const subscribe = useCallback(
    (listener: () => void) => resource.subscribe(listener, reportVersion),
    [resource, reportVersion]
  )
  const {
    data: report,
    status,
    error: loadError,
  } = useSyncExternalStore(subscribe, resource.getSnapshot, resource.getSnapshot)
  const revision = report?.revision
  const evaluatedAt = report?.latest?.evaluatedAt
  const showHistoryReview =
    !evaluatedAt ||
    reviewTurn?.startedAt == null ||
    reviewTurn.startedAt > Date.parse(evaluatedAt) ||
    (candidate != null && candidate !== request?.baseline)
  const [busy, setBusy] = useState(false)
  const [undoError, setUndoError] = useState<string | null>(null)
  const [starting, setStarting] = useState(false)
  const [runError, setRunError] = useState<string | null>(null)
  const [runNotice, setRunNotice] = useState<string | null>(null)
  const [previousTurn, setPreviousTurn] = useState<string | null | undefined>()
  const awaitingTurn = previousTurn !== undefined && previousTurn === (reviewTurn?.id ?? null)
  const reviewing =
    starting ||
    awaitingTurn ||
    reviewTurn?.status === 'pending' ||
    reviewTurn?.status === 'streaming'
  const runLearning = async () => {
    setStarting(true)
    setRunError(null)
    setRunNotice(null)
    try {
      const { status } = await api.runLearning(userId, deviceId, roleId)
      if (status === 'insufficient') {
        setPreviousTurn(reviewTurn?.id ?? null)
        await onReviewHistory(effectivePrompt ?? currentPrompt)
        return
      }
      const message = t(`standIn.workspace.learning_report.run_status.${status}`)
      if (status === 'disabled') setRunError(message)
      else setRunNotice(message)
    } catch (cause) {
      setPreviousTurn(undefined)
      setRunError(getStandInErrorMessage(cause))
    } finally {
      setStarting(false)
    }
  }
  const undo = async (reviewed: StandInGhostRevision) => {
    setBusy(true)
    setUndoError(null)
    try {
      const restored = await api.resolveProposal(
        userId,
        deviceId,
        reviewed.id,
        true,
        reviewed.version
      )
      setRestoredVersion(restored.version)
      onUndo()
    } catch (cause) {
      setUndoError(getStandInErrorMessage(cause))
    } finally {
      setBusy(false)
    }
  }
  return (
    <div className="mt-2">
      {(status === 'idle' || status === 'loading') && (
        <p role="status" className="text-sm text-text-secondary">
          {t('standIn.loading')}
        </p>
      )}
      <StandInSettingsError
        error={loadError === undefined ? null : getStandInErrorMessage(loadError)}
        retry={{ testId: 'stand-in-ghost-revision-retry', onClick: () => void resource.reload() }}
      />
      <StandInSettingsError error={undoError} />
      <StandInSettingsError error={runError} />
      {runNotice && (
        <p
          role="status"
          className="text-sm text-text-secondary"
          data-testid="stand-in-learning-run-notice"
        >
          {runNotice}
        </p>
      )}
      {reviewing && (
        <div
          className="flex items-center gap-2 py-2 text-sm"
          data-testid="stand-in-review-progress"
        >
          <LoaderCircle aria-hidden="true" className="size-4 motion-safe:animate-spin" />
          <span role="status">
            {t('standIn.workspace.learning_report.' + (starting ? 'submitting' : 'reviewing'))}
          </span>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            data-testid="stand-in-review-open-chat"
            onClick={onOpenConversation}
          >
            {t('standIn.workspace.learning_report.open_conversation')}
          </Button>
        </div>
      )}
      {!awaitingTurn && (reviewTurn?.status === 'failed' || reviewTurn?.status === 'cancelled') && (
        <StandInSettingsError
          error={reviewTurn.error || t('standIn.workspace.learning_report.interrupted')}
        />
      )}
      {teamPrompt.error != null && (
        <StandInSettingsError
          error={getStandInErrorMessage(teamPrompt.error)}
          retry={{ testId: 'stand-in-review-team-retry', onClick: teamPrompt.retry }}
        />
      )}
      {!reviewing && candidate != null && request && candidate !== request.baseline && (
        <StandInReviewAdoption
          key={request.message.id}
          name={identityName}
          baseline={request.baseline}
          current={effectivePrompt}
          candidate={candidate}
          version={version}
          receiptKey={JSON.stringify([
            'stand-in-review-receipt',
            userId,
            deviceId,
            roleId,
            request.message.id,
          ])}
          linked={teamPrompt.linked}
          requestLeave={requestLeave}
          reload={onUndo}
          save={onApply}
        />
      )}
      {candidate === null && (
        <StandInSettingsError error={t('standIn.workspace.learning_report.invalid_patch')} />
      )}
      {!awaitingTurn && showHistoryReview && review?.content && (
        <section data-testid="stand-in-history-review" className="mt-3">
          <AssistantMarkdown
            content={standInReviewSummary(review.content)}
            isStreaming={reviewing}
          />
        </section>
      )}
      {report && (
        <LearningSummary
          report={report}
          identityName={identityName}
          onViewProposal={
            status === 'ready' && pendingProposal?.id === report.latest?.pendingProposalId
              ? pendingProposal?.open
              : undefined
          }
          refresh={
            <div className="flex flex-wrap gap-2">
              <Button
                type="button"
                size="sm"
                variant="outline"
                className="min-h-11 md:min-h-8"
                data-testid="stand-in-learning-run-now"
                disabled={reviewing || busy || !teamPrompt.ready}
                onClick={() => void runLearning()}
              >
                {t(
                  reviewing
                    ? 'standIn.workspace.learning_report.in_progress'
                    : 'standIn.workspace.learning_report.run_now'
                )}
              </Button>
              <Button
                type="button"
                size="sm"
                variant="ghost"
                className="min-h-11 md:min-h-8"
                data-testid="stand-in-learning-report-refresh"
                disabled={busy || status === 'loading'}
                onClick={() => {
                  setRunNotice(null)
                  void resource.reload()
                }}
              >
                <RotateCw aria-hidden="true" className="size-4" />
                {t('standIn.workspace.learning_report.refresh')}
              </Button>
            </div>
          }
        />
      )}
      {status === 'ready' && revision && (
        <div
          className="mt-4 space-y-2 border-t border-border py-3 text-sm"
          data-testid="stand-in-ghost-revision"
        >
          <h3 className="font-medium">{t('standIn.workspace.ghost_revision')}</h3>
          <StandInReviewUndo
            current={revision.after}
            previous={revision.before}
            testId="stand-in-ghost-revision-undo"
            disabled={busy}
            onConfirm={() => requestLeave(() => void undo(revision))}
          />
        </div>
      )}
    </div>
  )
}
