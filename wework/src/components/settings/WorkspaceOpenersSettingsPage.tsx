import { useLocalWorkspaceOpeners } from '@/hooks/useLocalWorkspaceOpeners'
import { useTranslation } from '@/hooks/useTranslation'
import { workspaceOpenerShortcutErrorMessage } from '@/lib/workspace-opener-errors'
import { localWorkspaceOpenerLabel } from '@/lib/local-workspace-openers'
import {
  orderWorkspaceOpeners,
  preserveUnavailableWorkspaceOpenerOrder,
  resetWorkspaceOpenerDisplayPreferences,
  setWorkspaceOpenerDisplayPreferences,
  useWorkspaceOpenerDisplayPreferences,
  type WorkspaceOpenerDisplayPreferences,
} from '@/lib/workspace-opener-preferences'
import { SettingsGroup, SettingsRow } from '@wegent/collaboration/controls/SettingsLayout'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { useFocusRequest } from '@wegent/collaboration/dom-events'
import { ArrowDown, ArrowUp, Loader2, RefreshCw, RotateCcw } from 'lucide-react'
import { useRef, useState } from 'react'
import { LocalWorkspaceOpenerIcon } from '../layout/workspace-panels/LocalWorkspaceOpenerMenu'
import { SettingsPage, SettingsPageHeader, SettingsSwitch } from './settings-ui'

