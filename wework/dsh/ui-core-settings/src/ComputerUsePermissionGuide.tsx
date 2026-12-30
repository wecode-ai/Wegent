import { SettingsGroup, SettingsRow } from '@/components/settings/settings-ui'
import {
  type ComputerUseStatus,
  openComputerUseAccessibilitySettings,
  openComputerUseScreenRecordingSettings,
  requestComputerUsePermissions,
  revealComputerUsePermissionApp,
  copyComputerUsePermissionAppPath,
} from '@/desktop/computerUse'
import { useTranslation } from '@/hooks/useTranslation'
import {
  CollapsiblePanel,
  CollapsibleRoot,
  CollapsibleTrigger,
} from '@wegent/collaboration/controls/Collapsible'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import weworkLogo from '../../../resources/icons/128x128.png'
import { Button } from '@wegent/collaboration/markdown/Button'
import { Check, ExternalLink, FolderSearch, MousePointer2, ScanEye, X } from 'lucide-react'
import { useState } from 'react'

type PermissionAction = 'request' | 'reveal' | 'permission' | 'panel_guide_copy'

interface GuideProps {
  status: ComputerUseStatus
  missing: boolean
  disabled: boolean
  perform: (kind: PermissionAction, action: () => Promise<void>) => Promise<void | false>
}

function controlPaneKey(status: ComputerUseStatus) {
  const mode = status.macPermissionMode ?? 'accessibility'
  return `workbench.computer_use_panel_guide_${mode.replace('-', '_')}`
}

export function ComputerUsePermissionGuide({ status, missing, disabled, perform }: GuideProps) {
  const { t } = useTranslation('common')
  const [expanded, setExpanded] = useState<boolean>()
  const [requested, setRequested] = useState(false)
  if (status.macPermissionMode === 'unsupported') return null
  const mode = status.macPermissionMode ?? 'accessibility'
  const pane = t(controlPaneKey(status))
  const open = expanded ?? missing
  const app = status.permissionAppName ?? t('workbench.computer_use_current_app')
  const request = async () => {
    setExpanded(true)
    setRequested((await perform('request', requestComputerUsePermissions)) !== false)
  }
  const permissionControl = (granted: boolean, control: boolean) => (
    <>
      {granted && (
        <span className="inline-flex items-center gap-1 text-xs font-medium text-text-secondary">
          <Check aria-hidden className="h-3.5 w-3.5" />
          {t('workbench.computer_use_permission_granted')}
        </span>
      )}
      {(!granted || open) && (
        <Button
          variant="outline"
          size="sm"
          type="button"
          data-testid={
            control
              ? 'computer-use-open-accessibility-settings-button'
              : 'computer-use-open-screen-recording-settings-button'
          }
          aria-label={
            control
              ? t('workbench.computer_use_open_control', { pane })
              : t('workbench.computer_use_open_recording')
          }
          disabled={disabled}
          onClick={() =>
            void perform(
              'permission',
              control
                ? openComputerUseAccessibilitySettings
                : openComputerUseScreenRecordingSettings
            )
          }
        >
          <ExternalLink aria-hidden className="h-3.5 w-3.5" />
          {t('workbench.computer_use_open_system_settings')}
        </Button>
      )}
    </>
  )
  return (
    <SettingsGroup className="mt-4">
      <CollapsibleRoot open={open} onOpenChange={setExpanded} className="px-4 py-2">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <CollapsibleTrigger
            className="w-auto min-w-0 font-medium text-text-primary"
            data-testid="computer-use-permission-guide-toggle"
          >
            {t('workbench.computer_use_guide')}
          </CollapsibleTrigger>
          {missing && (
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={disabled}
              data-testid="computer-use-request-permissions"
              onClick={() => void request()}
            >
              {t('workbench.computer_use_request_permissions')}
            </Button>
          )}
        </div>
        <CollapsiblePanel keepMounted={false}>
          <div className="space-y-3 pb-2 pt-1" data-testid="computer-use-permission-guide">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="min-w-0 flex-1 basis-56 break-words text-sm text-text-primary">
                {t('workbench.computer_use_select_app', { app })}
              </p>
              {status.permissionAppName && (
                <Button
                  type="button"
                  variant="outline"
                  size="sm"
                  disabled={disabled}
                  data-testid="computer-use-reveal-permission-app"
                  onClick={() => void perform('reveal', revealComputerUsePermissionApp)}
                >
                  <FolderSearch aria-hidden className="h-3.5 w-3.5" />
                  {t('workbench.computer_use_reveal_app')}
                </Button>
              )}
            </div>
            {missing && (
              <p role="status" className="text-xs leading-5 text-text-secondary">
                {t(
                  requested
                    ? 'workbench.computer_use_requested_hint'
                    : 'workbench.computer_use_request_hint'
                )}
              </p>
            )}
          </div>
        </CollapsiblePanel>
      </CollapsibleRoot>
      <SettingsRow
        label={pane}
        description={t(
          mode === 'app-protection'
            ? 'workbench.computer_use_app_protection_description'
            : 'workbench.computer_use_accessibility_permission_description'
        )}
      >
        {permissionControl(status.accessibilityPermissionGranted, true)}
      </SettingsRow>
      <SettingsRow
        label={t('workbench.computer_use_screen_recording_permission')}
        description={t('workbench.computer_use_screen_recording_permission_description')}
      >
        {permissionControl(status.screenRecordingPermissionGranted, false)}
      </SettingsRow>
    </SettingsGroup>
  )
}

type SetupProps = Omit<GuideProps, 'missing'> & { error: string | null }

