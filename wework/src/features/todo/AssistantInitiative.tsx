import { formatIssueTimestamp } from '@wegent/collaboration'
import type { InitiativePolicy } from '@wegent/collaboration/automation'
import { assistantInitiative, type StandInIdentity } from '@/api/personalStandIn'
import type { StandInProcessingStatus } from '@/api/standIn'
import { useTranslation } from '@/hooks/useTranslation'
import { InitiativeSettings } from './InitiativeSettings'

export type AssistantPlanning = NonNullable<StandInProcessingStatus['planning']>

export function AssistantInitiative({
  identity,
  prompt,
  disabled,
  planning,
  onChange,
}: {
  identity: Pick<StandInIdentity, 'initiative' | 'enabled'>
  prompt?: string
  disabled: boolean
  planning?: AssistantPlanning[string]
  onChange(policy: InitiativePolicy): void
}) {
  const { t } = useTranslation('initiative')
  const policy = identity.initiative ?? assistantInitiative('reactive')
  const status = !identity.enabled
    ? t('paused')
    : !prompt?.trim()
      ? t('missing')
      : [
          planning?.lastReviewAt &&
            t('last', { time: formatIssueTimestamp(planning.lastReviewAt) }),
          planning?.nextReviewAt &&
            t('next', { time: formatIssueTimestamp(planning.nextReviewAt) }),
        ]
          .filter(Boolean)
          .join(' · ')
  return (
    <div className="space-y-2">
      <InitiativeSettings
        scope="assistant"
        value={policy}
        disabled={disabled}
        onChange={onChange}
      />
      {policy.mode !== 'reactive' && status && (
        <p
          className="text-xs text-text-secondary"
          data-testid="assistant-initiative-status"
          role="status"
        >
          {status}
        </p>
      )}
    </div>
  )
}
