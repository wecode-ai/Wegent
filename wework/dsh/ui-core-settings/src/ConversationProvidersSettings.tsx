import { SettingsGroup, SettingsRow } from '@/components/settings/settings-ui'
import { LOCAL_MODEL_SETTINGS_CHANGED_EVENT } from '@/features/model-settings/localModelSettings'
import { useTranslation } from '@/hooks/useTranslation'
import { openNativeExecutablePicker } from '@/lib/native-executable-picker'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { TextField } from '@wegent/collaboration/controls/TextField'
import { Textarea } from '@wegent/collaboration/controls/Textarea'
import { Button } from '@wegent/collaboration/markdown/Button'
import { useId, useState, useSyncExternalStore } from 'react'
import {
  createProviderAccountSession,
  getProviderInstanceManager,
  ProviderAccountStatus,
  type ProviderKind,
} from './providers'
import type { ManagedProviderInstance as ProviderInstance } from '@/providers'

const providerManager = getProviderInstanceManager()
const CUSTOM_PROVIDER_KIND = providerManager.customKind
const providerCapabilities = (kind: ProviderKind | undefined) => providerManager.capabilities(kind)
const connectedProviderStatus = (kind: ProviderKind) => providerManager.connectedStatus(kind)
interface ProviderDraft {
  id?: string
  kind: ProviderKind
  label: string
  executable: string
  argsText: string
  connected?: boolean
  original?: { executable: string; args: string[] }
}

function providerArguments(value: string): string[] {
  return value.split(/\r?\n/).filter(argument => argument.length > 0)
}

const configurationInputClass = 'w-72 max-w-full py-2 max-sm:w-full'

function toDraft(instance: ProviderInstance): ProviderDraft | null {
  const capabilities = providerCapabilities(instance.kind)
  if (!capabilities.editable && !capabilities.connectInstalled) {
    return null
  }
  return {
    id: instance.error === 'not_configured' ? undefined : instance.id,
    kind: instance.kind,
    connected: instance.available,
    label: instance.label,
    executable: instance.executable ?? '',
    argsText: instance.args?.join('\n') ?? '',
    original: { executable: instance.executable ?? '', args: instance.args ?? [] },
  }
}

export function ConversationProvidersSettings() {
  const { t } = useTranslation('common')
  const executableErrorId = useId()
  const [catalog] = useState(() =>
    createAsyncResource('settings/conversation-providers', () => providerManager.listInstances())
  )
  const snapshot = useSyncExternalStore(catalog.subscribe, catalog.getSnapshot)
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
    | 'installed-executable'
    | 'probe'
    | 'timeout'
    | 'refresh'
    | null
  >(null)
  const [confirmRemove, setConfirmRemove] = useState(false)
  const instances = snapshot.data?.provider_instances ?? []
  const draftCapabilities = providerCapabilities(draft?.kind)
  const account = draftCapabilities.account
  const requiresSignIn = Boolean(account && !draft?.connected)
  const changedCommand = Boolean(
    draft?.id &&
    draft.original &&
    (draft.executable.trim() !== draft.original.executable ||
      providerArguments(draft.argsText).join('\n') !== draft.original.args.join('\n'))
  )
  const failureMessage = failure
    ? t(
        {
          save: 'workbench.conversation_provider_save_failed',
          remove: 'workbench.conversation_provider_remove_failed',
          picker: 'workbench.conversation_provider_picker_failed',
          executable: draft?.id
            ? 'workbench.conversation_provider_existing_executable_not_found'
            : 'workbench.conversation_provider_executable_not_found',
          'installed-executable': providerManager.missingExecutableKey(draft?.kind),
          probe: 'workbench.conversation_provider_probe_failed',
          timeout: 'workbench.conversation_provider_timed_out',
          refresh: 'workbench.conversation_provider_refresh_failed',
        }[failure]
      )
    : null
  const executableError = failure === 'executable' ? failureMessage : null
  const beginEdit = (next: ProviderDraft | null) => {
    setFailure(null)
    setConfirmRemove(false)
    setDraft(next)
  }
  const saved = () => {
    window.dispatchEvent(new CustomEvent(LOCAL_MODEL_SETTINGS_CHANGED_EVENT))
    beginEdit(null)
    void catalog.reload()
  }
  const startSignIn = (executable?: string) => {
    setFailure(null)
    void login.start(executable, saved)
  }
  async function apply(draft: ProviderDraft, action: 'save' | 'remove' | 'refresh' = 'save') {
    setSaving(true)
    if (action === 'refresh') setRefreshingId(draft.id)
    setFailure(null)
    try {
      if (action === 'remove') {
        if (draft.id) await providerManager.removeInstance(draft.id)
      } else {
        const result = await providerManager.saveInstance(
          providerCapabilities(draft.kind).connectInstalled
            ? { id: draft.id, kind: draft.kind }
            : {
                id: draft.id,
                kind: draft.kind,
                label: draft.label.trim(),
                executable: draft.executable.trim(),
                args: providerArguments(draft.argsText),
              }
        )
        if (!result.available) {
          if (
            action === 'refresh' &&
            result.error === 'authentication_required' &&
            providerCapabilities(draft.kind).account
          ) {
            saved()
          } else if (
            result.error === 'executable_not_found' &&
            providerCapabilities(draft.kind).connectInstalled
          ) {
            setFailure('installed-executable')
          } else if (action === 'refresh') setFailure('refresh')
          else if (result.error === 'executable_not_found') setFailure('executable')
          else setFailure(result.error === 'connection_timed_out' ? 'timeout' : 'probe')
          return
        }
      }
      saved()
    } catch {
      setFailure(action)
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
        {instances.map(instance => {
          const capabilities = providerCapabilities(instance.kind)
          const account = capabilities.account
          return (
            <SettingsRow
              key={instance.id}
              label={instance.label}
              description={
                <>
                  {t(
                    instance.available
                      ? connectedProviderStatus(instance.kind)
                      : (account?.disconnectedStatus ??
                          capabilities.disconnectedStatus ??
                          (instance.error === 'connection_timed_out'
                            ? 'workbench.conversation_provider_timed_out'
                            : 'workbench.conversation_provider_unavailable'))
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
              {(capabilities.editable || capabilities.connectInstalled) &&
              instance.available &&
              !draft ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={saving || signingIn}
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
              {capabilities.connectInstalled &&
              capabilities.connectLabel &&
              !instance.available &&
              !draft ? (
                <Button
                  type="button"
                  size="sm"
                  data-testid={capabilities.connectTestId}
                  disabled={saving || signingIn}
                  onClick={() => {
                    const configuration = toDraft(instance)
                    if (configuration) void apply(configuration)
                  }}
                >
                  {t(capabilities.connectLabel)}
                </Button>
              ) : null}
              {account && instance.available && !draft ? (
                <Button
                  type="button"
                  size="sm"
                  variant="outline"
                  disabled={saving || signingIn}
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
                  disabled={saving || signingIn}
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
                  disabled={saving || signingIn}
                  data-testid={
                    instance.error === 'not_configured'
                      ? (account?.setupTestId ?? `conversation-provider-edit-${instance.id}`)
                      : `conversation-provider-edit-${instance.id}`
                  }
                  onClick={() => beginEdit(toDraft(instance))}
                >
                  {t(
                    instance.error === 'not_configured'
                      ? 'workbench.conversation_provider_configure'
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
      {!draft && failureMessage ? (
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
          disabled={signingIn}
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
