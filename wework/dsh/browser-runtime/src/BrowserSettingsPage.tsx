import { stripAppBasePath } from '@/config/runtime'
import {
  defaultAppPreferences,
  getAppPreferences,
  updateAppPreferences,
  type AppPreferencesPatch,
  type BrowserLinkTarget,
} from '@/desktop/appPreferences'
import { useTranslation } from '@/hooks/useTranslation'
import { canUseEmbeddedBrowser, clearEmbeddedBrowserData } from '@/lib/embedded-browser'
import { navigateTo } from '@/lib/navigation'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import {
  SelectContent,
  SelectItem,
  SelectRoot,
  SelectTrigger,
} from '@wegent/collaboration/controls/SelectParts'
import { normalizeSelectValue } from '@wegent/collaboration/controls/selectValue'
import { useWindowEvent } from '@wegent/collaboration/dom-events'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { History, Loader2, Trash2 } from 'lucide-react'
import { useRef, useState, useSyncExternalStore } from 'react'
import { BrowserLibrary } from './BrowserLibrary'
import { passwordPath, usePasswordScope } from '@/features/browser-tabs/browserPasswords'
import { PasswordSettings } from './PasswordSettings'
import { BrowserHistoryPage } from './BrowserHistoryPage'
import { ClearBrowserDataDialog, type BrowserClearSelected } from './ClearBrowserDataDialog'
import {
  SettingsGroup,
  SettingsPage,
  SettingsPageHeader,
  SettingsRow,
  SettingsSwitch,
} from '@/components/settings/settings-ui'

export const BROWSER_HISTORY_SETTINGS_PATH = '/settings/browser/history'

function browserPath() {
  return stripAppBasePath(window.location.pathname)
}

function LinkTargetSelect({
  label,
  testId,
  value,
  disabled,
  onChange,
}: {
  label: string
  testId: string
  value: BrowserLinkTarget
  disabled: boolean
  onChange: (value: BrowserLinkTarget) => void
}) {
  const { t } = useTranslation('common')

  return (
    <SelectRoot
      value={normalizeSelectValue(value)}
      disabled={disabled}
      onValueChange={selectedValue => {
        if (selectedValue !== null) return onChange(selectedValue as BrowserLinkTarget)
      }}
    >
      <SelectTrigger aria-label={label} data-testid={testId} className="min-w-[156px]" />
      <SelectContent>
        <SelectItem value="system">{t('workbench.browser_settings_target_system')}</SelectItem>
        <SelectItem value="wework">{t('workbench.browser_settings_target_wework')}</SelectItem>
      </SelectContent>
    </SelectRoot>
  )
}

export default function BrowserSettingsPage() {
  const browserAvailable = canUseEmbeddedBrowser()
  const [path, setPath] = useState(browserPath)
  const scope = usePasswordScope()
  useWindowEvent('popstate', () => setPath(browserPath()))
  if (path === passwordPath) return <PasswordSettings key={scope} />
  return path === BROWSER_HISTORY_SETTINGS_PATH ? (
    <BrowserHistoryPage />
  ) : (
    <BrowserPreferencesSettings browserAvailable={browserAvailable} />
  )
}

