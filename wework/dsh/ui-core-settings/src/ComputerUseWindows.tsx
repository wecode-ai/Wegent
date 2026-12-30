import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import { SettingsGroup, SettingsRow, SettingsSwitch } from '@/components/settings/settings-ui'
import type { PreviewVerification } from '@/desktop/computerUse'
import { useTranslation } from '@/hooks/useTranslation'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Loader2 } from 'lucide-react'
import { useState } from 'react'

export function ComputerUseWindowsBackground({
  checked,
  disabled,
  onChange,
}: {
  checked: boolean
  disabled: boolean
  onChange: (enabled: boolean) => void
}) {
  const { t } = useTranslation('common')
  const [confirming, setConfirming] = useState(false)
  if (confirming && (!checked || disabled)) setConfirming(false)
  return (
    <SettingsRow
      label={t('workbench.computer_use_background_only')}
      description={
        checked
          ? t('workbench.computer_use_windows_background')
          : t('workbench.computer_use_windows_foreground')
      }
    >
      <SettingsSwitch
        data-testid="computer-use-background-only-toggle"
        aria-label={t('workbench.computer_use_background_only')}
        checked={checked}
        disabled={disabled}
        onCheckedChange={enabled => {
          if (enabled) onChange(true)
          else setConfirming(true)
        }}
      />
      <ConfirmDialog
        open={confirming}
        focusCancel
        title={t('workbench.computer_use_windows_confirm_title')}
        description={t('workbench.computer_use_windows_confirm_description')}
        cancelLabel={t('common.cancel')}
        confirmLabel={t('workbench.computer_use_windows_confirm')}
        dialogTestId="computer-use-windows-foreground-dialog"
        cancelTestId="computer-use-windows-foreground-cancel"
        confirmTestId="computer-use-windows-foreground-confirm"
        onClose={() => setConfirming(false)}
        onConfirm={() => {
          setConfirming(false)
          if (checked && !disabled) onChange(false)
        }}
      />
    </SettingsRow>
  )
}

export function ComputerUseWindowsCheck({
  disabled,
  verify,
}: {
  disabled: boolean
  verify: () => Promise<PreviewVerification | false>
}) {
  const { t } = useTranslation('common')
  const [result, setResult] = useState<'pending' | PreviewVerification | 'failure' | null>(null)
  const check = async () => {
    setResult('pending')
    const outcome = await verify()
    setResult(
      outcome === 'windows-declared' || outcome === 'windows-undeclared' ? outcome : 'failure'
    )
  }
  const pending = result === 'pending'
  return (
    <SettingsGroup className="mt-4">
      <SettingsRow
        label={t('workbench.computer_use_windows_check')}
        description={
          <>
            {t('workbench.computer_use_windows_check_description')}
            <div role="status" data-testid="computer-use-windows-check-status">
              {pending && t('workbench.computer_use_windows_check_pending')}
              {result === 'windows-declared' && t('workbench.computer_use_windows_declared')}
              {result === 'windows-undeclared' && t('workbench.computer_use_windows_undeclared')}
            </div>
          </>
        }
        error={result === 'failure' ? t('workbench.computer_use_windows_check_failed') : undefined}
      >
        <ControlButton
          type="button"
          variant="outline"
          size="sm"
          data-testid="computer-use-windows-check-button"
          disabled={disabled || pending}
          aria-busy={pending}
          onClick={() => void check()}
        >
          {pending && <Loader2 aria-hidden className="animate-spin" />}
          {t('workbench.computer_use_windows_check_action')}
        </ControlButton>
      </SettingsRow>
    </SettingsGroup>
  )
}
