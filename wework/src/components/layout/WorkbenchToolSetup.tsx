import { useId, useRef, useState } from 'react'
import { ArrowLeft, ChevronRight, Settings2, SquareTerminal } from 'lucide-react'
import { TextField } from '@wegent/collaboration/controls/TextField'
import { Textarea } from '@wegent/collaboration/controls/Textarea'
import { controlOption } from '@wegent/collaboration/controls/recipes'
import { Button } from '@wegent/collaboration/markdown/Button'
import { useTranslation } from '@/hooks/useTranslation'
import {
  matchesProviderDevice,
  notifyProviderModelsChanged,
  providerArguments,
  publishProviderChange,
} from '@/features/model-settings/localModelSettings'
import { navigateTo } from '@/lib/navigation'
import {
  getRuntimeProvider,
  resolveRuntimeProviderExtension,
  type ConversationExecutionTool,
  type ManagedProviderSaveInput,
} from '@/providers'
import {
  toolForModelSetup,
  useToolSetupItems,
  type WorkbenchHarnessSelectorProps,
} from './useToolMenuItems'

type SetupPage = 'directory' | 'opencode' | 'custom'

interface SetupProps {
  menu: WorkbenchHarnessSelectorProps & { closeParent(): void }
  onBack(): void
  onChoose(tool: ConversationExecutionTool): void
}

function notifyConnected(deviceId: string) {
  publishProviderChange({ deviceId })
  notifyProviderModelsChanged(deviceId)
}

async function connectTool(deviceId: string | null | undefined, input: ManagedProviderSaveInput) {
  const manager = resolveRuntimeProviderExtension('instanceManagement')
  const inventory = await manager.listInstances()
  const local = inventory.device_id
  if (!local || (deviceId && !matchesProviderDevice(deviceId, local))) {
    return { error: 'workbench.tool_device_changed' } as const
  }
  const existing = manager.capabilities(input.kind).connectInstalled
    ? inventory.provider_instances?.find(tool => tool.kind === input.kind)
    : undefined
  const tool = existing?.available
    ? existing
    : await manager.saveInstance({
        ...input,
        id: existing?.error === 'not_configured' ? undefined : existing?.id,
      })
  if (!tool.available) {
    if (tool.error === 'executable_not_found') {
      return { error: manager.missingExecutableKey(input.kind) } as const
    }
    return {
      error:
        tool.error === 'connection_timed_out'
          ? 'workbench.conversation_provider_timed_out'
          : 'workbench.conversation_provider_probe_failed',
    } as const
  }
  notifyConnected(local)
  return { id: getRuntimeProvider(tool.runtime).modelPolicy.resolveToolIdForInstance(tool) }
}

