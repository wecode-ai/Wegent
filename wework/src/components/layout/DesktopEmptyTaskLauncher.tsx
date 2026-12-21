import { ConversationFindBar } from '@/components/chat/ConversationFindBar'
import { useConversationFind } from '@/components/chat/useConversationFind'
import { DshContributionSlotSurface } from '@/features/dsh-runtime/DshContributionSlotSurface'
import { WEWORK_DSH_SLOTS } from '@/features/dsh-runtime/dshUiSlots'
import { useTranslation } from '@/hooks/useTranslation'
import { focusComposerAtEnd, WORKBENCH_NEW_CHAT_FOCUS_EVENT } from '@/lib/workbenchComposerFocus'
import { focusEditorTarget, useDOMEvent } from '@wegent/collaboration/dom-events'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { useCallback, useMemo, useRef, type ReactNode } from 'react'

const EMPTY_CONVERSATION = { messages: [] }

interface DesktopEmptyTaskLauncherProps {
  projectName?: string | null
  onOpenProjectSelector: (anchorElement: HTMLButtonElement) => void
  onSelectSuggestion: (prompt: string) => void
  composer: ReactNode
  connectorAuthCard?: ReactNode
  /** Defaults to the workbench empty-state composer input. */
  composerInputTestId?: string
  compact?: boolean
  searchActive?: boolean
  searchShortcutsActive?: boolean
  /** Home contributions render translucent surfaces when the workbench background is visible. */
  showWorkbenchBackground?: boolean
}

export function DesktopEmptyTaskLauncher({
  projectName,
  onOpenProjectSelector,
  onSelectSuggestion,
  composer,
  connectorAuthCard,
  composerInputTestId = 'chat-message-input',
  compact = false,
  searchActive = false,
  searchShortcutsActive,
  showWorkbenchBackground = false,
}: DesktopEmptyTaskLauncherProps) {
  const { t } = useTranslation('common')
  const launcherRef = useRef<HTMLElement>(null)
  const find = useConversationFind(
    { ...EMPTY_CONVERSATION, findSurfaceRef: launcherRef, shortcutsActive: searchShortcutsActive },
    searchActive
  )
  const composerInputSelector = `[data-testid="${composerInputTestId}"]`

  const focusComposer = useCallback(() => {
    focusComposerAtEnd(launcherRef.current?.querySelector<HTMLElement>(composerInputSelector))
  }, [composerInputSelector])
  const attachLauncher = useCallback(
    (node: HTMLElement | null) => {
      launcherRef.current = node
      const element = node?.querySelector<HTMLElement>(composerInputSelector)
      if (!element) return
      focusEditorTarget(
        { element, focus: () => focusComposerAtEnd(element) },
        { guardModalFocus: true, onlyFromBodyOrTarget: true }
      )
    },
    [composerInputSelector]
  )
  useDOMEvent('window', WORKBENCH_NEW_CHAT_FOCUS_EVENT, focusComposer)

  const selectSuggestion = (prompt: string) => {
    onSelectSuggestion(prompt)
    window.requestAnimationFrame(() => {
      focusComposerAtEnd(launcherRef.current?.querySelector<HTMLElement>(composerInputSelector))
    })
  }

  const heading = useMemo(
    () => (
      <h1 className="max-w-full text-center text-xl font-normal leading-9 tracking-normal text-text-primary/95">
        {projectName ? (
          <>
            {t('workbench.project_empty_title_prefix', '我们应该在')}{' '}
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="empty-project-title-button"
              onClick={event => onOpenProjectSelector(event.currentTarget)}
              aria-label={projectName}
              className="max-w-[18rem] truncate align-bottom underline decoration-text-muted decoration-dotted underline-offset-4 transition-colors hover:text-text-secondary focus-visible:rounded focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-primary/30"
            >
              {projectName}
            </ControlButton>{' '}
            {t('workbench.project_empty_title_suffix', '中做些什么？')}
          </>
        ) : (
          t('workbench.empty_title', '我们该做什么？')
        )}
      </h1>
    ),
    [onOpenProjectSelector, projectName, t]
  )

  return (
    <section
      ref={attachLauncher}
      data-conversation-find-surface
      data-testid="desktop-empty-composer-frame"
      className={
        compact
          ? 'flex min-h-0 min-w-0 flex-1 flex-col justify-end'
          : 'flex min-h-0 min-w-0 flex-1 flex-col px-6 pb-2 pt-8'
      }
    >
      <ConversationFindBar find={find} />
      {!compact && (
        <div className="flex min-h-0 flex-1 items-center justify-center pb-8">
          <DshContributionSlotSurface
            attachedClassName="w-full"
            slot={WEWORK_DSH_SLOTS.home}
            props={{ heading, onSelectSuggestion: selectSuggestion, showWorkbenchBackground }}
          />
        </div>
      )}
      <div
        data-testid="desktop-empty-composer-dock"
        className={
          compact
            ? 'w-full min-w-0 shrink-0'
            : 'mx-auto w-[min(46rem,calc(100%_-_2rem))] min-w-0 shrink-0'
        }
      >
        {connectorAuthCard}
        {composer}
      </div>
    </section>
  )
}
