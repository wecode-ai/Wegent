import {
  standInOutboundApproval,
  type StandInHandlingPolicy,
  type StandInOutboundApproval,
} from '@/api/personalStandIn'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { SettingsRow } from '@/components/settings/settings-ui'
import {
  SelectContent,
  SelectItem,
  SelectRoot,
  SelectTrigger,
} from '@wegent/collaboration/controls/SelectParts'
import { useTranslation } from '@/hooks/useTranslation'
import { useState } from 'react'

const OUTBOUND_MODES: StandInOutboundApproval[] = ['manual', 'ai', 'automatic']
const OUTBOUND_RANK: Record<StandInOutboundApproval, number> = {
  manual: 0,
  ai: 1,
  automatic: 2,
}

export function StandInReplyAuthorization({
  name,
  policy,
  disabled,
  testId,
  email = false,
  onChange,
}: {
  name: string
  policy: StandInHandlingPolicy
  disabled: boolean
  testId: string
  email?: boolean
  onChange(policy: StandInHandlingPolicy): void
}) {
  const { t } = useTranslation('common')
  const current = standInOutboundApproval(policy)
  const [pendingMode, setPendingMode] = useState<StandInOutboundApproval | null>(null)
  const applyMode = (mode: StandInOutboundApproval) => {
    onChange({
      ...policy,
      outboundApproval: mode,
      askBeforeAct: mode === 'manual',
    })
  }
  return (
    <>
      <SettingsRow className="px-0" label={t('standIn.authorization.outbound_approval')}>
        <SelectRoot
          value={current}
          disabled={disabled}
          onValueChange={next => {
            if (next !== 'manual' && next !== 'ai' && next !== 'automatic') return
            if (next === current) return
            if (OUTBOUND_RANK[next] > OUTBOUND_RANK[current]) {
              setPendingMode(next)
            } else {
              applyMode(next)
            }
          }}
        >
          <SelectTrigger
            aria-label={t('standIn.authorization.for_source', { name })}
            data-testid={`${testId}-confirm-replies`}
          >
            {t(`standIn.authorization.mode_${current}`)}
          </SelectTrigger>
          <SelectContent>
            {OUTBOUND_MODES.map(mode => (
              <SelectItem key={mode} value={mode} data-testid={`${testId}-confirm-replies-${mode}`}>
                {t(`standIn.authorization.mode_${mode}`)}
              </SelectItem>
            ))}
          </SelectContent>
        </SelectRoot>
      </SettingsRow>
      <ConfirmDialog
        open={pendingMode !== null}
        title={t(
          pendingMode === 'automatic'
            ? 'standIn.authorization.allow_automatic_title'
            : 'standIn.authorization.allow_title'
        )}
        description={t(
          pendingMode === 'automatic'
            ? email
              ? 'standIn.authorization.allow_automatic_description_email'
              : 'standIn.authorization.allow_automatic_description'
            : email
              ? 'standIn.authorization.allow_description_email'
              : 'standIn.authorization.allow_description',
          { name }
        )}
        cancelLabel={t('standIn.cancel')}
        confirmLabel={t(
          pendingMode === 'automatic'
            ? 'standIn.authorization.allow_automatic'
            : 'standIn.authorization.allow'
        )}
        cancelTestId={`${testId}-keep-confirmation`}
        confirmTestId={`${testId}-allow-replies`}
        dialogTestId={`${testId}-authorization-dialog`}
        confirmDisabled={disabled}
        onClose={() => setPendingMode(null)}
        onConfirm={() => {
          if (disabled || !pendingMode) return
          applyMode(pendingMode)
          setPendingMode(null)
        }}
      />
    </>
  )
}
