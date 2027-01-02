import {
  SettingsGroup,
  SettingsRow,
  SettingsSegmentedControl,
} from '@/components/settings/settings-ui'
import {
  conversationProviderEvents,
  providerArguments,
  type ConversationProviderChange,
  publishProviderChange,
} from '@/features/model-settings/localModelSettings'
import { useTranslation } from '@/hooks/useTranslation'
import { openNativeExecutablePicker } from '@/lib/native-executable-picker'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { useDOMEvent } from '@wegent/collaboration/dom-events'
import { TextField } from '@wegent/collaboration/controls/TextField'
import { Textarea } from '@wegent/collaboration/controls/Textarea'
import { Tooltip } from '@wegent/collaboration/controls/Tooltip'
import { Button } from '@wegent/collaboration/markdown/Button'
import { useId, useMemo, useState, useSyncExternalStore } from 'react'
import {
  createProviderAccountSession,
  getProviderInstanceManager,
  ProviderAccountStatus,
  type ProviderKind,
} from './providers'
import {
  providerConnectionIssue,
  type ManagedProviderCapabilities,
  type ManagedProviderInstance as ProviderInstance,
} from '@/providers'

import { ProviderAccountButton } from './providers/ProviderAccountButton'

const providerManager = getProviderInstanceManager()
const CUSTOM_PROVIDER_KIND = providerManager.customKind
const providerCapabilities = (kind: ProviderKind | undefined) => providerManager.capabilities(kind)

interface ProviderDraft {
  id?: string
  expectedAppKey?: boolean
  connectionGeneration?: string
  kind: ProviderKind
  label: string
  executable: string
  argsText: string
  connected?: boolean
  original?: { executable: string; args: string[] }
}

const configurationInputClass = 'w-72 max-w-full py-2 max-sm:w-full'

function toDraft(instance: ProviderInstance): ProviderDraft | null {
  const capabilities = providerCapabilities(instance.kind)
  if (!capabilities.editable && !capabilities.connectInstalled) {
    return null
  }
  return {
    id: instance.error === 'not_configured' ? undefined : instance.id,
    connectionGeneration:
      instance.error === 'not_configured' ? undefined : instance.connection_generation,
    expectedAppKey:
      instance.id === 'antigravity_app' ? instance.use_for_new_chats === true : undefined,
    kind: instance.kind,
    connected: instance.available,
    label: instance.label,
    executable: instance.executable ?? '',
    argsText: instance.args?.join('\n') ?? '',
    original: { executable: instance.executable ?? '', args: instance.args ?? [] },
  }
}

function providerRows(inventory: ProviderInstance[] = []) {
  const primary: ProviderInstance[] = []
  const missing: ProviderInstance[] = []
  let app: ProviderInstance | undefined
  let subscription: ProviderInstance | undefined
  for (const instance of inventory) {
    // A damaged preference has no selected billing mode. Keep its own row for removal.
    if (instance.id === 'antigravity_app' && instance.error !== 'invalid_billing') app = instance
    if (instance.id === 'antigravity') subscription = instance
    if (
      instance.installed === false &&
      instance.error === 'not_configured' &&
      providerCapabilities(instance.kind).connectInstalled
    )
      missing.push(instance)
    else primary.push(instance)
  }
  return { instances: primary.concat(missing), app, subscription }
}

