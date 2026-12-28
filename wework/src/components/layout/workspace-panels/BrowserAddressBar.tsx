import { useTranslation } from '@/hooks/useTranslation'
import { browserAddressAction } from '@/lib/browser-url'
import {
  removeEmbeddedBrowserHistoryEntries,
  searchEmbeddedBrowserHistory,
} from '@/lib/embedded-browser-history'
import { cn } from '@/lib/utils'
import { useAsyncOptions } from '@ui-sdk/react/async-options'
import {
  Autocomplete,
  AutocompleteContent,
  AutocompleteInput,
  AutocompleteItem,
  AutocompleteList,
} from '@ui-sdk/react/autocomplete'
import {
  controlFieldAppearance,
  controlFieldDensity,
  controlInput,
  controlOption,
  controlPopup,
} from '@wegent/collaboration/controls/recipes'
import { useCollaborationPortalTheme } from '@wegent/collaboration/theme'
import type { WorkspaceBrowserPanelProps } from './workspaceBrowserSessionTypes'
import { Button } from '@wegent/collaboration/markdown/Button'
import { ArrowUpRight, Globe, Search, PanelsTopLeft, X } from 'lucide-react'
import { useRef, useState, useSyncExternalStore, type Ref } from 'react'
import { Tooltip } from '@/components/ui/tooltip'

const retryHistoryValue = '__retry_browser_history__'
const noTabSuggestions = {
  subscribe: () => () => undefined,
  getSnapshot: () => undefined,
}

interface BrowserAddressBarProps {
  active: boolean
  address: string
  historyAvailable: boolean
  fullUrl?: boolean
  suggestTabs?: WorkspaceBrowserPanelProps['suggestTabs']
  inputTestId?: string
  inputRef?: Ref<HTMLInputElement>
  onChange: (address: string) => void
  onFocus?: () => void
  onBlur?: () => void
  onNavigate: (address: string) => void
}

