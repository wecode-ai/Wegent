import type { StandInRole, StandInSourceConnection } from '@/api/personalStandIn'
import type { StandInExecutorApi } from '@/api/standIn'
import { ConfirmDialog } from '@/components/common/ConfirmDialog'
import type { AutomationNavigationHandle } from '@/features/dsh-runtime/EmbeddedAutomations'
import { useTranslation } from '@/hooks/useTranslation'
import {
  CollapsiblePanel,
  CollapsibleRoot,
  CollapsibleTrigger,
} from '@wegent/collaboration/controls/Collapsible'
import {
  SelectContent,
  SelectItem,
  SelectRoot,
  SelectTrigger,
} from '@wegent/collaboration/controls/SelectParts'
import { normalizeSelectValue } from '@wegent/collaboration/controls/selectValue'
import { TextField as ControlInput } from '@wegent/collaboration/controls/TextField'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { ChevronDown, ChevronUp, Loader2, Plus } from 'lucide-react'
import {
  useCallback,
  useImperativeHandle,
  useMemo,
  useState,
  useSyncExternalStore,
  type Ref,
} from 'react'
import {
  createEmailConnectionsModel,
  EMAIL_PROVIDER,
  initialEmailForm as initialForm,
  type EmailAccount,
} from './standInEmailConnectionsModel'
import { StandInConnectionForm } from './StandInConnectionForm'
import { ConnectionScopeList, ConnectionScopeRow, PendingScopeRemoval } from './ConnectionScopeList'
import { useConnectionScopeList, useConnectionScopeTitle } from './connectionScopeNavigation'
import { StandInProcessingSettings } from './StandInProcessingSettings'
export { EMAIL_PROVIDER } from './standInEmailConnectionsModel'

const EMPTY_ACCOUNTS: EmailAccount[] = []
const EMPTY_SAVED_CONNECTIONS: readonly StandInSourceConnection[] = []

interface StandInEmailConnectionsProps {
  api?: Pick<StandInExecutorApi, 'emailAccounts' | 'saveEmailAccount' | 'removeEmailAccount'>
  deviceId?: string
  role: StandInRole
  savedConnections?: readonly StandInSourceConnection[]
  local: boolean
  disabled: boolean
  canManageAccounts?: boolean
  onChange(role: StandInRole): void
  onDirtyChange?(dirty: boolean): void
  ref?: Ref<AutomationNavigationHandle>

