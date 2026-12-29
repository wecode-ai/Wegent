import { SettingsGroup, SettingsRow, SettingsSwitch } from '@/components/settings/settings-ui'
import { useTranslation } from '@/hooks/useTranslation'
import { openNativeDirectoryPicker } from '@/lib/native-directory-picker'
import { Tooltip } from '@wegent/collaboration/controls/Tooltip'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { FolderOpen } from 'lucide-react'

interface GeneralDownloadsSettingsProps {
  downloadDirectory: string | null
  askBeforeDownload: boolean
  disabled: boolean
  onDownloadDirectoryChange: (directory: string | null) => Promise<void>
  onAskBeforeDownloadChange: (ask: boolean) => Promise<void>
  onPickerError: (message: string) => void
}

export function GeneralDownloadsSettings({
  downloadDirectory,
  askBeforeDownload,
  disabled,
  onDownloadDirectoryChange,
  onAskBeforeDownloadChange,
  onPickerError,
}: GeneralDownloadsSettingsProps) {
  const { t } = useTranslation('common')
  const downloadLocation = downloadDirectory ?? t('workbench.browser_settings_downloads_system')

  const chooseDownloadDirectory = async () => {
    try {
      const selected = await openNativeDirectoryPicker(downloadDirectory ?? undefined)
      if (selected) await onDownloadDirectoryChange(selected)
    } catch (pickerError) {
      console.error('[Wework] Failed to select download directory', pickerError)
      onPickerError(t('workbench.browser_settings_download_picker_failed'))
    }
  }

  return (
    <section data-testid="general-settings-downloads-section" className="mt-12">
      <div className="mb-2 px-0.5 text-sm font-semibold text-text-primary">
        {t('workbench.browser_settings_downloads')}
      </div>
      <SettingsGroup className="rounded-xl !bg-background">
        <SettingsRow
          label={t('workbench.browser_settings_download_location')}
          description={
            <Tooltip label={downloadLocation ?? ''} onlyWhenTruncated="not-full">
              <span className="block max-w-[480px] truncate">{downloadLocation}</span>
            </Tooltip>
          }
          className="py-4"
          labelClassName="font-normal"
          children={
            <div className="flex items-center gap-1.5">
              {downloadDirectory ? (
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid="browser-download-location-reset"
                  disabled={disabled}
                  onClick={() => void onDownloadDirectoryChange(null)}
                  className="h-11 rounded-md px-2.5 text-sm text-text-secondary hover:bg-muted hover:text-text-primary disabled:opacity-50 md:h-8"
                >
                  {t('workbench.browser_settings_download_reset')}
                </ControlButton>
              ) : null}
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid="browser-download-location-change"
                disabled={disabled}
                onClick={() => void chooseDownloadDirectory()}
                className="inline-flex h-11 items-center gap-1.5 rounded-md bg-muted px-3 text-sm font-medium text-text-primary hover:bg-hover disabled:cursor-not-allowed disabled:opacity-50 md:h-8"
              >
                <FolderOpen className="h-4 w-4" />
                {t('workbench.browser_settings_download_change')}
              </ControlButton>
            </div>
          }
        />
        <SettingsRow
          label={t('workbench.browser_settings_ask_download')}
          description={t('workbench.browser_settings_ask_download_description')}
          className="py-4"
          labelClassName="font-normal"
          children={
            <SettingsSwitch
              data-testid="browser-ask-before-download-toggle"
              checked={askBeforeDownload}
              disabled={disabled}
              onCheckedChange={checked => void onAskBeforeDownloadChange(checked)}
              aria-label={t('workbench.browser_settings_ask_download')}
            />
          }
        />
      </SettingsGroup>
    </section>
  )
}