function BrowserPreferencesSettings({ browserAvailable }: { browserAvailable: boolean }) {
  const { t } = useTranslation('common')
  const [resource] = useState(() =>
    createAsyncResource('settings/browser-preferences', () => getAppPreferences())
  )
  const snapshot = useSyncExternalStore(resource.subscribe, resource.getSnapshot)
  const preferences = snapshot.data ?? defaultAppPreferences
  const loading = !snapshot.settled
  const pending = useRef(false)
  const [saving, setSaving] = useState(false)
  const [clearDialogOpen, setClearDialogOpen] = useState(false)
  const [clearing, setClearing] = useState(false)
  const [status, setStatus] = useState<string | null>(null)
  const [actionError, setError] = useState<string | null>(null)
  const error =
    actionError ??
    (snapshot.status === 'error' ? t('workbench.browser_settings_load_failed') : null)

  const savePreferences = async (patch: AppPreferencesPatch) => {
    if (pending.current) return
    pending.current = true
    setSaving(true)
    setError(null)
    setStatus(null)
    try {
      const receipt = await updateAppPreferences(patch)
      resource.update(() => receipt)
    } catch (saveError) {
      console.error('[Wework] Failed to update browser preferences', saveError)
      setError(t('workbench.browser_settings_save_failed'))
    } finally {
      pending.current = false
      setSaving(false)
    }
  }

  const clearBrowserData: BrowserClearSelected = async (kinds, range) => {
    setClearing(true)
    setError(null)
    setStatus(null)
    try {
      await clearEmbeddedBrowserData(kinds, range)
      setClearDialogOpen(false)
      setStatus(t('workbench.browser_settings_clear_success'))
    } catch (clearError) {
      console.error('[Wework] Failed to clear embedded browser data', clearError)
      setError(t('workbench.browser_settings_clear_failed'))
    } finally {
      setClearing(false)
    }
  }

  const controlsDisabled = loading || saving || !browserAvailable

  return (
    <SettingsPage data-testid="browser-settings-page">
      <SettingsPageHeader
        title={t('workbench.browser_settings_title')}
        description={t('workbench.browser_settings_subtitle')}
      />

      <section>
        <h2 className="mb-2 text-sm font-semibold text-text-primary">
          {t('workbench.browser_settings_general')}
        </h2>
        <SettingsGroup>
          <SettingsRow
            label={t('workbench.browser_settings_full_control')}
            description={t('workbench.browser_settings_full_control_description')}
            children={
              <SettingsSwitch
                data-testid="browser-full-control-toggle"
                checked={preferences.browserFullControl}
                disabled={controlsDisabled}
                onCheckedChange={checked => void savePreferences({ browserFullControl: checked })}
                aria-label={t('workbench.browser_settings_full_control')}
              />
            }
          />
          <SettingsRow
            label={t('workbench.browser_settings_external_links')}
            description={t('workbench.browser_settings_external_links_description')}
            children={
              <LinkTargetSelect
                label={t('workbench.browser_settings_external_links')}
                testId="browser-external-link-target"
                value={preferences.browserExternalLinkTarget}
                disabled={controlsDisabled}
                onChange={value => void savePreferences({ browserExternalLinkTarget: value })}
              />
            }
          />
          <SettingsRow
            label={t('workbench.browser_settings_local_links')}
            description={t('workbench.browser_settings_local_links_description')}
            children={
              <LinkTargetSelect
                label={t('workbench.browser_settings_local_links')}
                testId="browser-local-link-target"
                value={preferences.browserLocalLinkTarget}
                disabled={controlsDisabled}
                onChange={value => void savePreferences({ browserLocalLinkTarget: value })}
              />
            }
          />
          <SettingsRow
            label={t('workbench.browser_password_title')}
            description={t('workbench.browser_password_subtitle')}
            children={
              <ControlButton
                variant="outline"
                size="sm"
                data-testid="browser-password-settings"
                disabled={!window.weworkBrowserPasswords}
                onClick={() => navigateTo(passwordPath)}
              >
                {t('workbench.browser_settings_history_manage')}
              </ControlButton>
            }
          />
          <SettingsRow
            label={t('workbench.browser_settings_history')}
            description={t('workbench.browser_settings_history_description')}
            children={
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid="browser-history-manage-button"
                disabled={controlsDisabled}
                onClick={() => navigateTo(BROWSER_HISTORY_SETTINGS_PATH)}
                className="inline-flex h-8 items-center gap-1.5 rounded-md bg-muted px-3 text-sm font-medium text-text-primary hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50"
              >
                <History className="h-4 w-4" />
                {t('workbench.browser_settings_history_manage')}
              </ControlButton>
            }
          />
          <SettingsRow
            label={t('workbench.browser_settings_clear_data')}
            description={t('workbench.browser_settings_clear_data_description')}
            children={
              <ControlButton
                type="button"
                data-testid="browser-clear-data-button"
                disabled={controlsDisabled || clearing}
                onClick={() => setClearDialogOpen(true)}
                variant="destructive-ghost"
                size="sm"
              >
                <Trash2 className="h-4 w-4" />
                {t('workbench.browser_settings_clear_action')}
              </ControlButton>
            }
          />
        </SettingsGroup>
      </section>

      {(loading || saving || status || error) && (
        <div
          data-testid="browser-settings-status"
          className={`mt-4 flex items-center gap-2 text-xs ${
            error ? 'text-destructive wework:text-red-500' : 'text-text-secondary'
          }`}
        >
          {(loading || saving) && <Loader2 className="h-3.5 w-3.5 animate-spin" />}
          <span>
            {error ??
              status ??
              (loading ? t('common.loading', '加载中...') : t('workbench.browser_settings_saving'))}
          </span>
        </div>
      )}
      {browserAvailable && <BrowserLibrary />}

      {clearDialogOpen ? (
        <ClearBrowserDataDialog
          loading={clearing}
          onCancel={() => setClearDialogOpen(false)}
          onConfirm={clearBrowserData}
        />
      ) : null}
    </SettingsPage>
  )
}