export function ComputerUsePermissionSetup({ status, disabled, perform, error }: SetupProps) {
  const { t } = useTranslation('common')
  const [open, setOpen] = useState(false)
  const close = () => setOpen(false)
  return (
    <>
      <Button
        type="button"
        size="sm"
        variant="primary"
        className="shrink-0 self-center"
        data-testid="computer-use-setup"
        aria-haspopup="dialog"
        disabled={disabled}
        onClick={() => setOpen(true)}
      >
        {t('workbench.computer_use_setup')}
      </Button>
      {open && (
        <PermissionDialog
          status={status}
          disabled={disabled}
          perform={perform}
          error={error}
          close={close}
        />
      )}
    </>
  )
}

function PermissionDialog({
  status,
  disabled,
  perform,
  error,
  close,
}: SetupProps & { close: () => void }) {
  const { t } = useTranslation('common')
  const [copied, setCopied] = useState(false)
  const needsControl = !status.accessibilityPermissionGranted
  const permissions = [
    {
      id: 'control',
      name: t(controlPaneKey(status)),
      description: t('workbench.computer_use_setup_control'),
      icon: MousePointer2,
      granted: status.accessibilityPermissionGranted,
      action: openComputerUseAccessibilitySettings,
    },
    {
      id: 'recording',
      name: t('workbench.computer_use_panel_guide_screen'),
      description: t('workbench.computer_use_setup_capture'),
      icon: ScanEye,
      granted: status.screenRecordingPermissionGranted,
      action: openComputerUseScreenRecordingSettings,
    },
  ]
  return (
    <div className="fixed inset-0 z-[80] flex items-center justify-center bg-black/[0.13] backdrop-blur-sm">
      <DialogSurface
        onClose={close}
        onOutsidePress={close}
        initialFocus={'[data-testid="computer-use-setup-close"]'}
        render={
          <div
            data-testid="computer-use-setup-dialog"
            aria-labelledby="computer-use-setup-heading"
            aria-describedby="computer-use-setup-description"
            className="relative max-h-[92dvh] w-[min(600px,92vw)] overflow-auto rounded-[20px] border border-border bg-surface px-4 py-8 text-text-primary shadow-lg md:p-10"
          />
        }
      >
        <Button
          type="button"
          size="icon"
          variant="ghost"
          className="absolute left-3 top-3 rounded-full"
          data-testid="computer-use-setup-close"
          aria-label={t('workbench.close_dialog')}
          onClick={close}
        >
          <X aria-hidden />
        </Button>
        <img
          alt=""
          src={weworkLogo}
          className="mx-auto size-14 rounded-2xl bg-background shadow-sm"
        />
        <h2
          id="computer-use-setup-heading"
          className="mt-4 text-center text-heading-lg font-semibold tracking-tight"
        >
          {t('workbench.computer_use_setup_title')}
        </h2>
        <div
          id="computer-use-setup-description"
          className="mt-3 text-center text-sm leading-5 text-text-secondary"
        >
          <p>{t('workbench.computer_use_setup_description')}</p>
          {status.permissionAppName && (
            <>
              <p className="break-words">
                {t('workbench.computer_use_setup_app', { app: status.permissionAppName })}
              </p>
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="mt-2"
                disabled={disabled}
                data-testid="computer-use-setup-copy-path"
                onClick={async () => {
                  setCopied(false)
                  setCopied(
                    (await perform('panel_guide_copy', copyComputerUsePermissionAppPath)) !== false
                  )
                }}
              >
                {t('workbench.computer_use_panel_guide_copy_path')}
              </Button>
              {copied && <p role="status">{t('workbench.computer_use_panel_guide_paste')}</p>}
            </>
          )}
        </div>
        <div className="mt-7 space-y-4">
          {permissions.map(({ id, name, description, granted, icon: Icon, action }) => {
            const next = !granted && (id === 'control' || !needsControl)
            return (
              <div
                key={id}
                data-testid={`computer-use-setup-${id}`}
                className="flex min-h-20 items-center gap-3 rounded-[20px] border border-border/70 bg-background/40 px-3 py-4 shadow-md md:gap-5 md:px-5"
              >
                <div
                  className={`grid size-10 shrink-0 place-items-center rounded-xl ${next ? 'bg-focus/10 text-focus' : 'bg-muted text-text-secondary'}`}
                >
                  <Icon aria-hidden className="size-6" />
                </div>
                <div className="min-w-0 flex-1">
                  <h3 className="text-lg font-semibold">{name}</h3>
                  <p className="mt-0.5 text-sm leading-5 text-text-secondary">{description}</p>
                </div>
                {granted ? (
                  <span
                    role="status"
                    className="inline-flex items-center gap-1 text-sm text-text-secondary"
                  >
                    <Check aria-hidden className="size-4" />
                    {t('workbench.computer_use_permission_granted')}
                  </span>
                ) : (
                  <Button
                    type="button"
                    size="sm"
                    className="rounded-full md:min-h-7 md:px-4"
                    variant={next ? 'primary' : 'secondary'}
                    disabled={disabled}
                    aria-label={t('workbench.computer_use_setup_allow_pane', { pane: name })}
                    aria-description={t('workbench.computer_use_open_system_settings')}
                    data-testid={`computer-use-setup-allow-${id}`}
                    onClick={() => void perform('permission', action)}
                  >
                    {t('workbench.computer_use_setup_allow')}
                  </Button>
                )}
              </div>
            )
          })}
        </div>
        {error && (
          <div role="alert" className="mt-3 text-sm text-destructive">
            {error}
          </div>
        )}
      </DialogSurface>
    </div>
  )
}