export function WorkbenchToolSetup({ menu, onChoose, onBack }: SetupProps) {
  const { t } = useTranslation('common')
  const [page, setPage] = useState<SetupPage>('directory')
  const [saving, setSaving] = useState(false)
  const [failure, setFailure] = useState<string>()
  const [connected, setConnected] = useState<string>()
  const [label, setLabel] = useState('')
  const [executable, setExecutable] = useState('')
  const [args, setArgs] = useState('')
  const formId = useId()
  const actions = useToolSetupItems(menu, () => setPage('opencode'), menu.closeParent)
  const modelSetup = toolForModelSetup(menu)
  const custom = page === 'custom'
  const destination = connected ? menu.toolIndex?.get(connected) : undefined
  const applied = useRef(false)
  const openSettings = (path: string) => {
    menu.closeParent()
    navigateTo(path)
  }
  const back = () => {
    if (page === 'directory' || connected) return onBack()
    setFailure(undefined)
    setPage('directory')
  }
  async function connect() {
    if (saving || connected || !menu.setup) return
    setSaving(true)
    setFailure(undefined)
    try {
      const result = await connectTool(
        menu.deviceId,
        custom
          ? {
              kind: resolveRuntimeProviderExtension('instanceManagement').customKind,
              label,
              executable,
              args: providerArguments(args),
            }
          : { kind: 'opencode' }
      )
      if (result.id !== undefined) setConnected(result.id)
      else setFailure(t(result.error))
    } catch {
      setFailure(t('workbench.conversation_provider_save_failed'))
    } finally {
      setSaving(false)
    }
  }
  return (
    <section className="flex min-h-0 w-full flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-border/60 p-2">
        <Button
          type="button"
          data-testid="workbench-tool-setup-back"
          variant="ghost"
          size="icon"
          disabled={saving}
          aria-label={t('workbench.tool_back')}
          onClick={back}
        >
          <ArrowLeft className="size-4" aria-hidden />
        </Button>
        <h3 className="text-base font-medium">
          {t(
            custom
              ? 'workbench.conversation_provider_add_acp'
              : page === 'opencode'
                ? 'workbench.harness_setup_opencode'
                : 'workbench.tool_add'
          )}
        </h3>
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-3">
        {!menu.setup ? (
          <p className="text-sm text-text-secondary">{t('workbench.tool_remote_hint')}</p>
        ) : connected ? (
          <div role="status" className="space-y-3 text-sm text-text-secondary">
            {destination?.preferredModel ? (
              <span
                ref={node => {
                  // Consume the connection only while this picker still owns the request.
                  if (!node || applied.current) return
                  applied.current = true
                  onChoose(destination)
                }}
              >
                {destination.label}
              </span>
            ) : (
              <>
                <p>{t('workbench.tool_wait_models')}</p>
                <Button
                  type="button"
                  variant="outline"
                  data-testid="workbench-tool-refresh"
                  disabled={menu.loadingModels || !menu.refreshModels}
                  onClick={menu.refreshModels}
                >
                  {t('workbench.conversation_provider_retry')}
                </Button>
              </>
            )}
          </div>
        ) : page === 'directory' ? (
          <>
            <p className="px-2 pb-2 text-sm text-text-secondary">{t('workbench.tool_add_hint')}</p>
            {actions.map(action => (
              <Button
                key={action.testId}
                type="button"
                variant="unstyled"
                className={controlOption}
                data-testid={action.testId}
                onClick={action.onSelect}
              >
                {action.icon && <action.icon className="size-4" aria-hidden />}
                {action.label}
                <ChevronRight className="ml-auto size-4 text-text-secondary" aria-hidden />
              </Button>
            ))}
            <Button
              type="button"
              variant="unstyled"
              className={controlOption}
              data-testid="workbench-tool-add-acp"
              onClick={() => setPage('custom')}
            >
              <SquareTerminal className="size-4" aria-hidden />
              {t('workbench.conversation_provider_add_acp')}
              <ChevronRight className="ml-auto size-4 text-text-secondary" aria-hidden />
            </Button>
            <Button
              type="button"
              variant="unstyled"
              className={controlOption}
              data-testid="workbench-tool-model-settings"
              onClick={() => openSettings('/settings/personal/models')}
            >
              <Settings2 className="size-4" aria-hidden />
              {modelSetup && modelSetup.label + ' · '}
              {t('workbench.no_models_add_custom')}
            </Button>
            <Button
              type="button"
              variant="unstyled"
              className={controlOption}
              data-testid="workbench-tool-settings"
              onClick={() => openSettings('/settings/harnesses')}
            >
              <Settings2 className="size-4" aria-hidden />
              {t('workbench.harness_setup_settings')}
            </Button>
          </>
        ) : (
          <form
            id={formId}
            className="space-y-2 px-1 text-sm"
            onSubmit={event => {
              event.preventDefault()
              event.stopPropagation()
              void connect()
            }}
          >
            {custom ? (
              <>
                <label className="grid grid-cols-[7rem_1fr] items-center gap-2">
                  {t('workbench.conversation_provider_name')}
                  <TextField
                    data-testid="workbench-tool-name"
                    required
                    disabled={saving}
                    value={label}
                    onChange={event => setLabel(event.target.value)}
                  />
                </label>
                <label className="grid grid-cols-[7rem_1fr] items-center gap-2">
                  {t('workbench.harness_executable_path')}
                  <TextField
                    data-testid="workbench-tool-executable"
                    required
                    disabled={saving}
                    placeholder={t('workbench.conversation_provider_executable_help')}
                    value={executable}
                    onChange={event => setExecutable(event.target.value)}
                  />
                </label>
                <label className="grid grid-cols-[7rem_1fr] items-center gap-2">
                  {t('workbench.harness_default_args')}
                  <Textarea
                    data-testid="workbench-tool-args"
                    rows={2}
                    disabled={saving}
                    placeholder={t('workbench.conversation_provider_arguments_help')}
                    value={args}
                    onChange={event => setArgs(event.target.value)}
                  />
                </label>
              </>
            ) : (
              <p>{t('workbench.tool_opencode_hint')}</p>
            )}
            {failure && (
              <p role="alert" className="text-destructive">
                {failure}
              </p>
            )}
          </form>
        )}
      </div>
      {menu.setup && page !== 'directory' && !connected && (
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-border/60 p-3">
          <span className="text-xs text-text-secondary">{t('workbench.tool_connect_hint')}</span>
          <Button
            type="submit"
            form={formId}
            data-testid="workbench-tool-connect"
            disabled={saving || (custom && (!label.trim() || !executable.trim()))}
          >
            {t(saving ? 'workbench.harness_settings_saving' : 'workbench.tool_connect')}
          </Button>
        </div>
      )}
    </section>
  )
}
