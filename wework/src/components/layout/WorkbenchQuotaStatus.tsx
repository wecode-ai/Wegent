import { Popover, PopoverContent, PopoverTrigger } from '@wegent/collaboration/controls/Popover'
import { controlPopup } from '@wegent/collaboration/controls/recipes'
import { Button } from '@wegent/collaboration/markdown/Button'
import { useCollaborationPortalTheme } from '@wegent/collaboration/theme'
import { CircleAlert, Gauge, RefreshCw } from 'lucide-react'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import type { RuntimeUsageDisplay } from '@/providers'
import { QuotaDetails } from './QuotaDetails'
import { STATUS_BAR_TEXT_BUTTON_CLASS } from './paneHeaderStyles'
import { useWorkbenchQuotas, type QuotaSource } from './workbenchQuotas'

const ranges = new WeakMap<RuntimeUsageDisplay, string>()

function quotaRange(usage: RuntimeUsageDisplay): string {
  const cached = ranges.get(usage)
  if (cached !== undefined) return cached
  // Periods constrain the same pool, but independent pools can have different balances.
  const groups = usage.groups?.length ? usage.groups : [usage]
  let low = Infinity
  let high = -Infinity
  for (const group of groups) {
    let remaining = Infinity
    for (const { percent } of group.windows) {
      if (percent !== null) remaining = Math.min(remaining, percent)
    }
    if (!Number.isFinite(remaining)) continue
    low = Math.min(low, remaining)
    high = Math.max(high, remaining)
  }
  const value = low === Infinity ? '' : low === high ? low + '%' : low + '%–' + high + '%'
  ranges.set(usage, value)
  return value
}

interface QuotaReading {
  id: string
  title: string
  value: string
}

function quotaReadings(source: QuotaSource, locale: string): QuotaReading[] {
  const { id, name, snapshot } = source
  const usage = snapshot.data
  if (usage?.status !== 'available')
    return snapshot.status === 'error' ? [{ id, title: name, value: '—' }] : []
  if ('remaining' in usage) {
    const amount = usage.remaining.toLocaleString(locale, { maximumFractionDigits: 2 })
    return [{ id, title: usage.sourceLabel, value: '¥' + amount }]
  }

  const value = quotaRange(usage)
  if (!value) return []
  return [{ id, title: name, value }]
}

function QuotaSummary({ readings }: { readings: QuotaReading[] }) {
  return (
    <span
      aria-hidden="true"
      className="flex h-4 min-w-0 flex-wrap items-center justify-end gap-x-2 overflow-hidden"
    >
      <Gauge className="size-4 shrink-0" />
      {readings.length > 0 && (
        <span className="flex shrink-0 items-center gap-4">
          {readings.map(({ id, title, value }) => (
            <span key={id} className="flex items-center gap-1.5">
              <span className="max-w-28 truncate">{title}</span>
              <span className="text-text-primary">{value}</span>
            </span>
          ))}
        </span>
      )}
    </span>
  )
}

function QuotaSection({ source, title }: { source: QuotaSource; title: string }) {
  return (
    <section className="space-y-1.5 py-2 text-xs text-text-secondary">
      <h3 className="font-medium text-text-primary">{title}</h3>
      <QuotaDetails source={source} />
    </section>
  )
}

export function WorkbenchQuotaStatus() {
  const { t, i18n } = useTranslation('common')
  const theme = useCollaborationPortalTheme()
  const quotas = useWorkbenchQuotas()
  const sources = quotas.sources.filter(source => source.showInBar)
  const loading =
    quotas.availability.status === 'loading' ||
    sources.some(source => source.snapshot.status === 'loading')
  const label = t('workbench.model_quota')
  const readings = sources.flatMap(source => quotaReadings(source, i18n.language))
  const summary = readings.map(({ title, value }) => title + ' ' + value).join(' · ')
  const stale = sources.some(
    ({ snapshot }) => snapshot.status === 'error' && snapshot.data?.status === 'available'
  )
  const remaining = summary ? t('workbench.quota_remaining_summary', { summary }) : label
  const description = stale ? `${remaining} · ${t('workbench.quota_load_failed')}` : remaining
  return (
    <div className="flex min-w-11 flex-1 items-center justify-end">
      <Popover
        onOpenChange={open => {
          if (open) quotas.activate()
        }}
      >
        <PopoverTrigger
          render={
            <Button
              type="button"
              variant="unstyled"
              data-testid="workbench-quota-button"
              aria-label={description}
              tooltip={description}
              className={cn(
                STATUS_BAR_TEXT_BUTTON_CLASS,
                'min-w-7 max-w-full shrink font-normal text-text-secondary tabular-nums'
              )}
            />
          }
        >
          <QuotaSummary readings={readings} />
          {stale && <CircleAlert className="size-3.5 shrink-0" aria-hidden="true" />}
        </PopoverTrigger>
        <PopoverContent
          {...theme}
          data-testid="workbench-quota-popover"
          aria-label={label}
          side="top"
          align="end"
          sideOffset={6}
          collisionPadding={8}
          className={cn(
            theme.className,
            controlPopup,
            'flex w-80 max-h-[min(70vh,32rem)] flex-col px-3 py-1'
          )}
        >
          <div className="flex shrink-0 items-center justify-between gap-2 border-b border-border py-1">
            <h2 className="text-sm font-medium text-text-primary">{label}</h2>
            <Button
              data-testid="workbench-quota-refresh"
              type="button"
              variant="ghost"
              size="sm"
              disabled={loading}
              onClick={quotas.refresh}
            >
              <RefreshCw
                className={cn('size-3.5', loading && 'motion-safe:animate-spin')}
                aria-hidden="true"
              />
              {t('common.refresh')}
            </Button>
          </div>
          <div className="min-h-0 divide-y divide-border overflow-y-auto" aria-busy={loading}>
            {sources.map(source => (
              <QuotaSection key={source.id} source={source} title={t(source.titleKey)} />
            ))}
            {sources.length === 0 && (
              <p role="status" className="py-3 text-xs leading-5 text-text-secondary">
                {t(loading ? 'common.loading' : 'workbench.quota_empty')}
              </p>
            )}
          </div>
        </PopoverContent>
      </Popover>
    </div>
  )
}
