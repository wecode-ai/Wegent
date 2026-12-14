import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { AiChatModal } from './AiChatModal'
import { useStandInConversationModel } from './useStandInConversationModel'
import { selectedIssueRun, type IssueRunDraft } from './issueRunDraft'
import type { IssueResourceInvitation } from '@wegent/collaboration/platform'
import { useMemo, useSyncExternalStore, type ComponentProps } from 'react'
import { useWorkbench } from '@/features/workbench/useWorkbench'
import { useTranslation } from '@/hooks/useTranslation'
import { StandInDeviceSelect } from './StandInDeviceSelect'
import { StandInModelPicker } from './StandInComposer'
import { useStandInModels } from './useStandInModels'

export function IssueChat({
  settings,
  ...props
}: ComponentProps<typeof AiChatModal> & { settings?: IssueRunDraft['settings'] }) {
  const { services } = useWorkbench()
  const controls = useStandInConversationModel(
    services,
    settings ?? { enabled: false, version: 0, prompt: '', executionDeviceId: '' },
    Boolean(settings)
  )
  return (
    <AiChatModal
      {...props}
      resolveDeviceId={settings ? async () => settings.executionDeviceId : undefined}
      modelControls={settings ? controls : undefined}
    />
  )
}

export function IssueRunSettings({
  busy,
  resource,
  draft,
  onChange,
}: {
  busy: boolean
  resource: IssueResourceInvitation
  draft?: IssueRunDraft
  onChange(draft: IssueRunDraft): void
}) {
  const { services, state } = useWorkbench()
  const { t } = useTranslation('common')
  const source = useMemo(
    () =>
      createAsyncResource(
        'issue-local-device',
        async () => (await services.getLocalRuntimeSidebarIdentity?.())?.deviceId ?? ''
      ),
    [services]
  )
  const identity = useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot)
  const local = identity.data ?? ''
  const devices = state.devices ?? []
  const preferred = state.user?.preferences?.default_execution_target
  const current = selectedIssueRun(draft, resource)
  const executionDeviceId = current?.executionDeviceId || preferred || local
  const settings = current ?? { enabled: true, version: 0, prompt: '', executionDeviceId }
  const models = useStandInModels(services, settings, Boolean(executionDeviceId))
  return (
    <>
      <div className="flex min-w-0 max-w-full items-center gap-1">
        <span className="shrink-0 text-text-secondary">{t('standIn.device')}</span>
        <StandInDeviceSelect
          currentDeviceId={local}
          devices={devices}
          value={executionDeviceId}
          disabled={busy}
          testId="issue-run-device"
          onChange={deviceId => {
            if (deviceId !== executionDeviceId)
              onChange({
                resource,
                settings: { enabled: true, version: 0, prompt: '', executionDeviceId: deviceId },
              })
          }}
        />
      </div>
      <div className="flex min-w-0 max-w-full items-center gap-1">
        <span className="shrink-0 text-text-secondary">
          {t('workbench.harness_session_model_label')}
        </span>
        <StandInModelPicker
          draft={settings}
          models={models}
          disabled={busy || !executionDeviceId}
          buttonTestId="issue-run-model"
          menuClassName="z-critical"
          menuAlign="end"
          menuPlacement="above"
          onChange={update => onChange({ resource, settings: update(settings) })}
        />
      </div>
      {models.error && (
        <div role="alert" className="w-full text-sm text-destructive">
          {models.error}
        </div>
      )}
    </>
  )
}
