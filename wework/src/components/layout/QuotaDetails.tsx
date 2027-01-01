import { useTranslation } from '@/hooks/useTranslation'
import type {
  RuntimeProviderUsageService,
  RuntimeUsageDisplay,
  RuntimeUsageWindowDisplay,
} from '@/providers'
import type { QuotaSource } from './workbenchQuotas'

export function QuotaDetails({ source }: { source: QuotaSource }) {
  const { t } = useTranslation('common')
  const { status, data } = source.snapshot
  const pending = status === 'loading' || status === 'error'
  return (
    <>
      {pending && (
        <span role="status">
          {status === 'loading' ? t('common.loading') : t('workbench.quota_load_failed')}
        </span>
      )}
      {(!pending || data?.status === 'available') && <QuotaValues source={source} />}
    </>
  )
}

function QuotaValues({ source }: { source: QuotaSource }) {
  const { t } = useTranslation('common')
  if (source.id === 'wegent') {
    const usage = source.snapshot.data
    if (!source.connected) return <span>{t('workbench.cloud_quota_signed_out')}</span>
    if (usage?.status !== 'available') return <span>{t('workbench.quota_unavailable')}</span>
    return (
      <div className="space-y-1 text-xs leading-5 text-text-secondary">
        <div className="flex items-center justify-between gap-2">
          <span>{usage.sourceText}</span>
          <span className="font-medium tabular-nums text-text-primary">{usage.value}</span>
        </div>
        <div>{usage.detail}</div>
      </div>
    )
  }
  const { service, snapshot: local } = source
  if (!service || local.data?.status !== 'available')
    return <span>{t('workbench.quota_unavailable')}</span>
  return <UsageDisplayContent usage={local.data} formatResetTime={service.formatUsageResetTime} />
}

function UsageDisplayContent({
  usage,
  formatResetTime,
}: {
  usage: RuntimeUsageDisplay
  formatResetTime: RuntimeProviderUsageService['formatUsageResetTime']
}) {
  const { t } = useTranslation('common')
  if (usage.groups && usage.groups.length > 0) {
    const visibleGroups = usage.groups
      .map(group => ({
        ...group,
        windows: group.windows.filter(window => !window.hideWhenNull || window.percent !== null),
      }))
      .filter(group => group.windows.length > 0)

    if (visibleGroups.length > 0) {
      return (
        <div className="space-y-2.5 text-xs leading-5 text-text-secondary">
          {visibleGroups.map(group => (
            <div key={group.id} className="space-y-1">
              <div className="text-xs font-medium leading-4 text-text-muted">{group.title}</div>
              <div className="space-y-1.5">
                {group.windows.map(window => (
                  <UsageWindowRow
                    key={window.id}
                    window={window}
                    formatResetTime={formatResetTime}
                  />
                ))}
              </div>
            </div>
          ))}
        </div>
      )
    }
  }

  const visibleWindows = usage.windows.filter(
    window => !window.hideWhenNull || window.percent !== null
  )
  if (visibleWindows.length === 0) {
    return (
      <div className="py-1 text-sm leading-[18px] text-text-secondary">
        {t('workbench.quota_unavailable', '暂无数据')}
      </div>
    )
  }

  return (
    <div className="space-y-1.5 text-xs leading-5 text-text-secondary">
      {visibleWindows.map(window => (
        <UsageWindowRow key={window.id} window={window} formatResetTime={formatResetTime} />
      ))}
    </div>
  )
}

function UsageWindowRow({
  window,
  formatResetTime,
}: {
  window: RuntimeUsageWindowDisplay
  formatResetTime: RuntimeProviderUsageService['formatUsageResetTime']
}) {
  const { t, i18n } = useTranslation('common')
  const normalizedLabel = window.label.trim().toLowerCase()
  const title =
    normalizedLabel === '5h'
      ? t('workbench.quota_five_hour', window.title)
      : normalizedLabel === 'weekly' || normalizedLabel === '7d'
        ? t('workbench.quota_seven_day', window.title)
        : normalizedLabel === 'primary'
          ? t('workbench.quota_primary')
          : normalizedLabel === 'secondary'
            ? t('workbench.quota_secondary')
            : window.title
  const resetTime = formatResetTime(window.resetsAt, undefined, i18n.language)
  return (
    <div className="space-y-1">
      <div className="flex items-baseline justify-between gap-2">
        <span>{title}</span>
        <span className="shrink-0 font-medium tabular-nums text-text-primary">
          {window.percent === null ? t('workbench.quota_unavailable') : window.value}
        </span>
      </div>
      {window.percent !== null && (
        <div aria-hidden="true" className="h-1 overflow-hidden rounded-full bg-text-primary/10">
          <div
            className="h-full rounded-full bg-text-primary/70"
            style={{ width: `${window.percent}%` }}
          />
        </div>
      )}
      {resetTime && (
        <div className="text-xs leading-4 text-text-secondary">
          {t('workbench.quota_reset_time', { time: resetTime })}
        </div>
      )}
    </div>
  )
}
