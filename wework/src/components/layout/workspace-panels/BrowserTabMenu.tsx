import { useState } from 'react'
import {
  Volume2,
  VolumeX,
  Copy,
  Link,
  Plus,
  Pencil,
  AppWindow,
  Pin,
  PinOff,
  RotateCcw,
  X,
} from 'lucide-react'
import { ActionMenu, type MenuPosition } from '@/components/common/ActionMenu'
import { TransientNotice } from '@/components/common/TransientNotice'
import { BrowserDialog } from '@/features/browser-tabs/BrowserDialog'
import { TextField } from '@wegent/collaboration/controls/TextField'
import { Button } from '@wegent/collaboration/markdown/Button'
import { copyTextToClipboard } from '@/lib/clipboard'
import { invokeDesktopHost } from '@/api/dsh/desktopHost'
import { useTranslation } from '@/hooks/useTranslation'
import { isRightWorkspaceBrowserTab } from './rightWorkspacePanelHelpers'
import type {
  RightWorkspaceBrowserTab,
  RightWorkspacePanelProps,
  RightWorkspacePanelTab,
} from './RightWorkspacePanel.types'

export interface MenuTarget {
  tab: RightWorkspaceBrowserTab
  position: MenuPosition
}
type MenuOptions = Pick<
  RightWorkspacePanelProps,
  | 'browserStates'
  | 'onSelectBrowser'
  | 'onBrowserStateChange'
  | 'canReopenClosedBrowserTab'
  | 'onReopenClosedBrowserTab'
  | 'onTogglePinBrowserTab'
  | 'onCloseOtherBrowserTabs'
  | 'onCloseBrowserTabsToRight'
> & {
  openTabs: RightWorkspacePanelTab[]
  onCloseTab: (tab: RightWorkspaceBrowserTab) => void
}