export function BrowserAddressBar({
  active,
  address,
  historyAvailable,
  fullUrl = true,
  suggestTabs,
  inputTestId = 'workspace-browser-url-input',
  inputRef,
  onChange,
  onFocus,
  onBlur,
  onNavigate,
}: BrowserAddressBarProps) {
  const { t } = useTranslation('common')
  const theme = useCollaborationPortalTheme()
  const [open, setOpen] = useState(false)
  const [editing, setEditing] = useState(false)
  const [removeFailed, setRemoveFailed] = useState(false)
  const selectedTab = useRef<(() => void) | undefined>(undefined)
  const selectedUrl = useRef<string | null>(null)
  const history = useAsyncOptions(
    text => searchEmbeddedBrowserHistory(text, { maxResults: 8, distinctUrls: true }),
    { minLength: 1, debounce: 150 }
  )
  const query = address.trim()
  const action = browserAddressAction(query)
  const historyFailed = historyAvailable && history.query === query && history.status === 'error'
  const historyRetryLabel = t('workbench.browser_history_retry')
  const historyErrorLabel = t('workbench.browser_history_load_error')
  const switchTabLabel = t('workbench.browser_bar_switch')
  const entries =
    historyAvailable && history.query === query && history.status === 'idle' ? history.items : []
  const source = active && suggestTabs ? suggestTabs : noTabSuggestions
  const searchTabs = useSyncExternalStore(source.subscribe, source.getSnapshot)
  const tabs = open && query && searchTabs ? searchTabs(query) : []
  const displayAddress =
    !fullUrl && !editing && /^https?:\/\//i.test(address) && URL.canParse(address)
      ? new URL(address).origin
      : address
  const remove = (id: string) => {
    setRemoveFailed(false)
    void removeEmbeddedBrowserHistoryEntries([id]).then(
      () => {
        history.reload()
      },
      () => setRemoveFailed(true)
    )
  }
  const ActionIcon = action.kind === 'search' ? Search : ArrowUpRight

  function submit(text: string) {
    const selected = selectedUrl.current
    selectedUrl.current = null
    const switchTab = selectedTab.current
    selectedTab.current = undefined
    if (switchTab || selected !== retryHistoryValue) suggestTabs?.cancel()
    if (switchTab) {
      setOpen(false)
      onBlur?.()
      switchTab()
      return
    }
    if (selected === retryHistoryValue) {
      history.reload()
      return
    }
    setOpen(false)
    onNavigate(selected ?? browserAddressAction(text).url)
  }

  return (
    <form
      className="min-w-0 flex-1"
      onSubmit={event => {
        event.preventDefault()
        const input = event.currentTarget.elements.namedItem('url')
        submit(input instanceof HTMLInputElement ? input.value : address)
      }}
    >
      <Autocomplete
        name="url"
        value={displayAddress}
        open={active && open && Boolean(query)}
        filter={false}
        autoHighlight
        submitOnSelect
        onValueChange={(text, details) => {
          const { reason, item } = details
          selectedTab.current = tabs.find(tab => '__switch__' + tab.id === item?.value)?.select
          selectedUrl.current = item?.value ?? null
          if (selectedTab.current) {
            details.cancel()
            return
          }
          if (selectedUrl.current === retryHistoryValue) {
            details.cancel()
            return
          }
          if (!text.trim()) suggestTabs?.cancel()
          onChange(text)
          if (historyAvailable && reason === 'input-change') history.setQuery(text.trim())
        }}
        onOpenChange={(next, details) => {
          const { reason } = details
          if (!next && reason === 'item-press' && selectedUrl.current === retryHistoryValue) {
            details.cancel()
            return
          }
          setOpen(next)
          if (!next) {
            suggestTabs?.cancel()
            history.setQuery('')
            setRemoveFailed(false)
          } else if (historyAvailable && reason !== 'input-change') history.setQuery(query)
        }}
        onSubmit={(text, { event }) => {
          event?.preventDefault()
          submit(text)
        }}
      >
        <AutocompleteInput
          ref={inputRef}
          data-testid={inputTestId}
          aria-label={t('workbench.browser_url_placeholder')}
          placeholder={t('workbench.browser_url_placeholder')}
          autoCapitalize="none"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          onFocus={() => {
            setEditing(true)
            onFocus?.()
          }}
          onKeyDown={event => {
            if (event.key !== 'Delete' || !event.shiftKey) return
            const optionId = event.currentTarget.getAttribute('aria-activedescendant')
            const id =
              optionId && document.getElementById(optionId)?.getAttribute('data-history-id')
            if (id) {
              event.preventDefault()
              event.stopPropagation()
              remove(id)
            }
          }}
          onBlur={event => {
            // Window deactivation can emit blur while this field retains DOM focus.
            if (event.currentTarget.ownerDocument.activeElement !== event.currentTarget) {
              setEditing(false)
              onBlur?.()
            }
          }}
          className={cn(
            controlInput,
            controlFieldAppearance.plain,
            controlFieldDensity.compact,
            'w-full transition-colors placeholder:text-text-muted focus:bg-muted keyboard:focus-visible:ring-0 [@media(forced-colors:none)]:focus-visible:outline-transparent'
          )}
        />
        <AutocompleteContent
          {...theme}
          data-testid="workspace-browser-address-suggestions"
          data-embedded-browser-occlusion
          sideOffset={4}
          collisionPadding={8}
          className={cn(theme.className, controlPopup, 'w-[var(--anchor-width)]')}
        >
          <AutocompleteList>
            <AutocompleteItem
              data-testid="workspace-browser-address-submit"
              value={action.url}
              label={action.url}
              className={controlOption}
            >
              <ActionIcon className="h-4 w-4 shrink-0 text-text-secondary" aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate">{query}</span>
              <span className="shrink-0 text-xs text-text-secondary">
                {t(
                  action.kind === 'search'
                    ? 'workbench.browser_search_web'
                    : 'workbench.browser_visit_address'
                )}
              </span>
            </AutocompleteItem>
            {tabs.map(tab => (
              <AutocompleteItem
                key={tab.id}
                data-testid="workspace-browser-switch-option"
                value={'__switch__' + tab.id}
                // The SDK skips onValueChange for an unchanged label. Include the
                // visible action on exact matches so it still passes the selected ID.
                label={
                  tab.title === displayAddress ? tab.title + ' · ' + switchTabLabel : tab.title
                }
                title={tab.url}
                className={controlOption}
              >
                <PanelsTopLeft className="size-4 shrink-0 text-text-secondary" />
                <span className="min-w-0 flex-1 truncate">{tab.title}</span>
                <span className="shrink-0 text-xs text-text-secondary">{switchTabLabel}</span>
              </AutocompleteItem>
            ))}
            {removeFailed && (
              <div role="alert" className="p-2 text-sm text-destructive">
                {t('workbench.browser_bar_remove_failed')}
              </div>
            )}
            {entries
              .filter(entry => entry.url !== action.url)
              .map(entry => (
                <Tooltip key={entry.url} label={entry.url ?? ''} onlyWhenTruncated="not-full">
                  <AutocompleteItem
                    data-testid="workspace-browser-address-history-option"
                    data-url={entry.url}
                    data-history-id={entry.id}
                    value={entry.url}
                    label={entry.url}
                    className={controlOption}
                  >
                    <Globe className="h-4 w-4 shrink-0 text-text-secondary" aria-hidden="true" />
                    {entry.title && <span className="max-w-[55%] truncate">{entry.title}</span>}
                    <span className={cn('min-w-0 truncate', entry.title && 'text-text-secondary')}>
                      {entry.url}
                    </span>
                    <Button
                      variant="ghost"
                      size="icon"
                      type="button"
                      tabIndex={-1}
                      className="ml-auto size-7 shrink-0 [@media(pointer:coarse)]:size-11"
                      aria-label={t('workbench.browser_bar_remove')}
                      data-testid="workspace-browser-history-remove"
                      onPointerDown={event => {
                        event.preventDefault()
                        event.stopPropagation()
                      }}
                      onClick={event => {
                        event.preventDefault()
                        event.stopPropagation()
                        remove(entry.id)
                      }}
                    >
                      <X className="size-4" />
                    </Button>
                  </AutocompleteItem>
                </Tooltip>
              ))}
            {action.alternateHostUrl &&
              !entries.some(entry => entry.url === action.alternateHostUrl) && (
                <AutocompleteItem
                  data-testid="workspace-browser-address-host-option"
                  value={action.alternateHostUrl}
                  label={action.alternateHostUrl}
                  className={controlOption}
                >
                  <ArrowUpRight
                    className="h-4 w-4 shrink-0 text-text-secondary"
                    aria-hidden="true"
                  />
                  <span className="truncate">{action.alternateHostUrl}</span>
                </AutocompleteItem>
              )}
            {historyFailed && (
              <AutocompleteItem
                data-testid="workspace-browser-address-history-retry"
                value={retryHistoryValue}
                label={address === historyRetryLabel ? historyErrorLabel : historyRetryLabel}
                className={controlOption}
              >
                <span className="min-w-0 flex-1">{historyErrorLabel}</span>
                <span className="shrink-0 text-xs text-text-secondary">{historyRetryLabel}</span>
              </AutocompleteItem>
            )}
          </AutocompleteList>
        </AutocompleteContent>
      </Autocomplete>
    </form>
  )
}
