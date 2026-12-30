import { codexElectronTrayUsageService } from '../../../wework/electron/src/codex/usage'
import type { LocalRuntime } from './localRuntime'
import type { PendingTransport } from './pendingAssignment'

// Match the desktop tray's BackendQuotaResponse without importing desktop HTTP dependencies.
interface BackendQuotaResponse {
  data?: { remaining?: unknown; quota_source?: unknown } | null
  quota_source?: unknown
}

export async function readCloudQuota(client: Pick<PendingTransport, 'get'>, signal: AbortSignal) {
  const { data } = await client.get<BackendQuotaResponse>('/quota/claude/quota', { signal })
  const amount = data?.remaining
  if (typeof amount !== 'number' || !Number.isFinite(amount)) return null
  return '¥' + amount.toLocaleString('zh-CN', { maximumFractionDigits: 2 })
}

// Native IPC cannot be cancelled after dispatch. Share only unfinished reads in the same session.
const pending = new WeakMap<
  LocalRuntime,
  {
    generation: number
    accountId: string
    result: Promise<string | null>
  }
>()

export function readPhoneQuota(phone: LocalRuntime) {
  const accountId = phone.accounts()?.activeAccountId
  if (!accountId || phone.activeAccountType() !== 'chatgpt') return Promise.resolve(null)
  const { generation } = phone.status
  const current = pending.get(phone)
  if (current?.generation === generation && current.accountId === accountId) return current.result

  const result: Promise<string | null> = codexElectronTrayUsageService
    .readUsage(<T>(method: string, params?: Record<string, unknown>) => {
      if (
        phone.status.generation !== generation ||
        phone.status.state !== 'running' ||
        phone.accounts()?.activeAccountId !== accountId
      )
        return Promise.resolve(null)
      return phone.request<T>(method, params, 15000)
    })
    .then(usage => {
      const display = codexElectronTrayUsageService.formatUsage(usage, 'zh-CN')
      return display?.title ?? null
    })
    .finally(() => {
      if (pending.get(phone)?.result === result) pending.delete(phone)
    })
  pending.set(phone, { generation, accountId, result })
  return result
}
