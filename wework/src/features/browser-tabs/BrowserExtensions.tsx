import { useState, useSyncExternalStore } from 'react'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { Button } from '@wegent/collaboration/markdown/Button'
import { Puzzle } from 'lucide-react'
import { subscribeDesktopHostEvents } from '@/api/dsh/desktopHost'
import { useTranslation } from '@/hooks/useTranslation'
import { SettingsSwitch } from '@/components/settings/settings-ui'
import { TransientNotice } from '@/components/common/TransientNotice'
import { ActionMenu } from '@/components/common/ActionMenu'
import { RetryBrowserResource } from './BrowserSiteRules'
import { profileCommand, type BrowserExtensionInfo } from './browserProfile'

const extensions = createAsyncResource(
  'browser/extensions',
  () => profileCommand<BrowserExtensionInfo[]>('extensions'),
  { refreshOnSubscribe: true }
)

function useExtensions() {
  const { t, i18n } = useTranslation('common')
  const { data, status } = useSyncExternalStore(subscribeExtensions, extensions.getSnapshot)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  const perform = async (
    action: 'install' | 'remove' | 'pin' | 'enable' | 'open',
    key?: string,
    enabled?: boolean
  ) => {
    if (busy) return
    setBusy(true)
    setFailed(false)
    try {
      if (action === 'open') {
        await profileCommand<void>('openExtension', { key })
        return
      }
      const entries = await profileCommand<BrowserExtensionInfo[]>('manageExtension', {
        action,
        key,
        enabled,
        language: i18n.language,
      })
      extensions.update(() => entries)
      if (pinned.hasSubscribers()) void pinned.reload()
      else pinnedVersion++
    } catch {
      setFailed(true)
    } finally {
      setBusy(false)
    }
  }
  const notice = failed && (
    <TransientNotice
      message={t('workbench.browser_ext_error')}
      tone="error"
      onClear={() => setFailed(false)}
    />
  )
  return { t, data, status, busy, perform, notice }
}

export function BrowserExtensions() {
  const { t, data, status, busy, perform, notice } = useExtensions()
  return (
    <div className="space-y-3 text-sm">
      <p className="text-text-secondary">{t('workbench.browser_ext_note')}</p>
      {status === 'error' ? (
        <RetryBrowserResource retry={extensions.reload} />
      ) : (
        <Button
          variant="outline"
          size="sm"
          data-testid="browser-ext-install"
          disabled={busy || !data}
          onClick={() => void perform('install')}
        >
          {t('workbench.browser_ext_install')}
        </Button>
      )}
      {data?.map(item => (
        <div key={item.key} className="space-y-2 border-t border-border pt-3">
          <div className="flex items-center justify-between gap-2">
            <span className="min-w-0 truncate font-medium">
              {item.name} · {item.version}
            </span>
            <SettingsSwitch
              data-testid={'browser-ext-enable-' + item.key}
              aria-label={t('workbench.browser_ext_enable', { name: item.name })}
              disabled={busy}
              checked={item.enabled && !item.failed}
              onCheckedChange={enable => void perform('enable', item.key, enable)}
            />
          </div>
          {item.failed && (
            <p className="text-destructive">{t('workbench.browser_ext_load_error')}</p>
          )}
          <p className="break-all text-xs text-text-secondary">
            {item.permissions.join(' · ') || t('workbench.browser_ext_no_permissions')}
          </p>
          <div className="flex flex-wrap gap-2">
            {item.hasPopup && (
              <Button
                size="sm"
                variant="outline"
                data-testid={'browser-ext-pin-' + item.key}
                aria-pressed={item.pinned}
                disabled={busy}
                onClick={() => void perform('pin', item.key, !item.pinned)}
              >
                {t(item.pinned ? 'workbench.browser_ext_unpin' : 'workbench.browser_ext_pin')}
              </Button>
            )}
            {item.hasPopup && (
              <Button
                size="sm"
                variant="outline"
                data-testid={'browser-ext-open-' + item.key}
                disabled={busy || !item.enabled || item.failed}
                onClick={() => void perform('open', item.key)}
              >
                {t('workbench.browser_ext_open')}
              </Button>
            )}
            <Button
              size="sm"
              variant="ghost"
              data-testid={'browser-ext-remove-' + item.key}
              disabled={busy}
              onClick={() => void perform('remove', item.key)}
            >
              {t('workbench.browser_ext_remove')}
            </Button>
          </div>
        </div>
      ))}
      {notice}
    </div>
  )
}

let pinnedVersion = 0
const pinned = createAsyncResource('browser/pinned-extensions', () =>
  profileCommand<Pick<BrowserExtensionInfo, 'key' | 'name'>[]>('pinnedExtensions')
)
let extensionEventsInstalled = false
function ensureExtensionEvents() {
  if (extensionEventsInstalled) return
  extensionEventsInstalled = true
  // Keep host-event invalidation attached across unsubscribes so background/cross-window extension changes never go stale.
  subscribeDesktopHostEvents(event => {
    if (event.type !== 'browser.event' || event.payload.type !== 'extensions-changed') return
    if (pinned.hasSubscribers()) void pinned.reload()
    else pinnedVersion++
    // Settings already receives the result of its own changes. A runtime reload can
    // independently suspend an extension while this list is open.
    const change = event.payload.payload as { reviewRequired?: boolean } | undefined
    if (extensions.hasSubscribers() && change?.reviewRequired) void extensions.reload()
  })
}
function subscribeExtensions(listener: () => void) {
  ensureExtensionEvents()
  return extensions.subscribe(listener)
}
function subscribePinned(listener: () => void) {
  ensureExtensionEvents()
  return pinned.subscribe(listener, pinnedVersion)
}
export function BrowserPinnedExtensions({ active }: { active: boolean }) {
  const { t } = useTranslation('common')
  const { data: items } = useSyncExternalStore(
    active ? subscribePinned : subscribeIdleResource,
    active ? pinned.getSnapshot : getIdleResourceSnapshot
  )
  const [failed, setFailed] = useState(false)
  if (!active || !items?.length) return null
  return (
    <>
      <ActionMenu
        icon={Puzzle}
        testId="workspace-browser-extensions"
        menuTestId="workspace-browser-extension-list"
        triggerClassName="size-7 shrink-0"
        density="compact"
        ariaLabel={t('workbench.browser_profile_extensions')}
        items={items.map(item => ({
          label: item.name,
          testId: 'browser-toolbar-extension-' + item.key,
          onSelect: () =>
            profileCommand<void>('openExtension', { key: item.key }).catch(() => setFailed(true)),
        }))}
      />
      {failed && (
        <TransientNotice
          message={t('workbench.browser_ext_error')}
          tone="error"
          onClear={() => setFailed(false)}
        />
      )}
    </>
  )
}
