import { useState } from 'react'
import { BrowserChoice } from '@/features/browser-tabs/BrowserChoice'
import type { BrowserDataRange } from '@/features/browser-tabs/browserProfile'
import type { EmbeddedBrowserDataKind } from '@/lib/embedded-browser'
import { Checkbox } from '@wegent/collaboration/controls/Checkbox'
import { useTranslation } from '@/hooks/useTranslation'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { Loader2, Trash2, X } from 'lucide-react'

const timed = ['history', 'downloads', 'permissions'] as const
const allKinds = [...timed, 'cookies', 'cache', 'storage'] as const
export type BrowserClearSelected = (
  kinds: EmbeddedBrowserDataKind[],
  range: BrowserDataRange
) => void

export function ClearBrowserDataDialog({
  loading,
  onCancel,
  onConfirm,
}: {
  loading: boolean
  onCancel: () => void
  onConfirm: BrowserClearSelected
}) {
  const { t } = useTranslation('common')
  const [range, setRange] = useState<BrowserDataRange>('all')
  const [selected, setSelected] = useState<EmbeddedBrowserDataKind[]>([
    'history',
    'downloads',
    'cookies',
    'cache',
    'storage',
  ])
  const allowed = (kind: EmbeddedBrowserDataKind) =>
    range === 'all' || timed.some(item => item === kind)
  const kinds = selected.filter(allowed)

  return (
    <div
      data-testid="browser-clear-data-dialog-backdrop"
      className="fixed inset-0 z-modal flex items-center justify-center bg-black/35 px-4"
      onClick={event => {
        if (!loading && event.target === event.currentTarget) onCancel()
      }}
    >
      <DialogSurface
        onClose={() => {
          if (!loading) onCancel()
        }}
        render={
          <div
            aria-labelledby="browser-clear-data-dialog-title"
            data-testid="browser-clear-data-dialog"
            className="w-full max-w-[430px] rounded-2xl border border-border bg-popover p-5 shadow-[0_20px_60px_rgba(0,0,0,0.28)]"
          />
        }
      >
        <div className="flex items-start justify-between gap-4">
          <div>
            <h2
              id="browser-clear-data-dialog-title"
              className="text-base font-semibold text-text-primary"
            >
              {t('workbench.browser_settings_clear_dialog_title')}
            </h2>
            <p className="mt-2 text-sm leading-5 text-text-secondary">
              {t('workbench.browser_settings_clear_dialog_description')}
            </p>
          </div>
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="browser-clear-data-dialog-close"
            aria-label={t('common.close', '关闭')}
            disabled={loading}
            onClick={onCancel}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-text-secondary hover:bg-muted hover:text-text-primary disabled:opacity-50"
          >
            <X className="h-4 w-4" />
          </ControlButton>
        </div>
        <div className="mt-4 flex items-center justify-between gap-3 text-sm">
          {t('workbench.browser_range_label')}
          <BrowserChoice
            value={range}
            disabled={loading}
            testId="browser-clear-range"
            label={t('workbench.browser_range_label')}
            options={(['hour', 'day', 'week', 'month', 'all'] as const).map(value => ({
              value,
              label: t(`workbench.browser_range_${value}`),
            }))}
            onChange={setRange}
          />
        </div>
        <div className="mt-3 grid gap-2 text-sm">
          {allKinds.map(kind => (
            <label
              key={kind}
              className="flex items-center gap-2 text-text-primary has-[:disabled]:text-text-muted"
            >
              <Checkbox
                data-testid={'browser-clear-kind-' + kind}
                disabled={loading || !allowed(kind)}
                checked={kinds.includes(kind)}
                onCheckedChange={value =>
                  setSelected(current =>
                    value ? [...current, kind] : current.filter(item => item !== kind)
                  )
                }
              />
              {t(`workbench.browser_data_${kind}`)}
            </label>
          ))}
        </div>
        {range !== 'all' && (
          <p className="mt-3 text-xs text-text-secondary">{t('workbench.browser_range_hint')}</p>
        )}
        <div className="mt-5 flex justify-end gap-2">
          <ControlButton
            variant="ghost"
            size="sm"
            type="button"
            data-testid="browser-clear-data-cancel"
            disabled={loading}
            onClick={onCancel}
          >
            {t('common.cancel', '取消')}
          </ControlButton>
          <ControlButton
            type="button"
            data-testid="browser-clear-data-confirm"
            disabled={loading || !kinds.length}
            onClick={() => onConfirm(kinds, range)}
            variant="destructive"
            size="sm"
          >
            {loading ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Trash2 className="h-4 w-4" />
            )}
            {t('workbench.browser_settings_clear_action')}
          </ControlButton>
        </div>
      </DialogSurface>
    </div>
  )
}
