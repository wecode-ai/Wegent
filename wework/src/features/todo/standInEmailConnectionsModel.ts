import { createAsyncResource } from '@wegent/chat-core/async-resource'
import type { StandInRole } from '@/api/personalStandIn'
import type {
  StandInEmailAccount,
  StandInEmailAccountInput,
  StandInExecutorApi,
} from '@/api/standIn'
import { getDshExtensionHost } from '@/features/dsh-runtime/dshExtensions'

export const EMAIL_PROVIDER = '@wegent/dsh-connection-runtime/email'
export type EmailAccount = StandInEmailAccount
export const initialEmailForm = {
  id: undefined as string | undefined,
  email: '',
  username: '',
  password: '',
  imap: { host: '', port: 993, secure: true },
  smtp: { host: '', port: 465, secure: true },
}
interface EmailInput {
  api?: Pick<StandInExecutorApi, 'emailAccounts' | 'saveEmailAccount' | 'removeEmailAccount'>
  deviceId?: string
  role: StandInRole
  local: boolean
  disabled: boolean
  onChange(role: StandInRole): void
  onDirtyChange?(dirty: boolean): void
}
const dirtyOwners = new WeakMap<NonNullable<EmailInput['onDirtyChange']>, object>()

interface EmailState {
  form: typeof initialEmailForm
  baseline: typeof initialEmailForm
  adding: boolean
  busy: boolean
  error: string | null
  saved: 'connected' | 'updated' | null
  removing: EmailAccount | null
  pendingNavigation: (() => void) | null
}
async function requestLocal<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const host = getDshExtensionHost()
  if (!host) throw new Error('email_unavailable')
  return host.backend.scope('wework-connection-runtime').request(method, params) as Promise<T>
}

const ACCOUNT_PAGE_LIMIT = 50
const MAX_ACCOUNT_PAGES = 20

async function listDeviceAccounts(input: EmailInput): Promise<EmailAccount[]> {
  if (input.api?.emailAccounts && input.deviceId) {
    const items: EmailAccount[] = []
    let cursor: string | undefined
    for (let pageIndex = 0; pageIndex < MAX_ACCOUNT_PAGES; pageIndex++) {
      const page = await input.api.emailAccounts(input.deviceId, {
        ...(cursor ? { cursor } : {}),
        limit: ACCOUNT_PAGE_LIMIT,
      })
      items.push(...(page.items ?? []))
      if (!page.hasMore || !page.nextCursor) break
      cursor = page.nextCursor
    }
    return items
  }
  if (!input.local) throw new Error('email_unavailable')
  return requestLocal<EmailAccount[]>('emailAccounts')
}

async function saveDeviceAccount(
  input: EmailInput,
  account: StandInEmailAccountInput
): Promise<{ id: string }> {
  if (input.api?.saveEmailAccount && input.deviceId) {
    return input.api.saveEmailAccount(input.deviceId, account)
  }
  if (!input.local) throw new Error('email_unavailable')
  return requestLocal<{ id: string }>('saveEmailAccount', { ...account })
}

async function removeDeviceAccount(input: EmailInput, id: string): Promise<void> {
  if (input.api?.removeEmailAccount && input.deviceId) {
    await input.api.removeEmailAccount(input.deviceId, id)
    return
  }
  if (!input.local) throw new Error('email_unavailable')
  await requestLocal('removeEmailAccount', { id })
}

function canManageDevice(input: EmailInput): boolean {
  return Boolean(input.local || (input.api?.emailAccounts && input.deviceId))
}

function extractEmailError(cause: unknown): string {
  const code =
    typeof cause === 'object' && cause !== null && 'code' in cause && typeof cause.code === 'string'
      ? cause.code
      : ''
  const message = cause instanceof Error ? cause.message : ''
  const detail = `${code} ${message}`
  return (
    [
      'email_smtp_failed',
      'email_connection_failed',
      'email_transport_failed',
      'email_auth_failed',
      'email_invalid_configuration',
    ].find(candidate => detail.includes(candidate)) ?? 'email_unavailable'
  )
}

