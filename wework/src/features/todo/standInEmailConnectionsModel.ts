import { createAsyncResource } from '@wegent/chat-core/async-resource'
import type { StandInRole } from '@/api/personalStandIn'
import type {
  StandInEmailAccount,
  StandInEmailAccountInput,
  StandInEmailAccountPage,
  StandInExecutorApi,
} from '@/api/standIn'
import { getDshExtensionHost } from '@/features/dsh-runtime/dshExtensions'

import { EMAIL_PROVIDER } from '@/api/standInProviders'
export { EMAIL_PROVIDER }
export const MAX_RENDERED_ACCOUNT_PAGES = 2
export type EmailAccount = StandInEmailAccount
export interface AccountIdLookup {
  has(id: string): boolean
}

const EMPTY_ACCOUNTS: EmailAccount[] = []
const EMPTY_ID_SET: ReadonlySet<string> = new Set<string>()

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
  emailProfileIds?: ReadonlySet<string>
  local: boolean
  disabled: boolean
  onChange(role: StandInRole): void
  onDirtyChange?(dirty: boolean): void
}

const dirtyOwners = new WeakMap<NonNullable<EmailInput['onDirtyChange']>, object>()

interface EmailCatalogPage {
  pages: EmailAccount[][]
  hasMore: boolean
  nextCursor?: string
  version: number
  listedIds: Set<string>
  knownVersionById: Map<string, number>
  checkedBoundVersionById: Map<string, number>
  inFlightBoundIds: Set<string>
}

interface ExtraCatalogState {
  base: EmailCatalogPage
  pageCount: number
  totalCount: number
  windowStartPage: number
  version: number
  hasMore: boolean
  nextCursor?: string
}

interface BoundVerificationState {
  base: EmailCatalogPage
  version: number
}

interface CatalogProjection {
  manageable: boolean
  base: EmailCatalogPage | null
  pageCount: number
  totalCount: number
  windowStartPage: number
  version: number
  accounts: EmailAccount[]
  knownAccountIds: AccountIdLookup
  checkedBoundIds: AccountIdLookup
}

interface EmailState {
  form: typeof initialEmailForm
  baseline: typeof initialEmailForm
  adding: boolean
  busy: boolean
  loadingMore: boolean
  extra: ExtraCatalogState | null
  boundVerification: BoundVerificationState | null
  error: string | null
  saved: 'connected' | 'updated' | null
  removing: EmailAccount | null
  pendingNavigation: (() => void) | null
}

function createVersionedIdLookup(
  versionById: ReadonlyMap<string, number>,
  maxVersion: number
): AccountIdLookup {
  return {
    has(id: string): boolean {
      const seenVersion = versionById.get(id)
      return seenVersion !== undefined && seenVersion <= maxVersion
    },
  }
}

function sliceBoundedWindow(
  pages: readonly (readonly EmailAccount[])[],
  startPage: number,
  pageCount: number
): EmailAccount[] {
  const endPage = Math.min(pageCount, startPage + MAX_RENDERED_ACCOUNT_PAGES)
  if (endPage <= startPage) return EMPTY_ACCOUNTS
  if (endPage === startPage + 1) return pages[startPage] as EmailAccount[]
  const windowed: EmailAccount[] = []
  for (let pageIndex = startPage; pageIndex < endPage; pageIndex++) {
    const chunk = pages[pageIndex]
    for (let i = 0; i < chunk.length; i++) windowed.push(chunk[i])
  }
  return windowed
}

function isFormEqual(left: typeof initialEmailForm, right: typeof initialEmailForm): boolean {
  return (
    left === right ||
    (left.id === right.id &&
      left.email === right.email &&
      left.username === right.username &&
      left.password === right.password &&
      left.imap.host === right.imap.host &&
      left.imap.port === right.imap.port &&
      left.imap.secure === right.imap.secure &&
      left.smtp.host === right.smtp.host &&
      left.smtp.port === right.smtp.port &&
      left.smtp.secure === right.smtp.secure)
  )
}

async function requestLocal<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const host = getDshExtensionHost()
  if (!host) throw new Error('email_unavailable')
  return host.backend.scope('wework-connection-runtime').request(method, params) as Promise<T>
}

const ACCOUNT_PAGE_LIMIT = 50
const LOOKUP_BATCH_LIMIT = 100

async function fetchAccountPage(
  input: EmailInput,
  cursor?: string
): Promise<StandInEmailAccountPage> {
  if (input.api?.emailAccounts && input.deviceId) {
    return input.api.emailAccounts(input.deviceId, {
      ...(cursor ? { cursor } : {}),
      limit: ACCOUNT_PAGE_LIMIT,
    })
  }
  if (!input.local) throw new Error('email_unavailable')
  return { items: await requestLocal<EmailAccount[]>('emailAccounts'), hasMore: false }
}

