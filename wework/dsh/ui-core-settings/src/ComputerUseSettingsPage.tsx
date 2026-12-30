import {
  type ComputerUseStatus,
  getComputerUseStatus,
  type PreviewVerification,
  resumeComputerUse,
  setComputerUseBackgroundOnly,
  setComputerUseEnabled,
  setComputerUsePreviewEnabled,
  verifyComputerUsePreview,
} from '@/desktop/computerUse'
import { computerUseStatusStore as activityStore } from '@/features/computer-use/computerUseStatusStore'
import { useTranslation } from '@/hooks/useTranslation'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Loader2, MonitorCog } from 'lucide-react'
import { useCallback, useRef, useState, useSyncExternalStore } from 'react'
import {
  SettingsGroup,
  SettingsPage,
  SettingsPageHeader,
  SettingsRow,
  SettingsSwitch,
} from '@/components/settings/settings-ui'
import { ComputerUseWindowsBackground, ComputerUseWindowsCheck } from './ComputerUseWindows'
import { ComputerUseAllowedApps } from './ComputerUseAllowedApps'
import {
  ComputerUsePermissionGuide,
  ComputerUsePermissionSetup,
} from './ComputerUsePermissionGuide'

function PreviewVerificationRow({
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
    setResult(outcome === 'ready' || outcome === 'foreground-only' ? outcome : 'failure')
  }
  return (
    <SettingsRow
      label={t('workbench.computer_use_preview_capture')}
      description={
        <>
          {t('workbench.computer_use_verify_preview_description')}
          <div role="status" data-testid="computer-use-verify-preview-status">
            {result === 'ready' && t('workbench.computer_use_verify_preview_success')}
            {result === 'foreground-only' &&
              t('workbench.computer_use_verify_preview_foreground_only')}
          </div>
        </>
      }
      error={result === 'failure' ? t('workbench.computer_use_verify_preview_failed') : undefined}
    >
      <ControlButton
        type="button"
        variant="outline"
        size="sm"
        data-testid="computer-use-verify-preview-button"
        disabled={disabled}
        aria-busy={result === 'pending'}
        onClick={() => void check()}
      >
        {result === 'pending' && <Loader2 aria-hidden className="animate-spin" />}
        {t('workbench.computer_use_verify_preview')}
      </ControlButton>
    </SettingsRow>
  )
}