export function WorkspaceOpenersSettingsPage() {
  const { t } = useTranslation('common')
  const snapshot = useLocalWorkspaceOpeners(true)
  const [refreshCompletedCount, setRefreshCompletedCount] = useState(0)
  const [pendingSave, setPendingSave] = useState<
    | { kind: 'preferences'; preferences: WorkspaceOpenerDisplayPreferences }
    | { kind: 'reset' }
    | null
  >(null)
  const sectionsRef = useRef<HTMLDivElement>(null)
  const [focusOpenerRequest, setFocusOpenerRequest] = useState<{
    id: string
    nonce: number
  }>()
  useFocusRequest(sectionsRef, focusOpenerRequest, {
    enabled: focusOpenerRequest !== undefined,
    selector: focusOpenerRequest
      ? `[data-testid="workspace-opener-visible-${focusOpenerRequest.id}"]`
      : undefined,
    preventScroll: true,
  })
  const displayPreferences = useWorkspaceOpenerDisplayPreferences()
  const available = (snapshot.data ?? []).filter(opener => opener.available)
  const ordered = orderWorkspaceOpeners(available, displayPreferences)
  const hidden = new Set(displayPreferences.hidden)
  const shown = ordered.filter(opener => !hidden.has(opener.id))
  const hiddenOpeners = ordered.filter(opener => hidden.has(opener.id))
  const hasLoadedCatalog = snapshot.data !== undefined
  const refreshPending = snapshot.status === 'loading'
  const initialLoading = !hasLoadedCatalog && (refreshPending || !snapshot.settled)
  const shortcutError = workspaceOpenerShortcutErrorMessage(
    snapshot.data?.find(opener => opener.shortcutError)?.shortcutError,
    t
  )
  const hasDisplayPreferences =
    displayPreferences.hidden.length > 0 || displayPreferences.displayOrder.length > 0

  const saveDisplayPreferences = (next: WorkspaceOpenerDisplayPreferences) => {
    if (setWorkspaceOpenerDisplayPreferences(next)) setPendingSave(null)
    else setPendingSave({ kind: 'preferences', preferences: next })
  }

  const resetDisplayPreferences = () => {
    if (resetWorkspaceOpenerDisplayPreferences()) setPendingSave(null)
    else setPendingSave({ kind: 'reset' })
  }

  const retryPendingSave = () => {
    if (!pendingSave) return
    if (pendingSave.kind === 'reset') resetDisplayPreferences()
    else saveDisplayPreferences(pendingSave.preferences)
  }

  const refreshOpeners = async () => {
    await snapshot.refresh()
    setRefreshCompletedCount(count => count + 1)
  }

  const setVisible = (id: string, visible: boolean) => {
    const nextHidden = new Set(displayPreferences.hidden)
    if (visible) nextHidden.delete(id)
    else nextHidden.add(id)
    saveDisplayPreferences({
      displayOrder: preserveUnavailableWorkspaceOpenerOrder(
        displayPreferences.displayOrder,
        ordered.map(opener => opener.id)
      ),
      hidden: [...nextHidden],
    })
    setFocusOpenerRequest(current => ({ id, nonce: (current?.nonce ?? 0) + 1 }))
  }

  const move = (id: string, direction: -1 | 1) => {
    const visibleIds = shown.map(opener => opener.id)
    const index = visibleIds.indexOf(id)
    const target = index + direction
    if (index < 0 || target < 0 || target >= visibleIds.length) return
    ;[visibleIds[index], visibleIds[target]] = [visibleIds[target], visibleIds[index]]
    let nextVisibleIndex = 0
    const nextOrder = ordered.map(opener =>
      hidden.has(opener.id) ? opener.id : visibleIds[nextVisibleIndex++]
    )
    saveDisplayPreferences({
      displayOrder: preserveUnavailableWorkspaceOpenerOrder(
        displayPreferences.displayOrder,
        nextOrder
      ),
      hidden: displayPreferences.hidden,
    })
  }

  const loadError =
    snapshot.status === 'error' || shortcutError ? (
      <SettingsGroup data-testid="workspace-openers-load-error">
        <SettingsRow
          label={
            <span className="text-destructive">{t('workbench.workspace_openers_load_failed')}</span>
          }
          description={
            shortcutError ? (
              <span className="text-xs text-destructive" title={shortcutError}>
                {shortcutError}
              </span>
            ) : undefined
          }
        >
          <ControlButton
            variant="secondary"
            size="sm"
            type="button"
            data-testid="workspace-openers-load-error-retry"
            disabled={refreshPending}
            onClick={() => void refreshOpeners()}
          >
            {t('workbench.retry')}
          </ControlButton>
        </SettingsRow>
      </SettingsGroup>
    ) : null

  const renderOpenerRow = (
    opener: (typeof ordered)[number],
    index: number,
    canReorder: boolean
  ) => {
    const visible = !hidden.has(opener.id)
    const label = localWorkspaceOpenerLabel(opener, t)
    return (
      <SettingsRow
        key={opener.id}
        data-testid={`workspace-opener-row-${opener.id}`}
        data-visible={visible ? 'true' : 'false'}
        data-order={canReorder ? index : undefined}
        label={
          <span className="flex items-center gap-2">
            <LocalWorkspaceOpenerIcon
              opener={opener.id}
              iconDataUrl={opener.iconDataUrl}
              className="h-8 w-8"
            />
            <span data-testid={`workspace-opener-label-${opener.id}`}>{label}</span>
          </span>
        }
        description={
          opener.id === 'rex' ? (
            <span className="grid min-h-8 gap-0.5 pl-10 pt-1.5 leading-4">
              <span>{t('workbench.workspace_openers_rex_remote_control_hint')}</span>
              <span>{t('workbench.workspace_openers_rex_session_hint')}</span>
            </span>
          ) : (
            <span className="block min-h-8 pl-10 pt-1.5" aria-hidden="true" />
          )
        }
      >
        <div className="flex items-center gap-1">
          {canReorder && (
            <>
              <ControlButton
                variant="ghost"
                size="icon"
                type="button"
                aria-label={t('workbench.workspace_openers_move_up', {
                  name: label,
                })}
                title={t('workbench.workspace_openers_move_up', { name: label })}
                data-testid={`workspace-opener-move-up-${opener.id}`}
                disabled={index === 0}
                onClick={() => move(opener.id, -1)}
              >
                <ArrowUp className="h-4 w-4" />
              </ControlButton>
              <ControlButton
                variant="ghost"
                size="icon"
                type="button"
                aria-label={t('workbench.workspace_openers_move_down', {
                  name: label,
                })}
                title={t('workbench.workspace_openers_move_down', { name: label })}
                data-testid={`workspace-opener-move-down-${opener.id}`}
                disabled={index === shown.length - 1}
                onClick={() => move(opener.id, 1)}
              >
                <ArrowDown className="h-4 w-4" />
              </ControlButton>
            </>
          )}
          <SettingsSwitch
            data-testid={`workspace-opener-visible-${opener.id}`}
            checked={visible}
            aria-label={t(
              visible
                ? 'workbench.workspace_openers_hide_action'
                : 'workbench.workspace_openers_show_action',
              { name: label }
            )}
            onCheckedChange={checked => setVisible(opener.id, checked)}
          />
        </div>
      </SettingsRow>
    )
  }

  return (
    <SettingsPage data-testid="workspace-openers-settings-page">
      <SettingsPageHeader
        title={t('workbench.workspace_openers_title')}
        description={t('workbench.workspace_openers_description')}
        actions={
          <div className="flex items-center gap-2">
            {hasDisplayPreferences && (
              <ControlButton
                variant="ghost"
                size="sm"
                type="button"
                data-testid="workspace-openers-reset"
                onClick={resetDisplayPreferences}
              >
                <RotateCcw className="h-4 w-4" />
                {t('workbench.workspace_openers_reset')}
              </ControlButton>
            )}
            <ControlButton
              variant="secondary"
              size="sm"
              type="button"
              data-testid="workspace-openers-refresh"
              data-refresh-completed={refreshCompletedCount}
              onClick={() => void refreshOpeners()}
              disabled={refreshPending}
            >
              {refreshPending ? (
                <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />
              ) : (
                <RefreshCw className="h-4 w-4" />
              )}
              {t('workbench.workspace_openers_refresh')}
            </ControlButton>
          </div>
        }
      />

      {pendingSave && (
        <SettingsGroup role="alert" data-testid="workspace-openers-save-error">
          <SettingsRow
            label={
              <span className="text-destructive">
                {t('workbench.workspace_openers_save_failed')}
              </span>
            }
            description={
              <span className="text-xs text-text-secondary">
                {t('workbench.workspace_openers_save_failed_hint')}
              </span>
            }
          >
            <ControlButton
              variant="secondary"
              size="sm"
              type="button"
              data-testid="workspace-openers-save-error-retry"
              onClick={retryPendingSave}
            >
              {t('workbench.retry')}
            </ControlButton>
          </SettingsRow>
        </SettingsGroup>
      )}

      {loadError && !hasLoadedCatalog ? (
        loadError
      ) : initialLoading ? (
        <div className="flex items-center gap-2 py-6 text-sm text-text-secondary">
          <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />
          {t('common.loading')}
        </div>
      ) : ordered.length === 0 ? (
        <div className="space-y-6">
          {loadError}
          <div
            data-testid="workspace-openers-empty"
            className="rounded-lg bg-surface px-4 py-8 text-center text-sm text-text-secondary"
          >
            {t('workbench.workspace_openers_empty')}
          </div>
        </div>
      ) : (
        <div ref={sectionsRef} className="space-y-6">
          {loadError}
          <section data-testid="workspace-openers-visible-section">
            <h2 className="mb-2 text-sm font-semibold text-text-primary">
              {t('workbench.workspace_openers_visible_section')}
            </h2>
            {shown.length === 0 ? (
              <div className="rounded-2xl border border-border bg-surface/70 px-4 py-5 text-sm text-text-secondary">
                {t('workbench.workspace_openers_visible_empty')}
              </div>
            ) : (
              <SettingsGroup>
                {shown.map((opener, index) => renderOpenerRow(opener, index, true))}
              </SettingsGroup>
            )}
          </section>
          {hiddenOpeners.length > 0 && (
            <section data-testid="workspace-openers-hidden-section">
              <h2 className="mb-2 text-sm font-semibold text-text-primary">
                {t('workbench.workspace_openers_hidden_section')}
              </h2>
              <SettingsGroup>
                {hiddenOpeners.map((opener, index) => renderOpenerRow(opener, index, false))}
              </SettingsGroup>
            </section>
          )}
        </div>
      )}
    </SettingsPage>
  )
}