  userId?: number
  ownerApi?: object
}
export function StandInEmailConnections(props: StandInEmailConnectionsProps) {
  const scope = JSON.stringify([
    props.userId,
    props.deviceId,
    props.role.executionDeviceId,
    props.role.id,
    props.local,
  ])
  const [owner, setOwner] = useState({ api: props.ownerApi, scope, revision: 0 })
  if (owner.api !== props.ownerApi || owner.scope !== scope)
    setOwner({ api: props.ownerApi, scope, revision: owner.revision + 1 })
  return <StandInEmailConnectionsContent key={owner.revision} {...props} />
}
function StandInEmailConnectionsContent({
  api,
  deviceId,
  role,
  savedConnections = EMPTY_SAVED_CONNECTIONS,
  local,
  canManageAccounts = false,
  disabled,
  onChange,
  onDirtyChange,
  ref,
}: StandInEmailConnectionsProps) {
  const { t } = useTranslation('common')
  const rows = useMemo(
    () => (role.connections ?? []).filter(row => row.providerId === EMAIL_PROVIDER),
    [role.connections]
  )
  const rowsByProfile = useMemo(() => new Map(rows.map(row => [row.profile, row])), [rows])
  const savedScopes = useMemo(
    () =>
      new Set(
        savedConnections.filter(row => row.providerId === EMAIL_PROVIDER).map(row => row.profile)
      ),
    [savedConnections]
  )
  const accountScopes = useMemo(() => new Set(rows.map(row => row.profile)), [rows])
  const removedInboxes = useMemo(
    () =>
      savedConnections.filter(
        row => row.providerId === EMAIL_PROVIDER && !accountScopes.has(row.profile)
      ),
    [savedConnections, accountScopes]
  )
  const input = useMemo(
    () => ({
      api,
      deviceId,
      role,
      emailProfileIds: accountScopes,
      local,
      disabled,
      onChange,
      onDirtyChange,
    }),
    [api, deviceId, role, accountScopes, local, disabled, onChange, onDirtyChange]
  )
  const [model] = useState(() => createEmailConnectionsModel(input))
  const subscribe = useCallback(
    (listener: () => void) => model.subscribe(listener, input),
    [model, input]
  )
  const state = useSyncExternalStore(subscribe, model.getSnapshot, model.getSnapshot)
  const {
    accounts,
    totalLoadedCount,
    hasPreviousWindow,
    hasNextWindow,
    knownAccountIds,
    checkedBoundIds,
    hasMore,
    loadingMore,
    accountsReady,
    form,
    adding,
    busy,
    error,
    saved,
    removing,
    pendingNavigation,
  } = state
  const setForm = (value: Parameters<typeof model.set<'form'>>[1]) => model.set('form', value)
  const setBaseline = (value: typeof initialForm) => model.set('baseline', value)
  const setAdding = (value: boolean | ((current: boolean) => boolean)) => model.set('adding', value)
  const setSaved = (value: 'connected' | 'updated' | null) => model.set('saved', value)
  const setRemoving = (value: typeof removing) => model.set('removing', value)
  const setPendingNavigation = (value: typeof pendingNavigation) =>
    model.set('pendingNavigation', () => value)
  const requestLeave = model.requestLeave
  const connect = model.connect
  const removeAccount = model.removeAccount
  const [selectingInbox, setSelectingInbox] = useState(false)
  const [inboxId, setInboxId] = useState<string | null>(null)
  const setScopeTitle = useConnectionScopeTitle()
  const editedInbox = inboxId ? rowsByProfile.get(inboxId) : undefined
  const missingAccount = (profile: string) =>
    accountsReady && !knownAccountIds.has(profile) && (!hasMore || checkedBoundIds.has(profile))
  const editedAccountMissing = editedInbox && missingAccount(editedInbox.profile)
  const manageable = Boolean(local || (api?.emailAccounts && deviceId))
  const availableInboxes = useMemo(
    () =>
      manageable ? accounts.filter(account => !accountScopes.has(account.id)) : EMPTY_ACCOUNTS,
    [manageable, accounts, accountScopes]
  )
  const openInbox = (id: string, name: string) => {
    setSelectingInbox(false)
    setInboxId(id)
    setScopeTitle?.(name)
    if (hasMore && !knownAccountIds.has(id) && !checkedBoundIds.has(id)) {
      void model.verifyBoundAccount(id)
    }
  }
  const backToScopes = () => {
    setSelectingInbox(false)
    setInboxId(null)
    setScopeTitle?.(null)
  }
  useConnectionScopeList(!adding && (selectingInbox || editedInbox) ? backToScopes : null)
  useImperativeHandle(ref, () => ({ requestLeave }), [requestLeave])
  return (
    <section
      className="space-y-4 max-md:[&_button]:min-h-11 max-md:[&_button]:min-w-11"
      data-testid="stand-in-email-connections"
    >
      <StandInConnectionForm
        compact
        account={
          adding ? undefined : (
            <div className="flex flex-col items-start gap-2.5">
              {!manageable && (
                <p role="status" className="text-sm text-text-secondary">
                  {t('standIn.email.local_device')}
                </p>
              )}
              {manageable && totalLoadedCount === 1 && !hasMore && accounts[0] && (
                <p className="text-sm">{accounts[0].email}</p>
              )}
              {manageable && totalLoadedCount > 0 && (
                <CollapsibleRoot className="w-full space-y-2">
                  <CollapsibleTrigger
                    data-testid="stand-in-email-manage"
                    className="min-h-11 cursor-pointer text-sm text-text-secondary md:min-h-9"
                  >
                    {t('standIn.email.manage')}
                  </CollapsibleTrigger>
                  <CollapsiblePanel>
                    {hasPreviousWindow && (
                      <ControlButton
                        variant="unstyled"
                        type="button"
                        disabled={disabled || busy}
                        aria-label={t('common.back')}
                        data-testid="stand-in-email-prev-window"
                        className="inline-flex min-h-9 items-center text-text-secondary"
                        onClick={() => model.showPreviousWindow()}
                      >
                        <ChevronUp className="size-4" aria-hidden="true" />
                      </ControlButton>
                    )}
                    {accounts.map(account => (
                      <div
                        key={account.id}
                        className="flex flex-wrap items-center gap-2 py-1 text-sm"
                      >
                        <span className="min-w-0 flex-1 truncate">{account.email}</span>
                        <ControlButton
                          variant="unstyled"
                          type="button"
                          disabled={disabled || busy}
                          data-testid={`stand-in-email-edit-${account.id}`}
                          className="min-h-9 underline"
                          onClick={() =>
                            requestLeave(() => {
                              setForm({ ...account, password: '' })
                              setBaseline({ ...account, password: '' })
                              setAdding(true)
                              setSaved(null)
                            })
                          }
                        >
                          {t('standIn.email.update')}
                        </ControlButton>
                        {canManageAccounts && (
                          <ControlButton
                            variant="unstyled"
                            type="button"
                            disabled={disabled || busy}
                            data-testid={`stand-in-email-delete-${account.id}`}
                            className="min-h-9 text-error underline"
                            onClick={() => setRemoving(account)}
                          >
                            {t('standIn.email.remove_account')}
                          </ControlButton>
                        )}
                      </div>
                    ))}
                    {hasNextWindow ? (
                      <ControlButton
                        variant="unstyled"
                        type="button"
                        disabled={disabled || busy}
                        aria-label={t('standIn.workspace.load_more')}
                        data-testid="stand-in-email-next-window"
                        className="inline-flex min-h-9 items-center text-text-secondary"
                        onClick={() => model.showNextWindow()}
                      >
                        <ChevronDown className="size-4" aria-hidden="true" />
                      </ControlButton>
                    ) : hasMore ? (
                      <ControlButton
                        variant="unstyled"
                        type="button"
                        disabled={disabled || busy || loadingMore}
                        data-testid="stand-in-email-load-more"
                        className="min-h-9 text-sm text-text-secondary underline"
                        onClick={() => void model.loadMore()}
                      >
                        {t('standIn.workspace.load_more')}
                      </ControlButton>
                    ) : null}
                  </CollapsiblePanel>
                </CollapsibleRoot>
              )}
              {manageable && (
                <ControlButton
                  variant={totalLoadedCount === 0 ? 'primary' : 'outline'}
                  size="sm"
                  type="button"
                  data-testid="stand-in-email-add"
                  disabled={disabled || busy}
                  aria-expanded={adding}
                  onClick={() =>
                    requestLeave(() => {
                      setBaseline(initialForm)
                      setForm(initialForm)
                      setAdding(true)
                      setSaved(null)
                    })
                  }
                >
                  {totalLoadedCount > 0 && <Plus className="size-3.5" aria-hidden="true" />}
                  {t('standIn.email.add_account')}
                </ControlButton>
              )}
            </div>
          )
        }
        accountDetails={
          <>
            {adding && (
              <form
                onSubmit={event => {
                  event.preventDefault()
                  void model.save()
                }}
                className="space-y-4"
                data-testid="stand-in-email-form"
              >
                <fieldset disabled={disabled || busy} className="space-y-3">
                  {form.id && <p className="text-sm font-medium">{form.email}</p>}
                  {(['email', 'username', 'password'] as const).map(key => {
                    if (form.id && key !== 'password') return null
                    const field = (
                      <label key={key} className="block space-y-1 text-sm">
                        <span className={key === 'username' ? 'sr-only' : undefined}>
                          {t(`standIn.email.${key}`)}
                        </span>
                        <ControlInput
                          data-testid={`stand-in-email-${key}`}
                          type={
                            key === 'password' ? 'password' : key === 'email' ? 'email' : 'text'
                          }
                          required={key !== 'username'}
                          disabled={Boolean(form.id) && key !== 'password'}
                          maxLength={1024}
                          autoComplete={key === 'password' ? 'new-password' : 'off'}
                          value={form[key]}
                          onChange={event =>
                            setForm(value => ({ ...value, [key]: event.target.value }))
                          }
                          className="min-h-11 w-full md:min-h-9"
                        />
                      </label>
                    )
                    if (key !== 'username') return field
                    return (
                      <CollapsibleRoot key={key} defaultOpen={Boolean(form.username)}>
                        <CollapsibleTrigger
                          data-testid="stand-in-email-custom-username"
                          className="min-h-11 text-sm text-text-secondary md:min-h-9"
                        >
                          {t('standIn.email.custom_username')}
                        </CollapsibleTrigger>
                        <CollapsiblePanel>{field}</CollapsiblePanel>
                      </CollapsibleRoot>
                    )
                  })}
                  <p className="text-xs text-text-secondary">{t('standIn.email.password_help')}</p>
                  {form.id && (
                    <p className="text-xs text-text-secondary">{t('standIn.email.update_help')}</p>
                  )}
                  {(['imap', 'smtp'] as const).map(protocol =>
                    form.id && protocol === 'imap' ? null : (
                      <fieldset
                        key={protocol}
                        disabled={Boolean(form.id) && protocol === 'imap'}
                        className="space-y-2"
                      >
                        <legend className="mb-2 text-sm font-medium">
                          {t(`standIn.email.${protocol}_server`)}
                        </legend>
                        <div className="grid grid-cols-1 gap-3 sm:grid-cols-[1fr_6rem_8rem]">
                          <label className="space-y-1 text-sm">
                            <span>{t('standIn.email.host')}</span>
                            <ControlInput
                              required
                              maxLength={253}
                              data-testid={`stand-in-email-${protocol}-host`}
                              value={form[protocol].host}
                              onChange={event =>
                                setForm(value => ({
                                  ...value,
                                  [protocol]: { ...value[protocol], host: event.target.value },
                                }))
                              }
                              className="min-h-11 w-full md:min-h-9"
                            />
                          </label>
                          <label className="space-y-1 text-sm">
                            <span>{t('standIn.email.port')}</span>
                            <ControlInput
                              required
                              type="number"
                              min={1}
                              max={65535}
                              data-testid={`stand-in-email-${protocol}-port`}
                              value={form[protocol].port}
                              onChange={event =>
                                setForm(value => ({
                                  ...value,
                                  [protocol]: {
                                    ...value[protocol],
                                    port: Number(event.target.value),
                                  },
                                }))
                              }
                              className="min-h-11 w-full md:min-h-9"
                            />
                          </label>
                          <label className="space-y-1 text-sm">
                            <span>{t('standIn.email.encryption')}</span>
                            <SelectRoot
                              value={normalizeSelectValue(
                                form[protocol].secure ? 'tls' : 'starttls'
                              )}
                              onValueChange={selectedValue => {
                                if (selectedValue !== null)
                                  return setForm(value => ({
                                    ...value,
                                    [protocol]: {
                                      ...value[protocol],
                                      secure: selectedValue === 'tls',
                                      port:
                                        protocol === 'imap'
                                          ? selectedValue === 'tls'
                                            ? 993
                                            : 143
                                          : selectedValue === 'tls'
                                            ? 465
                                            : 587,
                                    },
                                  }))
                              }}
                            >
                              <SelectTrigger
                                data-testid={`stand-in-email-${protocol}-tls`}
                                className="min-h-11 w-full md:min-h-9"
                              />
                              <SelectContent>
                                <SelectItem value="tls">TLS</SelectItem>
                                <SelectItem value="starttls">STARTTLS</SelectItem>
                              </SelectContent>
                            </SelectRoot>
                          </label>
                        </div>
                      </fieldset>
                    )
                  )}
                  {error && error !== 'email_unavailable' && (
                    <p role="alert" className="text-sm text-destructive">
                      {t(`standIn.email.${error}`)}
                    </p>
                  )}
                  <div className="flex flex-wrap items-center gap-2">
                    <ControlButton
                      variant="primary"
                      size="sm"
                      type="submit"
                      disabled={
                        disabled ||
                        busy ||
                        !form.password ||
                        (!form.id &&
                          (!form.email.trim() || !form.imap.host.trim() || !form.smtp.host.trim()))
                      }
                      data-testid="stand-in-email-save"
                    >
                      {busy && <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />}
                      {t(
                        busy
                          ? 'standIn.email.verifying'
                          : form.id
                            ? 'standIn.email.verify_update'
                            : 'standIn.email.verify_connect'
                      )}
                    </ControlButton>
                    <ControlButton
                      variant="ghost"
                      size="sm"
                      type="button"
                      data-testid="stand-in-email-add"
                      disabled={disabled || busy}
                      aria-expanded={adding}
                      onClick={() =>
                        requestLeave(() => {
                          setBaseline(initialForm)
                          setForm(initialForm)
                          setAdding(false)
                          setSaved(null)
                        })
                      }
                    >
                      {t('standIn.email.cancel')}
                    </ControlButton>
                  </div>
                </fieldset>
              </form>
            )}
            {saved && (
              <p role="status" data-testid="stand-in-email-verified" className="text-sm">
                {t(saved === 'updated' ? 'standIn.email.updated' : 'standIn.email.verified')}
              </p>
            )}
            {error && (!adding || error === 'email_unavailable') && (
              <div role="alert" className="space-y-2 text-sm text-destructive">
                <p>{t(`standIn.email.${error}`)}</p>
                {error === 'email_unavailable' && (
                  <ControlButton
                    variant="outline"
                    size="sm"
                    type="button"
                    data-testid="stand-in-email-retry"
                    disabled={busy}
                    onClick={() => {
                      model.reload()
                    }}
                  >
                    {t('standIn.workspace.connection_retry')}
                  </ControlButton>
                )}
              </div>
            )}
          </>
        }
        scope={
          !adding && (totalLoadedCount > 0 || rows.length > 0 || removedInboxes.length > 0) ? (
            selectingInbox ? (
              <>
                <p className="text-sm text-text-secondary">
                  {t('standIn.workspace.connection_mail_scope_help')}
                </p>
                {hasPreviousWindow && (
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    disabled={disabled || busy}
                    aria-label={t('common.back')}
                    data-testid="stand-in-email-prev-window-scopes"
                    className="inline-flex min-h-9 items-center text-text-secondary"
                    onClick={() => model.showPreviousWindow()}
                  >
                    <ChevronUp className="size-4" aria-hidden="true" />
                  </ControlButton>
                )}
                {availableInboxes.length > 0 ? (
                  <ul className="divide-y divide-border">
                    {availableInboxes.map(account => (
                      <ConnectionScopeRow
                        key={account.id}
                        name={account.email}
                        testId={`stand-in-email-connect-${account.id}`}
                        disabled={disabled || busy}
                        direct
                        onClick={() => {
                          connect({ id: account.id, email: account.email })
                          openInbox(account.id, account.email)
                        }}
                      />
                    ))}
                  </ul>
                ) : !hasMore && !hasPreviousWindow && !hasNextWindow ? (
                  <p className="text-sm text-text-secondary">
                    {t('standIn.workspace.connection_no_available_inboxes')}
                  </p>
                ) : null}
                {hasNextWindow ? (
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    disabled={disabled || busy}
                    aria-label={t('standIn.workspace.load_more')}
                    data-testid="stand-in-email-next-window-scopes"
                    className="inline-flex min-h-9 items-center text-text-secondary"
                    onClick={() => model.showNextWindow()}
                  >
                    <ChevronDown className="size-4" aria-hidden="true" />
                  </ControlButton>
                ) : hasMore ? (
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    disabled={disabled || busy || loadingMore}
                    data-testid="stand-in-email-load-more-scopes"
                    className="min-h-9 text-sm text-text-secondary underline"
                    onClick={() => void model.loadMore()}
                  >
                    {t('standIn.workspace.load_more')}
                  </ControlButton>
                ) : null}
              </>
            ) : editedInbox ? null : (
              <ConnectionScopeList
                empty={
                  rows.length || removedInboxes.length
                    ? undefined
                    : t('standIn.workspace.connection_not_configured')
                }
                disabled={
                  disabled ||
                  busy ||
                  (availableInboxes.length === 0 &&
                    !hasMore &&
                    !hasPreviousWindow &&
                    !hasNextWindow)
                }
                testId="stand-in-email-add-scope"
                onAdd={() => {
                  setSelectingInbox(true)
                  setScopeTitle?.(t('standIn.workspace.connection_add_scope'))
                }}
              >
                {rows.map(row => (
                  <ConnectionScopeRow
                    key={row.profile}
                    name={row.name}
                    description={
                      missingAccount(row.profile)
                        ? t('standIn.email.scope_account_missing')
                        : undefined
                    }
                    testId={`stand-in-email-open-scope-${row.profile}`}
                    pending={!savedScopes.has(row.profile)}
                    disabled={disabled || busy}
                    onClick={() => openInbox(row.profile, row.name)}
                    onRemove={() =>
                      onChange({
                        ...role,
                        connections: (role.connections ?? []).filter(value => value !== row),
                      })
                    }
                  />
                ))}
                {removedInboxes.map(row => (
                  <PendingScopeRemoval
                    key={row.profile}
                    name={row.name}
                    testId={`stand-in-email-open-scope-${row.profile}`}
                    disabled={disabled || busy}
                    onRestore={() =>
                      onChange({ ...role, connections: [...(role.connections ?? []), row] })
                    }
                  />
                ))}
              </ConnectionScopeList>
            )
          ) : null
        }
        trigger={
          !adding &&
          editedInbox && (
            <p role="status" className="text-sm text-text-secondary">
              {t(
                editedAccountMissing
                  ? 'standIn.email.scope_account_missing_help'
                  : 'standIn.workspace.connection_mail_trigger'
              )}
            </p>
          )
        }
        processing={
          !adding &&
          !editedAccountMissing &&
          editedInbox && (
            <StandInProcessingSettings
              compact
              disabled={disabled || busy}
              rows={[editedInbox].map(row => ({
                key: row.profile,
                name: row.name,
                testId: `stand-in-email-policy-${row.profile}`,
                policy: row.policy,
                outbound: 'email' as const,
                onChange: policy =>
                  onChange({
                    ...role,
                    connections: (role.connections ?? []).map(value =>
                      value === row ? { ...value, policy } : value
                    ),
                  }),
              }))}
            />
          )
        }
      />
      <ConfirmDialog
        open={Boolean(pendingNavigation)}
        title={t('standIn.email.discard_title')}
        description={t('standIn.email.discard_help')}
        confirmLabel={t('standIn.email.discard')}
        cancelLabel={t('standIn.email.continue_editing')}
        confirmTestId="stand-in-email-discard"
        destructive
        onClose={() => setPendingNavigation(null)}
        onConfirm={() => {
          const action = pendingNavigation
          setBaseline(initialForm)
          setForm(initialForm)
          setPendingNavigation(null)
          action?.()
        }}
      />
      <ConfirmDialog
        open={Boolean(removing)}
        title={t('standIn.email.remove_account')}
        description={t('standIn.email.remove_help', { email: removing?.email })}
        confirmLabel={t('standIn.email.remove_confirm')}
        cancelLabel={t('standIn.email.cancel')}
        onConfirm={() => void removeAccount()}
        confirmTestId="stand-in-email-delete-confirm"
        pending={busy}
        destructive
        onClose={() => setRemoving(null)}
      />
    </section>
  )
}