export function ComputerUseSettingsPage() {
  const { t } = useTranslation('common')
  const [resource] = useState(() =>
    createAsyncResource('computer-use/status', getComputerUseStatus, {
      refreshIntervalMs: 2_000,
      refreshIntervalMode: 'after-settle',
    })
  )
  const snapshot = useSyncExternalStore(resource.subscribe, resource.getSnapshot)
  const status = snapshot.data
  const activity =
    useSyncExternalStore(activityStore.subscribe, activityStore.getSnapshot) ?? status
  const paused = status?.enabled && activity?.paused
  const stopping = Boolean(paused && activity.currentTool)
  const needsPermission = Boolean(
    status?.enabled &&
    status.requiresPermissions &&
    (!status.accessibilityPermissionGranted || !status.screenRecordingPermissionGranted)
  )
  const canVerifyPreview =
    snapshot.status !== 'error' &&
    status?.running &&
    status.accessibilityPermissionGranted &&
    status.screenRecordingPermissionGranted &&
    !paused &&
    !activity?.currentTool
  const loading = !snapshot.settled
  const [saving, setSaving] = useState(false)
  const pending = useRef(false)
  const [failure, setFailure] = useState<
    'save' | 'permission' | 'request' | 'reveal' | 'panel_guide_copy' | 'resume' | null
  >(null)
  const error = failure
    ? t(`workbench.computer_use_${failure}_failed`)
    : snapshot.status === 'error'
      ? t('workbench.computer_use_load_failed')
      : status?.enabled && status.error && !paused
        ? status.running
          ? t('workbench.computer_use_action_failed')
          : t('workbench.computer_use_start_failed')
        : null

  const mutate = useCallback(
    async <T extends ComputerUseStatus | PreviewVerification | void>(
      kind: NonNullable<typeof failure> | 'verify',
      operation: () => Promise<T>
    ): Promise<T | false> => {
      if (pending.current) return false
      pending.current = true
      setSaving(true)
      setFailure(null)
      try {
        const receipt = await operation()
        if (receipt && typeof receipt === 'object') resource.update(() => receipt)
        return receipt
      } catch (cause) {
        console.error('[Wework] Failed to update computer use:', cause)
        if (kind !== 'verify') setFailure(kind)
        return false
      } finally {
        pending.current = false
        setSaving(false)
      }
    },
    [resource]
  )
  const revoke = useCallback(
    (action: () => Promise<ComputerUseStatus>) => mutate('save', action),
    [mutate]
  )

  const appApprovals = status?.accessRevision !== undefined
  const stateLabel = () => {
    if (loading) return t('common.loading', '加载中...')
    if (!status || snapshot.status === 'error') return t('workbench.computer_use_load_failed')
    if (!status.supported) return t('workbench.computer_use_state_unavailable')
    if (paused) return t('workbench.computer_use_state_paused')
    if (needsPermission) return t('workbench.computer_use_state_waiting_permissions')
    if (status.running) return t('workbench.computer_use_state_running')
    if (!status.enabled) return t('workbench.computer_use_state_off')
    if (status.error) return t('workbench.computer_use_state_unavailable')
    return t('workbench.computer_use_state_waiting_permissions')
  }
  const stateDescription =
    status?.macPermissionMode === 'unsupported'
      ? t('workbench.computer_use_macos_unsupported')
      : stopping
        ? t('workbench.computer_use_stopping')
        : paused
          ? t('workbench.computer_use_paused_description')
          : needsPermission
            ? t('workbench.computer_use_permissions_hint')
            : activity?.currentTool
              ? t('workbench.computer_use_current_action', { action: activity.currentTool })
              : t('workbench.computer_use_description')

  return (
    <SettingsPage width="narrow" data-testid="computer-use-settings-page">
      <SettingsPageHeader
        title={t('workbench.computer_use_title')}
        description={t('workbench.computer_use_subtitle')}
      />

      <div className="mb-4 flex items-start gap-3 rounded-2xl border border-border bg-surface/70 px-4 py-3">
        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">
          <MonitorCog className="h-4 w-4" />
        </div>
        <div className="min-w-0 flex-1">
          <div className="text-sm font-medium text-text-primary">{stateLabel()}</div>
          <div className="mt-0.5 text-xs leading-4 text-text-secondary">{stateDescription}</div>
          {paused && (
            <ControlButton
              type="button"
              variant="primary"
              size="sm"
              className="mt-2"
              data-testid="computer-use-settings-resume"
              disabled={saving || stopping || !status.running}
              onClick={() =>
                void mutate('resume', () => activityStore.updateFrom(resumeComputerUse))
              }
            >
              {t('workbench.computer_use_resume')}
            </ControlButton>
          )}
        </div>
        {needsPermission && status?.supported && (
          <ComputerUsePermissionSetup
            status={status}
            disabled={saving || snapshot.status === 'error'}
            perform={mutate}
            error={
              failure === 'permission' ||
              failure === 'panel_guide_copy' ||
              snapshot.status === 'error'
                ? error
                : null
            }
          />
        )}
      </div>

      {error ? (
        <div
          role="alert"
          data-testid="computer-use-settings-error"
          className="mb-4 text-sm text-destructive wework:text-red-500"
        >
          {error}
        </div>
      ) : null}

      <SettingsGroup>
        <SettingsRow
          label={t('workbench.computer_use_enable')}
          description={
            !status || status.supported
              ? t('workbench.computer_use_enable_description')
              : t('workbench.computer_use_macos_only')
          }
          children={
            loading ? (
              <Loader2 className="h-4 w-4 animate-spin text-text-muted" />
            ) : (
              <SettingsSwitch
                data-testid="computer-use-enabled-toggle"
                checked={status?.enabled ?? false}
                disabled={saving || !status?.supported}
                onCheckedChange={enabled =>
                  void mutate('save', () => setComputerUseEnabled(enabled))
                }
                aria-label={t('workbench.computer_use_enable')}
              />
            )
          }
        />
        {status?.enabled && status.isWindows && typeof status.backgroundOnly === 'boolean' && (
          <ComputerUseWindowsBackground
            checked={status.backgroundOnly}
            disabled={saving || Boolean(activity?.currentTool) || snapshot.status === 'error'}
            onChange={enabled => void mutate('save', () => setComputerUseBackgroundOnly(enabled))}
          />
        )}
        {status?.enabled && !status.isWindows && typeof status.backgroundOnly === 'boolean' && (
          <SettingsRow
            label={t('workbench.computer_use_background_only')}
            description={
              activity?.currentTool
                ? t('workbench.computer_use_background_busy')
                : t('workbench.computer_use_background_description')
            }
          >
            <SettingsSwitch
              data-testid="computer-use-background-only-toggle"
              checked={status.backgroundOnly}
              disabled={saving || Boolean(activity?.currentTool)}
              aria-label={t('workbench.computer_use_background_only')}
              onCheckedChange={enabled =>
                void mutate('save', () => setComputerUseBackgroundOnly(enabled))
              }
            />
          </SettingsRow>
        )}
        {status?.enabled && typeof status.previewEnabled === 'boolean' && (
          <SettingsRow
            label={t('workbench.computer_use_preview')}
            description={t('workbench.computer_use_preview_description')}
          >
            <SettingsSwitch
              data-testid="computer-use-preview-toggle"
              checked={status.previewEnabled}
              disabled={saving}
              aria-label={t('workbench.computer_use_preview')}
              onCheckedChange={enabled =>
                void mutate('save', () => setComputerUsePreviewEnabled(enabled))
              }
            />
          </SettingsRow>
        )}
        <SettingsRow
          label={t('workbench.computer_use_approval')}
          description={t(
            appApprovals
              ? 'workbench.computer_use_approval_description'
              : 'workbench.computer_use_task_review_description'
          )}
          children={
            <span className="rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium text-text-secondary">
              {t(
                appApprovals
                  ? 'workbench.computer_use_approval_writes'
                  : 'workbench.computer_use_task_review'
              )}
            </span>
          }
        />
      </SettingsGroup>
      {status?.requiresPermissions && (
        <ComputerUsePermissionGuide
          key={status.enabled ? 'enabled' : 'disabled'}
          status={status}
          missing={needsPermission}
          disabled={saving || !status.supported || snapshot.status === 'error'}
          perform={mutate}
        />
      )}
      {status?.isWindows && status.enabled && status.previewEnabled && (
        <ComputerUseWindowsCheck
          key={canVerifyPreview ? 'ready' : 'unavailable'}
          disabled={saving || !canVerifyPreview}
          verify={() => mutate('verify', verifyComputerUsePreview)}
        />
      )}
      {status?.requiresPermissions && status.enabled && status.previewEnabled && (
        <SettingsGroup className="mt-4">
          <PreviewVerificationRow
            key={canVerifyPreview ? 'ready' : 'unavailable'}
            disabled={saving || !canVerifyPreview}
            verify={() => mutate('verify', verifyComputerUsePreview)}
          />
        </SettingsGroup>
      )}
      {status?.accessRevision !== undefined && (
        <ComputerUseAllowedApps
          key={status.accessRevision}
          disabled={saving || snapshot.status === 'error'}
          revoke={revoke}
        />
      )}
    </SettingsPage>
  )
}