export function useBrowserTabMenu({
  openTabs,
  browserStates,
  onSelectBrowser,
  onBrowserStateChange,
  onCloseTab,
  canReopenClosedBrowserTab = false,
  onReopenClosedBrowserTab,
  onTogglePinBrowserTab,
  onCloseOtherBrowserTabs,
  onCloseBrowserTabsToRight,
}: MenuOptions) {
  const { t } = useTranslation('common')
  const [target, open] = useState<MenuTarget | null>(null)
  const [rename, setRename] = useState<{ tab: RightWorkspaceBrowserTab; title: string } | null>(
    null
  )
  const [failure, setFailure] = useState(false)
  const state = target && browserStates[target.tab]
  const url = state?.url && /^https?:\/\//i.test(state.url) ? state.url : undefined
  const muted = state?.media?.muted ?? false
  const pinned = Boolean(state?.pinned)
  const isClosableBrowserTab = (candidate: RightWorkspacePanelTab) => {
    if (!isRightWorkspaceBrowserTab(candidate)) return false
    const candidateState = browserStates[candidate]
    return Boolean(candidateState && !candidateState.developmentPreview && !candidateState.pinned)
  }
  const targetIndex = target ? openTabs.indexOf(target.tab) : -1
  const hasOtherClosableTabs = Boolean(
    target &&
    openTabs.some(candidate => candidate !== target.tab && isClosableBrowserTab(candidate))
  )
  const hasRightClosableTabs = Boolean(
    target &&
    targetIndex >= 0 &&
    openTabs.slice(targetIndex + 1).some(candidate => isClosableBrowserTab(candidate))
  )
  const run = (work: Promise<unknown>) => {
    void work.catch(() => setFailure(true))
  }
  return {
    open,
    content: (
      <>
        {target && state && (
          <ActionMenu
            ariaLabel={state.customTitle || state.title || t('workbench.browser_new_tab')}
            hideTrigger
            testId="browser-tab-trigger"
            menuTestId="browser-tab-menu"
            contextMenuPosition={target.position}
            onContextMenuClose={() => open(null)}
            items={[
              {
                testId: 'browser-tab-new',
                icon: Plus,
                label: t('workbench.browser_tab_new_right'),
                onSelect: () => onSelectBrowser(target.tab),
              },
              {
                testId: 'browser-tab-duplicate',
                icon: Copy,
                label: t('workbench.browser_tab_duplicate'),
                disabled: !url,
                onSelect: () => onSelectBrowser(target.tab, url),
              },
              {
                testId: 'browser-tab-window',
                icon: AppWindow,
                label: t('workbench.browser_tab_window'),
                disabled: !url,
                onSelect: () =>
                  run(invokeDesktopHost('browser.newWindow', { label: state.label, url })),
              },
              ...(onTogglePinBrowserTab
                ? [
                    {
                      testId: 'browser-tab-pin',
                      icon: pinned ? PinOff : Pin,
                      label: pinned
                        ? t('workbench.browser_tab_unpin')
                        : t('workbench.browser_tab_pin'),
                      onSelect: () => onTogglePinBrowserTab(target.tab),
                    },
                  ]
                : []),
              {
                testId: 'browser-tab-rename',
                icon: Pencil,
                label: t('workbench.browser_tab_rename'),
                onSelect: () =>
                  setRename({ tab: target.tab, title: state.customTitle ?? state.title ?? '' }),
              },
              {
                testId: 'browser-tab-copy',
                icon: Link,
                label: t('workbench.browser_tab_copy'),
                disabled: !url,
                onSelect: () => {
                  if (url) run(copyTextToClipboard(url))
                },
              },
              {
                testId: 'browser-tab-mute',
                icon: muted ? Volume2 : VolumeX,
                label: muted ? t('workbench.browser_tab_unmute') : t('workbench.browser_tab_mute'),
                disabled: !state.nativeLabel,
                onSelect: () =>
                  run(invokeDesktopHost('browser.setMuted', { label: state.label, muted: !muted })),
              },
              ...(onReopenClosedBrowserTab
                ? [
                    {
                      label: '',
                      testId: 'browser-tab-separator-reopen',
                      separator: true,
                    },
                    {
                      testId: 'browser-tab-reopen',
                      icon: RotateCcw,
                      label: t('workbench.browser_tab_reopen'),
                      disabled: !canReopenClosedBrowserTab,
                      onSelect: onReopenClosedBrowserTab,
                    },
                  ]
                : []),
              {
                label: '',
                testId: 'browser-tab-separator-close',
                separator: true,
              },
              {
                testId: 'browser-tab-close',
                icon: X,
                label: t('workbench.browser_tab_close'),
                onSelect: () => onCloseTab(target.tab),
              },
              ...(onCloseOtherBrowserTabs
                ? [
                    {
                      testId: 'browser-tab-close-others',
                      label: t('workbench.browser_tab_close_others'),
                      disabled: !hasOtherClosableTabs,
                      onSelect: () => onCloseOtherBrowserTabs(target.tab),
                    },
                  ]
                : []),
              ...(onCloseBrowserTabsToRight
                ? [
                    {
                      testId: 'browser-tab-close-right',
                      label: t('workbench.browser_tab_close_right'),
                      disabled: !hasRightClosableTabs,
                      onSelect: () => onCloseBrowserTabsToRight(target.tab),
                    },
                  ]
                : []),
            ]}
          />
        )}
        {rename && browserStates[rename.tab] && (
          <BrowserDialog
            id="browser-tab-rename-dialog"
            title={t('workbench.browser_tab_rename')}
            onClose={() => setRename(null)}
          >
            <form
              onSubmit={event => {
                event.preventDefault()
                onBrowserStateChange(rename.tab, { customTitle: rename.title.trim() })
                setRename(null)
              }}
            >
              <TextField
                className="w-full"
                data-testid="browser-tab-title"
                maxLength={160}
                aria-label={t('workbench.browser_tab_rename')}
                value={rename.title}
                placeholder={t('workbench.browser_tab_auto_title')}
                onChange={event => setRename({ ...rename, title: event.target.value })}
              />
              <div className="mt-3 flex items-center justify-end gap-2">
                <Button
                  variant="ghost"
                  type="button"
                  size="sm"
                  data-testid="browser-tab-restore-name"
                  onClick={() => {
                    onBrowserStateChange(rename.tab, { customTitle: '' })
                    setRename(null)
                  }}
                >
                  {t('workbench.browser_tab_auto_title')}
                </Button>
                <Button
                  variant="primary"
                  size="sm"
                  type="submit"
                  data-testid="browser-tab-save-name"
                >
                  {t('common.save')}
                </Button>
              </div>
            </form>
          </BrowserDialog>
        )}
        {failure && (
          <TransientNotice
            message={t('workbench.browser_profile_action_error')}
            tone="error"
            onClear={() => setFailure(false)}
          />
        )}
      </>
    ),
  }
}
