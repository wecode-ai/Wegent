import type { DeviceCommandResponse } from '@/types/api'
import { ensureLocalExecutorStarted, requestLocalExecutor } from '@/desktop/localExecutor'
import { notifyRemoteCatalogAccountInvalidated } from '@/features/plugins/pluginCatalogEpoch'
import { openAiRemoteCatalog } from './plugins/remoteCatalog'
import type {
  LocalExecutorRequest,
  RuntimeProviderAccount,
  RuntimeProviderAccounts,
  RuntimeProviderAuthService,
  RuntimeProviderAuthStatus,
  RuntimeProviderLoginStart,
} from '../contracts'

export type LocalCodexAccount = RuntimeProviderAccount
export type LocalCodexAccounts = RuntimeProviderAccounts
export type LocalRuntimeAuthStatus = RuntimeProviderAuthStatus

function recordValue(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

function parseLocalCodexAccounts(value: unknown): LocalCodexAccounts {
  const response = recordValue(value)
  const accounts = Array.isArray(response.accounts)
    ? response.accounts.flatMap(item => {
        const account = recordValue(item)
        const id = typeof account.id === 'string' ? account.id.trim() : ''
        if (!id) return []
        return [
          {
            id,
            accountType: typeof account.accountType === 'string' ? account.accountType : 'unknown',
            email: typeof account.email === 'string' ? account.email : null,
            planType: typeof account.planType === 'string' ? account.planType : null,
            createdAt: typeof account.createdAt === 'number' ? account.createdAt : 0,
            lastUsedAt: typeof account.lastUsedAt === 'number' ? account.lastUsedAt : 0,
          },
        ]
      })
    : []
  return {
    activeAccountId: typeof response.activeAccountId === 'string' ? response.activeAccountId : null,
    accounts,
  }
}

function normalizeAuthStatus(value: unknown): RuntimeProviderAuthStatus {
  const record = recordValue(value)
  const catalogScope = typeof record.catalog_scope === 'string' ? record.catalog_scope : null
  const exists = record.exists === true
  const error = typeof record.error === 'string' ? record.error : null
  return {
    runtime: 'codex',
    targetPath: typeof record.target_path === 'string' ? record.target_path : 'auth.json',
    exists,
    quota: { available: exists && !error && record.quota_available === true, scope: catalogScope },
    updatedAt: typeof record.updated_at === 'string' ? record.updated_at : null,
    sha256: typeof record.sha256 === 'string' ? record.sha256 : null,
    catalogScope,
    sizeBytes: typeof record.size_bytes === 'number' ? record.size_bytes : null,
    error,
  }
}

export async function startLocalCodexLogin(
  request: LocalExecutorRequest = requestLocalExecutor
): Promise<RuntimeProviderLoginStart> {
  await ensureLocalExecutorStarted()
  const response = recordValue(await request('runtime.codex.auth.login.start'))
  const loginId = typeof response.loginId === 'string' ? response.loginId.trim() : ''
  const authUrl = typeof response.authUrl === 'string' ? response.authUrl.trim() : ''
  if (response.type !== 'chatgpt' || !loginId || !authUrl) {
    throw new Error('Codex returned an invalid login response')
  }
  return { type: 'chatgpt', loginId, authUrl }
}

export async function listLocalCodexAccounts(
  request: LocalExecutorRequest = requestLocalExecutor
): Promise<LocalCodexAccounts> {
  return parseLocalCodexAccounts(await request('runtime.codex.accounts.list'))
}

function invalidateCodexRemoteCatalogAccount(): void {
  if (!notifyRemoteCatalogAccountInvalidated()) {
    openAiRemoteCatalog.clear()
  }
}

export async function switchLocalCodexAccount(
  accountId: string,
  request: LocalExecutorRequest = requestLocalExecutor
): Promise<LocalCodexAccounts> {
  const normalizedAccountId = accountId.trim()
  if (!normalizedAccountId) throw new Error('Codex account ID is required')
  await ensureLocalExecutorStarted()
  const accounts = parseLocalCodexAccounts(
    await request('runtime.codex.accounts.switch', { accountId: normalizedAccountId })
  )
  invalidateCodexRemoteCatalogAccount()
  return accounts
}

export async function cancelLocalCodexLogin(
  loginId: string,
  request: LocalExecutorRequest = requestLocalExecutor
): Promise<void> {
  const normalizedLoginId = loginId.trim()
  if (!normalizedLoginId) return
  await request('runtime.codex.auth.login.cancel', { loginId: normalizedLoginId })
}

export async function getLocalCodexAuthStatus({
  startRuntime = true,
  request = requestLocalExecutor,
}: {
  startRuntime?: boolean
  request?: LocalExecutorRequest
} = {}): Promise<RuntimeProviderAuthStatus> {
  if (startRuntime) await ensureLocalExecutorStarted()
  const response = await request<DeviceCommandResponse>('device.execute_command', {
    command_key: 'runtime_auth_status',
    timeout_seconds: 10,
    max_output_bytes: 4096,
  })
  if (!response.success) {
    throw new Error(response.error || response.stderr || 'Failed to read local Codex auth status')
  }
  return normalizeAuthStatus(response.stdout)
}

export const codexAuthService: RuntimeProviderAuthService = {
  startLogin: startLocalCodexLogin,
  listAccounts: listLocalCodexAccounts,
  switchAccount: switchLocalCodexAccount,
  cancelLogin: cancelLocalCodexLogin,
  getAuthStatus: getLocalCodexAuthStatus,
  notifyCatalogScopeChanged: invalidateCodexRemoteCatalogAccount,
}