export function ConversationProvidersSettings() {
  const { t } = useTranslation('common')
  const sourceId = useId()
  const executableErrorId = sourceId + '-executable-error'
  const [catalog] = useState(() =>
    createAsyncResource('settings/conversation-providers', () => providerManager.listInstances())
  )
  const snapshot = useSyncExternalStore(catalog.subscribe, catalog.getSnapshot)
  useDOMEvent<ConversationProviderChange>(conversationProviderEvents, 'change', ({ detail }) => {
    if (detail.sourceId === sourceId) return
    if (snapshot.data?.device_id && snapshot.data.device_id !== detail.deviceId) return
    void catalog.reload()
  })
  const [login] = useState(createProviderAccountSession)
  const loginStatus = useSyncExternalStore(login.subscribe, login.getSnapshot)
  const signingIn = loginStatus.phase !== 'idle'
  const [draft, setDraft] = useState<ProviderDraft | null>(null)
  const [saving, setSaving] = useState(false)
  const [refreshingId, setRefreshingId] = useState<string | undefined>()
  const [failure, setFailure] = useState<
    | 'save'
    | 'remove'
    | 'picker'
    | 'executable'
    | { key: string; name: string; id: string }
    | 'probe'
    | 'app_key_unavailable'
    | 'app_key_pending'
    | 'timeout'
    | 'refresh'
    | null
  >(null)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const { instances, app, subscription } = useMemo(
    () => providerRows(snapshot.data?.provider_instances),
    [snapshot.data?.provider_instances]
  )
  const useAppKey = app?.use_for_new_chats === true
  const controlsDisabled = saving || signingIn || snapshot.status !== 'ready'
  const draftCapabilities = providerCapabilities(draft?.kind)
  const account = draftCapabilities.account
  const requiresSignIn = Boolean(account && !draft?.connected)
  const changedCommand = Boolean(
    draft?.id &&
    draft.original &&
    (draft.executable.trim() !== draft.original.executable ||
      providerArguments(draft.argsText).join('\n') !== draft.original.args.join('\n'))
  )
  const failureMessage = !failure
    ? null
    : typeof failure === 'object'
      ? t(failure.key, { name: failure.name })
      : t(
          {
            save: 'workbench.conversation_provider_save_failed',
            remove: 'workbench.conversation_provider_remove_failed',
            picker: 'workbench.conversation_provider_picker_failed',
            executable: draft?.id
              ? 'workbench.conversation_provider_existing_executable_not_found'
              : 'workbench.conversation_provider_executable_not_found',
            probe: 'workbench.conversation_provider_probe_failed',
            app_key_unavailable: 'workbench.antigravity_app_key_unavailable',
            app_key_pending: 'workbench.antigravity_app_key_pending',
            timeout: 'workbench.conversation_provider_timed_out',
            refresh: 'workbench.conversation_provider_refresh_failed',
          }[failure]
        )
  const executableError = failure === 'executable' ? failureMessage : null
  const failedInstance = !draft && failure && typeof failure === 'object' ? failure.id : null

  function providerStatus(instance: ProviderInstance, capabilities: ManagedProviderCapabilities) {
    if (instance.error === 'invalid_billing') return t('workbench.project_tool_unavailable')
    if (instance.installed === false)
      return t(
        capabilities.connectInstalled
          ? 'workbench.harness_status_not_installed'
          : 'workbench.conversation_provider_not_detected'
      )
    if (instance.available) return t(providerManager.connectedStatus(instance.kind))
    const issue = providerConnectionIssue(instance.error, capabilities)
    if (issue) return t(issue, { name: instance.label })
    const status = t(
      capabilities.account?.disconnectedStatus ??
        capabilities.disconnectedStatus ??
        (instance.error === 'connection_timed_out'
          ? 'workbench.conversation_provider_timed_out'
          : 'workbench.conversation_provider_unavailable')
    )
    return instance.installed ? t('workbench.conversation_provider_detected', { status }) : status
  }

  const beginEdit = (next: ProviderDraft | null) => {
    setFailure(null)
    setConfirmRemove(false)
    setDraft(next)
  }
  const notifyProviderChange = (change: Omit<ConversationProviderChange['detail'], 'deviceId'>) => {
    const deviceId = snapshot.data?.device_id
    if (!deviceId) return
    publishProviderChange({ deviceId, sourceId, ...change })
  }
  const refreshCatalog = (providerKind: ProviderKind) => {
    const inventory = catalog.reload().then(() => {
      const next = catalog.getSnapshot()
      if (next.status !== 'ready' || next.data?.device_id !== snapshot.data?.device_id)
        return undefined
      return next.data?.provider_instances
        ?.filter(
          item =>
            item.error !== 'not_configured' ||
            (item.installed !== undefined && item.id !== 'antigravity_app')
        )
        .map(
          ({
            id,
            label,
            runtime,
            available,
            installed,
            managed_model_available,
            use_for_new_chats,
          }) => ({
            id,
            label,
            runtime,
            available,
            ...(runtime === 'acp' && { installed }),
            managed_model_available,
            use_for_new_chats,
          })
        )
    })
    notifyProviderChange({ inventory, providerKind })
    return inventory
  }
  const refreshUnavailableApp = async (edited?: ProviderDraft) => {
    // Losing Keychain access rotates the generation. Only open a fresh
    // confirmation for the unavailable entry returned by the same device.
    setFailure('app_key_unavailable')
    await refreshCatalog('antigravity_app')
    const current = catalog.getSnapshot()
    if (current.status !== 'ready' || current.data?.device_id !== snapshot.data?.device_id) return
    const unavailable = current.data?.provider_instances?.find(
      item => item.id === 'antigravity_app' && item.error === 'app_key_unavailable'
    )
    if (!unavailable) return
    const fresh = toDraft(unavailable)
    if (fresh && edited) {
      fresh.executable = edited.executable
      fresh.argsText = edited.argsText
    }
    setConfirmRemove(false)
    setDraft(fresh)
  }
  const saved = (providerKind: ProviderKind = 'antigravity') => {
    beginEdit(null)
    refreshCatalog(providerKind)
  }
  const startSignIn = (executable?: string) => {
    setFailure(null)
    void login.start(executable, saved)
  }
  async function changeBilling(mode: 'subscription' | 'app') {
    if (!app || !subscription || saving || (mode === 'app') === useAppKey) return
    if (mode === 'app' && !app.available) {
      const configuration = toDraft(app)
      if (!configuration) return
      if (!configuration.id && subscription.executable)
        configuration.executable = subscription.executable
      await apply(configuration, 'connect')
      return
    }
    setSaving(true)
    setFailure(null)
    try {
      const error = await providerManager
        .setAntigravityBilling(mode === 'app')
        .catch(() => 'save' as const)
      // An invalidation can arrive on either side of the commit, before its receipt.
      if (catalog.getSnapshot() !== snapshot) {
        if (error === 'app_key_unavailable') refreshCatalog('antigravity_app')
        else {
          void catalog.reload()
          // A rejected save did not change billing. Other panes already
          // received the original invalidation, including those still loading.
          if (!error) notifyProviderChange({ billingOnly: true })
        }
        return
      }
      if (error) {
        if (error === 'app_key_unavailable') await refreshUnavailableApp()
        else if (error === 'app_key_pending') beginEdit(toDraft(app))
        setFailure(error)
        return
      }
      const enabled = mode === 'app'
      catalog.update(
        current =>
          current && {
            ...current,
            provider_instances: current.provider_instances?.map(instance =>
              instance.id === app.id ? { ...instance, use_for_new_chats: enabled } : instance
            ),
          }
      )
      notifyProviderChange({ useAppKey: enabled })
    } catch {
      setFailure('save')
    } finally {
      setSaving(false)
    }
  }
  async function apply(
    draft: ProviderDraft,
    action: 'save' | 'remove' | 'refresh' | 'connect' = 'save'
  ) {
    setSaving(true)
    if (action === 'refresh') setRefreshingId(draft.id)
    setFailure(null)
    try {
      if (action === 'remove') {
        if (draft.id) await providerManager.removeInstance(draft.id, draft.connectionGeneration)
      } else {
        const capabilities = providerCapabilities(draft.kind)
        const result = await providerManager.saveInstance(
          capabilities.connectInstalled
            ? { id: draft.id, kind: draft.kind }
            : {
                id: draft.id,
                expectedAppKey: draft.expectedAppKey,
                expectedGeneration: draft.connectionGeneration,
                kind: draft.kind,
                label: draft.label.trim(),
                executable: draft.executable.trim(),
                args: providerArguments(draft.argsText),
              }
        )
        if (!result.available) {
          const issue = providerConnectionIssue(result.error, capabilities)
          if (issue) {
            setFailure({ key: issue, name: draft.label, id: result.id })
          } else if (
            action === 'refresh' &&
            result.error === 'authentication_required' &&
            capabilities.account
          ) {
            saved(draft.kind)
          } else if (result.error === 'app_key_unavailable') {
            if (action === 'connect' && draft.id) setDraft(draft)
            if (draft.connected) {
              if (action === 'save') await refreshUnavailableApp(draft)
              else refreshCatalog(draft.kind)
            }
            setFailure(result.error)
          } else if (result.error === 'app_key_pending') setFailure(result.error)
          else if (action === 'refresh') setFailure('refresh')
          else if (result.error === 'executable_not_found') {
            if (action === 'connect') setDraft(draft)
            setFailure('executable')
          } else setFailure(result.error === 'connection_timed_out' ? 'timeout' : 'probe')
          return
        }
      }
      saved(draft.kind)
    } catch {
      setFailure(action === 'connect' ? 'save' : action)
    } finally {
      setRefreshingId(undefined)
      setSaving(false)
    }
  }

  return (
    <section className="mb-6 space-y-2" aria-labelledby="conversation-providers-heading">
      <h2 id="conversation-providers-heading" className="text-sm font-medium text-text-primary">
        {t('workbench.conversation_providers_heading')}
      </h2>
      <SettingsGroup>
        {instances.map(row => {
          if (subscription && row === app) return null
          const billing = row === subscription && app
          const instance = billing && useAppKey ? app : row
          const capabilities = providerCapabilities(instance.kind)
          const account = capabilities.account
          const detectedPath =
            instance.installed && (instance.resolved_executable ?? instance.executable)
          return (
            <SettingsRow
              key={row.id}
              label={row.label}
              description={
                <>
                  <Tooltip label={detectedPath || ''}>
                    <span
                      data-testid={`conversation-provider-status-${instance.id}`}
                      data-installed={instance.installed}
                    >
                      {providerStatus(instance, capabilities)}
                    </span>
                  </Tooltip>
                  {failedInstance === instance.id && (
                    <p role="alert" className="text-destructive wework:text-red-500">
                      {failureMessage}
                    </p>
                  )}
                  {account && !draftCapabilities.account ? (
                    <ProviderAccountStatus
                      kind={instance.kind}
                      session={login}
                      status={loginStatus}
                    />
                  ) : null}
                </>
              }
            >
              {billing && !draft ? (
                <SettingsSegmentedControl
                  label={t('workbench.antigravity_billing')}
                  value={useAppKey ? 'app' : 'subscription'}
                  className="md:w-44"
                  disabled={controlsDisabled}
                  options={[
                    {
                      value: 'subscription',
                      label: t('workbench.antigravity_subscription'),
                      testId: 'antigravity-billing-subscription',
                    },
                    {
                      value: 'app',
                      label: 'App Key',
                      testId: 'antigravity-billing-app',
                      title: t('workbench.antigravity_app_key_setup'),
                    },
                  ]}
                  onChange={mode => void changeBilling(mode)}
                />
              ) : null}
              {(capabilities.editable || capabilities.connectInstalled) &&
              instance.available &&
              !draft ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={controlsDisabled}
                  data-testid={`conversation-provider-refresh-${instance.id}`}
                  onClick={() => {
                    const configuration = toDraft(instance)
                    if (configuration) void apply(configuration, 'refresh')
                  }}
                >
                  {t(
                    refreshingId === instance.id
                      ? 'workbench.conversation_provider_refreshing_models'
                      : 'workbench.conversation_provider_refresh_models'
                  )}
                </Button>
              ) : null}
              {capabilities.connectInstalled && instance.installed !== false && !draft ? (
                <ProviderAccountButton
                  provider={{
                    kind: instance.kind,
                    id: instance.id,
                    label: instance.label,
                    executable: instance.resolved_executable ?? instance.executable,
                  }}
                  disabled={controlsDisabled}
                />
              ) : null}
              {capabilities.connectInstalled && !instance.available && !draft ? (
                <Button
                  type="button"
                  size="sm"
                  data-testid={`conversation-provider-connect-${instance.kind}`}
                  disabled={controlsDisabled}
                  onClick={() => {
                    const configuration = toDraft(instance)
                    if (configuration) void apply(configuration)
                  }}
                >
                  {t('workbench.conversation_provider_connect')}
                </Button>
              ) : null}
              {account && instance.available && !draft ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={controlsDisabled}
                  data-testid={account.verifyTestId}
                  onClick={() => void login.checkAccount(saved)}
                >
                  {t(account.verifyLabel)}
                </Button>
              ) : null}
              {account && !instance.available && !draft ? (
                <Button
                  type="button"
                  size="sm"
                  data-testid={account.signInTestId}
                  disabled={controlsDisabled}
                  onClick={() => startSignIn(instance.executable)}
                >
                  {t(account.signInLabel)}
                </Button>
              ) : null}
              {capabilities.editable ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={controlsDisabled}
                  data-testid={
                    instance.error === 'not_configured'
                      ? (account?.setupTestId ?? `conversation-provider-edit-${instance.id}`)
                      : `conversation-provider-edit-${instance.id}`
                  }
                  onClick={() => beginEdit(toDraft(instance))}
                >
                  {t(
                    instance.error === 'not_configured'
                      ? (capabilities.connectLabel ?? 'workbench.conversation_provider_configure')
                      : 'workbench.conversation_provider_edit'
                  )}
                </Button>
              ) : null}
            </SettingsRow>
          )
        })}
        {!snapshot.settled && instances.length === 0 ? (
          <SettingsRow label={t('workbench.harness_status_detecting')} />
        ) : null}
        {snapshot.status === 'error' ? (
          <SettingsRow label={t('workbench.harness_settings_detection_failed')}>
            <Button
              type="button"
              size="sm"
              variant="outline"
              data-testid="conversation-providers-retry"
              onClick={() => void catalog.reload()}
            >
              {t('workbench.conversation_provider_retry')}
            </Button>
          </SettingsRow>
        ) : null}
      </SettingsGroup>
      {!draft && !failedInstance && failureMessage ? (
        <p role="alert" className="text-sm text-destructive wework:text-red-500">
          {failureMessage}
        </p>
      ) : null}
      {snapshot.status === 'ready' && !draft ? (
        <Button
          type="button"
          size="sm"
          variant="outline"
          data-testid="conversation-provider-add-acp"
          disabled={controlsDisabled}
          onClick={() =>
            beginEdit({ kind: CUSTOM_PROVIDER_KIND, label: '', executable: '', argsText: '' })
          }
        >
          {t('workbench.conversation_provider_add_acp')}
        </Button>
      ) : null}
      {draft ? (
        <form
          data-testid="conversation-provider-form"
          className="space-y-2"
          onSubmit={event => {
            event.preventDefault()
            if (
              !saving &&
              !signingIn &&
              !confirmRemove &&
              draft.label.trim() &&
              draft.executable.trim()
            ) {
              if (requiresSignIn) startSignIn(draft.executable.trim())
              else void apply(draft)
            }
          }}
        >
          <SettingsGroup>
            {draftCapabilities.custom ? (
              <SettingsRow label={t('workbench.conversation_provider_name')}>
                <TextField
                  aria-label={t('workbench.conversation_provider_name')}
                  data-testid="conversation-provider-name"
                  className={configurationInputClass}
                  value={draft.label}
                  disabled={saving || signingIn}
                  required
                  onChange={event => setDraft({ ...draft, label: event.target.value })}
                />
              </SettingsRow>
            ) : null}
            <SettingsRow
              label={t('workbench.harness_executable_path')}
              description={
                <>
                  {t('workbench.conversation_provider_executable_help')}
                  {executableError && (
                    <p
                      id={executableErrorId}
                      role="alert"
                      className="mt-0.5 text-destructive wework:text-red-500"
                    >
                      {executableError}
                    </p>
                  )}
                </>
              }
            >
              <div className="flex min-w-0 items-center gap-2">
                <TextField
                  aria-label={t('workbench.harness_executable_path')}
                  aria-invalid={executableError ? true : undefined}
                  aria-describedby={executableError ? executableErrorId : undefined}
                  data-testid="conversation-provider-executable"
                  className={configurationInputClass}
                  value={draft.executable}
                  disabled={saving || signingIn}
                  required
                  onChange={event => {
                    if (executableError) setFailure(null)
                    setDraft({ ...draft, executable: event.target.value })
                  }}
                />
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  data-testid="conversation-provider-pick-executable"
                  disabled={saving || signingIn}
                  onClick={async () => {
                    setFailure(null)
                    try {
                      const selected = await openNativeExecutablePicker(
                        draft.executable || undefined,
                        t('workbench.harness_executable_picker_title', {
                          name: draft.label || providerManager.providerLabel(draft.kind),
                        })
                      )
                      if (selected) {
                        setDraft(current =>
                          current === draft ? { ...current, executable: selected } : current
                        )
                      }
                    } catch {
                      setFailure('picker')
                    }
                  }}
                >
                  {t('workbench.harness_executable_select')}
                </Button>
              </div>
            </SettingsRow>
            {draftCapabilities.custom ? (
              <SettingsRow
                label={t('workbench.harness_default_args')}
                description={t('workbench.conversation_provider_arguments_help')}
              >
                <Textarea
                  aria-label={t('workbench.harness_default_args')}
                  data-testid="conversation-provider-arguments"
                  className="w-72 max-w-full resize-y text-code max-sm:w-full"
                  value={draft.argsText}
                  rows={3}
                  disabled={saving || signingIn}
                  onChange={event => setDraft({ ...draft, argsText: event.target.value })}
                />
              </SettingsRow>
            ) : null}
          </SettingsGroup>
          {failureMessage && !executableError ? (
            <p role="alert" className="text-sm text-destructive wework:text-red-500">
              {failureMessage}
            </p>
          ) : null}
          {changedCommand && !confirmRemove ? (
            <p className="text-sm text-text-secondary">
              {t('workbench.conversation_provider_command_changed')}
            </p>
          ) : null}
          {confirmRemove ? (
            <p className="text-sm text-text-secondary">
              {t('workbench.conversation_provider_remove_confirmation')}
            </p>
          ) : null}
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={saving || signingIn}
              data-testid="conversation-provider-cancel"
              onClick={() => (confirmRemove ? setConfirmRemove(false) : beginEdit(null))}
            >
              {t('workbench.conversation_provider_cancel')}
            </Button>
            {draft.id ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={saving || signingIn}
                data-testid="conversation-provider-remove"
                onClick={() =>
                  confirmRemove ? void apply(draft, 'remove') : setConfirmRemove(true)
                }
              >
                {t(
                  confirmRemove
                    ? 'workbench.conversation_provider_confirm_remove'
                    : 'workbench.conversation_provider_remove'
                )}
              </Button>
            ) : null}
            {draftCapabilities.custom && !confirmRemove ? (
              <ProviderAccountButton
                disabled={controlsDisabled || !draft.executable.trim() || !draft.label.trim()}
                provider={{
                  kind: draft.kind,
                  label: draft.label.trim(),
                  executable: draft.executable.trim(),
                  args: providerArguments(draft.argsText),
                  id: draft.id,
                }}
              />
            ) : null}
            {account && !confirmRemove ? (
              <Button
                type={requiresSignIn ? 'submit' : 'button'}
                variant={requiresSignIn ? 'default' : 'outline'}
                size="sm"
                disabled={saving || signingIn || !draft.executable.trim()}
                data-testid={account.formSignInTestId}
                onClick={requiresSignIn ? undefined : () => startSignIn(draft.executable.trim())}
              >
                {t(requiresSignIn ? account.signInLabel : account.signInAgainLabel)}
              </Button>
            ) : null}
            {!confirmRemove && !requiresSignIn ? (
              <Button
                type="submit"
                size="sm"
                disabled={saving || signingIn || !draft.label.trim() || !draft.executable.trim()}
                data-testid="conversation-provider-save"
              >
                {t(
                  saving
                    ? 'workbench.harness_settings_saving'
                    : 'workbench.conversation_provider_save'
                )}
              </Button>
            ) : null}
          </div>
        </form>
      ) : null}
      {account ? (
        <ProviderAccountStatus kind={draft?.kind} session={login} status={loginStatus} />
      ) : null}
    </section>
  )
}
