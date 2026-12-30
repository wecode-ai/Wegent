import { SettingsGroup, SettingsRow } from '@/components/settings/settings-ui'
import {
  listComputerUseApps,
  revokeComputerUseApp,
  type ComputerUseStatus,
} from '@/desktop/computerUse'
import { useTranslation } from '@/hooks/useTranslation'
import { Button } from '@wegent/collaboration/markdown/Button'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { memo, useMemo, useState, useSyncExternalStore } from 'react'

interface Page {
  after?: string
  previous?: Page
}
export const ComputerUseAllowedApps = memo(function ComputerUseAllowedApps({
  disabled,
  revoke,
}: {
  disabled: boolean
  revoke: (operation: () => Promise<ComputerUseStatus>) => Promise<ComputerUseStatus | false>
}) {
  const { t } = useTranslation('common')
  const [page, setPage] = useState<Page>({})
  const resource = useMemo(
    () => createAsyncResource('computer-use/allowed-apps', () => listComputerUseApps(page.after)),
    [page]
  )

  const snapshot = useSyncExternalStore(resource.subscribe, resource.getSnapshot)
  const apps = snapshot.status === 'error' ? null : snapshot.data?.apps
  const next = snapshot.data?.next
  return (
    <SettingsGroup className="mt-4">
      <SettingsRow
        label={t('workbench.computer_use_apps_title')}
        description={t('workbench.computer_use_apps_info')}
        error={apps === null ? t('workbench.computer_use_apps_error') : undefined}
      >
        {apps === undefined ? t('common.loading') : null}
        {page.previous && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            data-testid="computer-use-app-previous"
            onClick={() => setPage(page.previous!)}
          >
            {t('workbench.computer_use_apps_previous')}
          </Button>
        )}
        {next && (
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={disabled}
            data-testid="computer-use-app-next"
            onClick={() => setPage({ after: next, previous: page })}
          >
            {t('workbench.computer_use_apps_next')}
          </Button>
        )}
      </SettingsRow>
      {apps?.map(app => (
        <SettingsRow
          key={app.id}
          label={app.name}
          description={
            <span dir="ltr" className="select-text [overflow-wrap:anywhere]">
              {app.executable} <code>· {app.id.slice(0, 8)}</code>
            </span>
          }
        >
          <Button
            variant="outline"
            size="sm"
            type="button"
            data-testid="computer-use-app-revoke"
            disabled={disabled}
            onClick={() => void revoke(() => revokeComputerUseApp(app.id))}
          >
            {t('workbench.computer_use_apps_revoke')}
          </Button>
        </SettingsRow>
      ))}
    </SettingsGroup>
  )
})