/** One owner keeps the email editor, verification result and native account catalog together. */
export function createEmailConnectionsModel(initial: EmailInput) {
  let input = initial
  const owner = {}
  let state: EmailState = {
    form: initialEmailForm,
    baseline: initialEmailForm,
    adding: false,
    busy: false,
    error: null,
    saved: null,
    removing: null,
    pendingNavigation: null,
  }
  const accounts = createAsyncResource(
    `email-accounts:${initial.deviceId ?? 'local'}`,
    () => listDeviceAccounts(input),
    { refreshOnSubscribe: true }
  )
  const listeners = new Set<() => void>()
  let stopAccounts: (() => void) | undefined
  let reportedDirty: boolean | undefined
  let dirtyCallback: EmailInput['onDirtyChange']
  const dirty = () => state.adding && JSON.stringify(state.form) !== JSON.stringify(state.baseline)
  const read = () => {
    const manageable = canManageDevice(input)
    const catalog = accounts.getSnapshot()
    return {
      ...state,
      accounts: manageable ? (catalog.data ?? []) : [],
      accountsReady: manageable && catalog.status === 'ready',
      dirty: dirty(),
      error: state.error ?? (manageable && catalog.status === 'error' ? 'email_unavailable' : null),
    }
  }
  let snapshot = read()
  function releaseDirty() {
    if (dirtyCallback && dirtyOwners.get(dirtyCallback) === owner) {
      dirtyOwners.delete(dirtyCallback)
      dirtyCallback(false)
    }
    dirtyCallback = undefined
    reportedDirty = undefined
  }
  function reportDirty() {
    if (!listeners.size) return
    // The mailbox editor has its own verification action while it is open.
    const next = state.adding
    if (dirtyCallback !== input.onDirtyChange) releaseDirty()
    const callback = input.onDirtyChange
    const ownsCallback = callback ? dirtyOwners.get(callback) === owner : true
    if (next === reportedDirty && dirtyCallback === callback && ownsCallback) return
    dirtyCallback = callback
    if (callback) dirtyOwners.set(callback, owner)
    reportedDirty = next
    dirtyCallback?.(next)
  }
  function publish() {
    snapshot = read()
    listeners.forEach(listener => listener())
    reportDirty()
  }
  function set<K extends keyof EmailState>(
    key: K,
    value: EmailState[K] | ((current: EmailState[K]) => EmailState[K])
  ) {
    const next =
      typeof value === 'function'
        ? (value as (current: EmailState[K]) => EmailState[K])(state[key])
        : value
    if (state[key] === next) return
    state = { ...state, [key]: next }
    publish()
  }
  const rows = () => (input.role.connections ?? []).filter(row => row.providerId === EMAIL_PROVIDER)
  const connect = (account: Pick<EmailAccount, 'id' | 'email'>) => {
    if (!listeners.size || rows().some(row => row.profile === account.id)) return
    input.onChange({
      ...input.role,
      connections: [
        ...(input.role.connections ?? []),
        {
          providerId: EMAIL_PROVIDER,
          profile: account.id,
          id: 'INBOX',
          kind: 'inbox',
          name: account.email,
          policy: { automatic: true, askBeforeAct: true, immediate: input.role.id !== '@primary' },
        },
      ],
    })
  }
  const reload = () => {
    state = { ...state, error: null }
    if (canManageDevice(input)) void accounts.reload()
    else publish()
  }
  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void, next: EmailInput) {
      input = next
      listeners.add(listener)
      if (canManageDevice(next) && !stopAccounts) stopAccounts = accounts.subscribe(publish)
      snapshot = read()
      reportDirty()
      return () => {
        listeners.delete(listener)
        queueMicrotask(() => {
          if (listeners.size) return
          stopAccounts?.()
          stopAccounts = undefined
          releaseDirty()
        })
      }
    },
    set,
    connect,
    reload,
    requestLeave(action: () => void) {
      if (!state.busy) {
        if (dirty()) set('pendingNavigation', () => action)
        else action()
      }
    },
    async save() {
      if (!listeners.size || state.busy || input.disabled || !canManageDevice(input)) return
      const form = state.form
      state = { ...state, busy: true, error: null, saved: null }
      publish()
      try {
        const account = await saveDeviceAccount(input, {
          ...form,
          username: form.username.trim() || form.email.trim(),
        })
        if (!listeners.size) return
        const updated = Boolean(form.id || rows().some(row => row.profile === account.id))
        state = {
          ...state,
          baseline: initialEmailForm,
          form: initialEmailForm,
          adding: false,
          saved: updated ? 'updated' : 'connected',
        }
        void accounts.reload()
      } catch (cause) {
        if (!listeners.size) return
        state = {
          ...state,
          error: extractEmailError(cause),
        }
      } finally {
        state = { ...state, busy: false }
        publish()
      }
    },
    async removeAccount() {
      const removing = state.removing
      if (!listeners.size || !removing || state.busy || input.disabled || !canManageDevice(input))
        return
      state = { ...state, busy: true, error: null }
      publish()
      try {
        await removeDeviceAccount(input, removing.id)
        if (!listeners.size) return
        input.onChange({
          ...input.role,
          connections: (input.role.connections ?? []).filter(
            row => row.providerId !== EMAIL_PROVIDER || row.profile !== removing.id
          ),
        })
        state = {
          ...state,
          removing: null,
          saved: null,
          ...(state.form.id === removing.id
            ? { baseline: initialEmailForm, form: initialEmailForm, adding: false }
            : {}),
        }
        void accounts.reload()
      } catch {
        if (listeners.size) state = { ...state, error: 'email_unavailable' }
      } finally {
        state = { ...state, busy: false }
        publish()
      }
    },
  }
}