/**
 * Loads only the first page so the settings panel paints in a single RPC.
 * Off-page bound mailboxes are verified asynchronously and on demand afterward.
 */
async function loadInitialCatalog(
  input: EmailInput,
  signal?: AbortSignal
): Promise<EmailCatalogPage> {
  signal?.throwIfAborted()
  const page = await fetchAccountPage(input)
  signal?.throwIfAborted()
  const items = page.items ?? []
  const hasMore = Boolean(page.hasMore && page.nextCursor)
  const listedIds = new Set<string>()
  const knownVersionById = new Map<string, number>()
  const checkedBoundVersionById = new Map<string, number>()
  for (const account of items) {
    listedIds.add(account.id)
    knownVersionById.set(account.id, 1)
  }
  return {
    pages: [items],
    hasMore,
    nextCursor: hasMore ? page.nextCursor : undefined,
    version: 1,
    listedIds,
    knownVersionById,
    checkedBoundVersionById,
    inFlightBoundIds: new Set<string>(),
  }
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

/** One owner keeps the email editor, verification result and chunked account catalog together. */
export function createEmailConnectionsModel(initial: EmailInput) {
  let input = initial
  const owner = {}
  let state: EmailState = {
    form: initialEmailForm,
    baseline: initialEmailForm,
    adding: false,
    busy: false,
    loadingMore: false,
    extra: null,
    boundVerification: null,
    error: null,
    saved: null,
    removing: null,
    pendingNavigation: null,
  }
  const listeners = new Set<() => void>()
  let stopAccounts: (() => void) | undefined
  let loadMoreController: AbortController | undefined
  const boundVerifyControllers = new Set<AbortController>()
  let reportedDirty: boolean | undefined
  let dirtyCallback: EmailInput['onDirtyChange']
  let projectionCache: CatalogProjection = {
    manageable: false,
    base: null,
    pageCount: 0,
    totalCount: 0,
    windowStartPage: 0,
    version: 0,
    accounts: EMPTY_ACCOUNTS,
    knownAccountIds: EMPTY_ID_SET,
    checkedBoundIds: EMPTY_ID_SET,
  }

  function abortBoundVerifications() {
    boundVerifyControllers.forEach(controller => controller.abort())
    boundVerifyControllers.clear()
  }

  async function verifyBoundBatch(base: EmailCatalogPage, requestedIds: readonly string[]) {
    if (
      !base.hasMore ||
      !listeners.size ||
      !input.api?.emailAccounts ||
      !input.deviceId ||
      accounts.getSnapshot().data !== base
    ) {
      return
    }
    const batch: string[] = []
    for (const id of requestedIds) {
      if (batch.length >= LOOKUP_BATCH_LIMIT) break
      if (
        !id ||
        base.knownVersionById.has(id) ||
        base.checkedBoundVersionById.has(id) ||
        base.inFlightBoundIds.has(id)
      ) {
        continue
      }
      base.inFlightBoundIds.add(id)
      batch.push(id)
    }
    if (!batch.length) return
    const controller = new AbortController()
    boundVerifyControllers.add(controller)
    try {
      const page = await input.api.emailAccounts(input.deviceId, { ids: batch })
      if (controller.signal.aborted || !listeners.size || accounts.getSnapshot().data !== base) {
        return
      }
      const nextVersion = ++base.version
      for (const account of page.items ?? []) {
        if (!base.knownVersionById.has(account.id)) {
          base.knownVersionById.set(account.id, nextVersion)
        }
      }
      for (const id of batch) {
        if (!base.checkedBoundVersionById.has(id)) {
          base.checkedBoundVersionById.set(id, nextVersion)
        }
      }
      state = {
        ...state,
        boundVerification: { base, version: nextVersion },
      }
      publish()
    } catch {
      // Verification failure is isolated from first paint; failed IDs remain unchecked
      // so valid bound mailboxes are never falsely marked missing and can be retried on demand.
    } finally {
      boundVerifyControllers.delete(controller)
      for (const id of batch) base.inFlightBoundIds.delete(id)
    }
  }

  let cachedConnectionsSource: StandInRole['connections']
  let cachedEmailProfileIds: ReadonlySet<string> = EMPTY_ID_SET

  function getEmailProfileIds(): ReadonlySet<string> {
    if (input.emailProfileIds) return input.emailProfileIds
    const connections = input.role.connections
    if (connections === cachedConnectionsSource) return cachedEmailProfileIds
    cachedConnectionsSource = connections
    if (!connections?.length) {
      cachedEmailProfileIds = EMPTY_ID_SET
      return cachedEmailProfileIds
    }
    const ids = new Set<string>()
    for (const row of connections) {
      if (row.providerId === EMAIL_PROVIDER) ids.add(row.profile)
    }
    cachedEmailProfileIds = ids
    return cachedEmailProfileIds
  }

  function scheduleInitialBoundVerification(base: EmailCatalogPage) {
    if (!base.hasMore || !input.api?.emailAccounts || !input.deviceId) return
    const batch: string[] = []
    let inspected = 0
    for (const id of getEmailProfileIds()) {
      if (inspected >= LOOKUP_BATCH_LIMIT) break
      inspected++
      if (
        base.knownVersionById.has(id) ||
        base.checkedBoundVersionById.has(id) ||
        base.inFlightBoundIds.has(id)
      ) {
        continue
      }
      batch.push(id)
    }
    if (batch.length > 0) {
      void verifyBoundBatch(base, batch)
    }
  }

  const accounts = createAsyncResource(
    `email-accounts:${initial.deviceId ?? 'local'}`,
    signal => loadInitialCatalog(input, signal),
    {
      refreshOnSubscribe: true,
      success: base => {
        abortBoundVerifications()
        scheduleInitialBoundVerification(base)
      },
    }
  )

  const dirty = () => state.adding && !isFormEqual(state.form, state.baseline)

  function resolveCatalogProjection(
    manageable: boolean,
    base: EmailCatalogPage | null,
    activeExtra: ExtraCatalogState | null,
    activeBound: BoundVerificationState | null
  ): CatalogProjection {
    const effectiveBase = manageable ? base : null
    const pageCount = effectiveBase ? (activeExtra ? activeExtra.pageCount : 1) : 0
    const totalCount = effectiveBase
      ? activeExtra
        ? activeExtra.totalCount
        : effectiveBase.pages[0].length
      : 0
    const windowStartPage = effectiveBase && activeExtra ? activeExtra.windowStartPage : 0
    const version = effectiveBase
      ? Math.max(1, activeExtra?.version ?? 1, activeBound?.version ?? 1)
      : 0
    if (
      projectionCache.manageable === manageable &&
      projectionCache.base === effectiveBase &&
      projectionCache.pageCount === pageCount &&
      projectionCache.windowStartPage === windowStartPage &&
      projectionCache.version === version
    ) {
      return projectionCache
    }
    if (!effectiveBase) {
      projectionCache = {
        manageable,
        base: null,
        pageCount: 0,
        totalCount: 0,
        windowStartPage: 0,
        version: 0,
        accounts: EMPTY_ACCOUNTS,
        knownAccountIds: EMPTY_ID_SET,
        checkedBoundIds: EMPTY_ID_SET,
      }
      return projectionCache
    }
    const windowUnchanged =
      projectionCache.manageable === manageable &&
      projectionCache.base === effectiveBase &&
      projectionCache.pageCount === pageCount &&
      projectionCache.windowStartPage === windowStartPage
    projectionCache = {
      manageable,
      base: effectiveBase,
      pageCount,
      totalCount,
      windowStartPage,
      version,
      accounts: windowUnchanged
        ? projectionCache.accounts
        : sliceBoundedWindow(effectiveBase.pages, windowStartPage, pageCount),
      knownAccountIds: createVersionedIdLookup(effectiveBase.knownVersionById, version),
      checkedBoundIds: createVersionedIdLookup(effectiveBase.checkedBoundVersionById, version),
    }
    return projectionCache
  }

  const read = () => {
    const manageable = canManageDevice(input)
    const catalog = accounts.getSnapshot()
    const base = catalog.data ?? null
    const activeExtra = base && state.extra?.base === base ? state.extra : null
    const activeBound =
      base && state.boundVerification?.base === base ? state.boundVerification : null
    const projection = resolveCatalogProjection(manageable, base, activeExtra, activeBound)
    const hasMore = Boolean(
      manageable && base && (activeExtra ? activeExtra.hasMore : base.hasMore)
    )
    const nextCursor =
      manageable && base ? (activeExtra ? activeExtra.nextCursor : base.nextCursor) : undefined
    return {
      ...state,
      accounts: projection.accounts,
      totalLoadedCount: projection.totalCount,
      hasPreviousWindow: projection.windowStartPage > 0,
      hasNextWindow: projection.windowStartPage + MAX_RENDERED_ACCOUNT_PAGES < projection.pageCount,
      knownAccountIds: projection.knownAccountIds,
      checkedBoundIds: projection.checkedBoundIds,
      hasMore,
      nextCursor,
      accountsReady: manageable && catalog.status === 'ready',
      dirty: dirty(),
      error: state.error ?? (manageable && catalog.status === 'error' ? 'email_unavailable' : null),
    }
  }

  let snapshot = read()

  function abortLoadMore() {
    loadMoreController?.abort()
    loadMoreController = undefined
  }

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

  const connect = (account: Pick<EmailAccount, 'id' | 'email'>) => {
    if (!listeners.size || getEmailProfileIds().has(account.id)) return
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

  const resetExtraPages = () => {
    abortLoadMore()
    abortBoundVerifications()
    return {
      loadingMore: false,
      extra: null,
      boundVerification: null,
    }
  }

  const reload = () => {
    state = { ...state, ...resetExtraPages(), error: null }
    if (canManageDevice(input)) void accounts.reload()
    else publish()
  }

  function shiftWindow(delta: -1 | 1) {
    const base = accounts.getSnapshot().data ?? null
    if (!listeners.size || !base || !canManageDevice(input)) return
    const activeExtra = state.extra?.base === base ? state.extra : null
    if (!activeExtra) return
    const maxStart = Math.max(0, activeExtra.pageCount - MAX_RENDERED_ACCOUNT_PAGES)
    const nextStart = Math.min(maxStart, Math.max(0, activeExtra.windowStartPage + delta))
    if (nextStart === activeExtra.windowStartPage) return
    state = {
      ...state,
      extra: {
        ...activeExtra,
        windowStartPage: nextStart,
      },
    }
    publish()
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
          abortLoadMore()
          abortBoundVerifications()
          stopAccounts?.()
          stopAccounts = undefined
          releaseDirty()
        })
      }
    },
    set,
    connect,
    reload,
    verifyBoundAccount(profile: string) {
      const base = accounts.getSnapshot().data ?? null
      if (!base || !canManageDevice(input)) return Promise.resolve()
      return verifyBoundBatch(base, [profile])
    },
    showPreviousWindow: () => shiftWindow(-1),
    showNextWindow: () => shiftWindow(1),
    async loadMore() {
      const base = accounts.getSnapshot().data ?? null
      if (!listeners.size || !base || state.loadingMore || state.busy || !canManageDevice(input))
        return
      const activeExtra = state.extra?.base === base ? state.extra : null
      const hasMore = activeExtra ? activeExtra.hasMore : base.hasMore
      const cursor = activeExtra ? activeExtra.nextCursor : base.nextCursor
      if (!hasMore || !cursor) return
      const controller = new AbortController()
      loadMoreController = controller
      state = { ...state, loadingMore: true, error: null }
      publish()
      try {
        const page = await fetchAccountPage(input, cursor)
        if (controller.signal.aborted || !listeners.size || accounts.getSnapshot().data !== base) {
          return
        }
        const latestExtra = state.extra?.base === base ? state.extra : null
        const currentPageCount = latestExtra ? latestExtra.pageCount : 1
        const currentTotalCount = latestExtra ? latestExtra.totalCount : base.pages[0].length
        const appended: EmailAccount[] = []
        for (const account of page.items ?? []) {
          if (!base.listedIds.has(account.id)) {
            base.listedIds.add(account.id)
            appended.push(account)
          }
        }
        let nextPageCount = currentPageCount
        let nextTotalCount = currentTotalCount
        let nextWindowStartPage = latestExtra ? latestExtra.windowStartPage : 0
        let nextVersion = latestExtra ? latestExtra.version : 1
        if (appended.length > 0) {
          // Append the page chunk in O(1) without copying earlier pages, then advance
          // the bounded rendering window to keep DOM work O(1) across deep pagination.
          nextVersion = ++base.version
          for (const account of appended) {
            if (!base.knownVersionById.has(account.id)) {
              base.knownVersionById.set(account.id, nextVersion)
            }
          }
          base.pages.push(appended)
          nextPageCount = base.pages.length
          nextTotalCount = currentTotalCount + appended.length
          nextWindowStartPage = Math.max(0, nextPageCount - MAX_RENDERED_ACCOUNT_PAGES)
        }
        const nextHasMore = Boolean(page.hasMore && page.nextCursor)
        state = {
          ...state,
          loadingMore: false,
          extra: {
            base,
            pageCount: nextPageCount,
            totalCount: nextTotalCount,
            windowStartPage: nextWindowStartPage,
            version: nextVersion,
            hasMore: nextHasMore,
            nextCursor: nextHasMore ? page.nextCursor : undefined,
          },
        }
      } catch (cause) {
        if (controller.signal.aborted || !listeners.size) return
        state = {
          ...state,
          loadingMore: false,
          error: extractEmailError(cause),
        }
      } finally {
        if (loadMoreController === controller) {
          loadMoreController = undefined
          if (state.loadingMore) {
            state = { ...state, loadingMore: false }
          }
          publish()
        }
      }
    },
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
        const updated = Boolean(form.id || getEmailProfileIds().has(account.id))
        state = {
          ...state,
          ...resetExtraPages(),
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
          ...resetExtraPages(),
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
