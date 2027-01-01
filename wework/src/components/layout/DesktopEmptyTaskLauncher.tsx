import { ConversationFindBar } from '@/components/chat/ConversationFindBar'
import { useConversationFind } from '@/components/chat/useConversationFind'
import { DshContributionSlotSurface } from '@/features/dsh-runtime/DshContributionSlotSurface'
import { WEWORK_DSH_SLOTS } from '@/features/dsh-runtime/dshUiSlots'
import { useTranslation } from '@/hooks/useTranslation'
import type homeTips from '@/i18n/locales/en/homeTips.json'
import { focusComposerAtEnd, WORKBENCH_NEW_CHAT_FOCUS_EVENT } from '@/lib/workbenchComposerFocus'
import { focusEditorTarget, useDOMEvent } from '@wegent/collaboration/dom-events'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { ChevronRight, Lightbulb } from 'lucide-react'
import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react'
import { TaskHomeGuide, type TaskHomeGuidance } from './TaskHomeGuide'

const EMPTY_CONVERSATION = { messages: [] }

const initialTip = Math.random()
let nextHomeTipIndex: number | undefined

function takeNextTip(count: number, current?: number) {
  const next = nextHomeTipIndex ?? Math.floor(initialTip * count)
  const index = next === current ? (current + 1) % count : next
  nextHomeTipIndex = (index + 1) % count
  return index
}

function HomeTip() {
  const { t, i18n } = useTranslation(['common', 'homeTips'])
  const tips: typeof homeTips = i18n.getResourceBundle(
    i18n.resolvedLanguage ?? i18n.language,
    'homeTips'
  )
  const count = tips.items.length
  const [index, setIndex] = useState(() => nextHomeTipIndex ?? Math.floor(initialTip * count))
  const claimed = useRef(false)
  // Claim once at commit so panes mounting together receive consecutive tips.
  const showTip = useCallback(
    (node: HTMLDivElement | null) => {
      if (!node || claimed.current) return
      claimed.current = true
      setIndex(takeNextTip(count))
    },
    [count]
  )
  const nextLabel = t('workbench.next_home_tip')

  return (
    <div
      ref={showTip}
      className="mb-2 flex items-center gap-2 pl-3 pr-1 text-sm text-text-secondary [container-type:inline-size]"
    >
      <div className="flex min-w-0 flex-1 items-start gap-2">
        <Lightbulb aria-hidden="true" className="mt-0.5 size-4 shrink-0" />
        <span aria-live="polite" aria-atomic="true" className="min-w-0 text-pretty break-words">
          <span className="mr-1 font-medium text-text-primary">
            {t(`homeTips:modules.${tips.items[index].module}`)}
          </span>{' '}
          {t(`homeTips:items.${index}.text`)}
        </span>
      </div>
      <div className="flex min-h-[2lh] items-center self-end">
        <ControlButton
          type="button"
          variant="ghost"
          size="sm"
          className="gap-1 px-2 text-text-secondary hover:text-text-primary max-md:min-w-11"
          aria-label={nextLabel}
          data-testid="home-next-tip"
          onClick={() => setIndex(takeNextTip(count, index))}
        >
          <span className="[@container(max-width:28rem)]:hidden">{nextLabel}</span>
          <ChevronRight aria-hidden="true" />
        </ControlButton>
      </div>
    </div>
  )
}

interface DesktopEmptyTaskLauncherProps {
  guidance?: TaskHomeGuidance
  projectName?: string | null
  onOpenProjectSelector: (anchorElement: HTMLButtonElement) => void
  onSelectSuggestion: (prompt: string) => void
  composer: ReactNode
  connectorAuthCard?: ReactNode
  /** Defaults to the workbench empty-state composer input. */
  composerInputTestId?: string
  compact?: boolean
  visible?: boolean
  searchEnabled?: boolean
  searchShortcutsActive?: boolean
  /** Home contributions render translucent surfaces when the workbench background is visible. */
  showWorkbenchBackground?: boolean
}

export function DesktopEmptyTaskLauncher({
  guidance,
  projectName,
  onOpenProjectSelector,
  onSelectSuggestion,
  composer,
  connectorAuthCard,
  composerInputTestId = 'chat-message-input',
  compact = false,
  visible = true,
  searchEnabled = false,
  searchShortcutsActive,
  showWorkbenchBackground = false,
}: DesktopEmptyTaskLauncherProps) {
  const { t } = useTranslation('common')
  const launcherRef = useRef<HTMLElement>(null)
  const find = useConversationFind(
    { ...EMPTY_CONVERSATION, findSurfaceRef: launcherRef, shortcutsActive: searchShortcutsActive },
    visible && searchEnabled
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
    window.requestAnimationFrame(focusComposer)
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

  const contentWidth = 'mx-auto w-[min(46rem,calc(100%_-_2rem))] min-w-0 shrink-0'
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
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
            <div className="my-auto shrink-0 pb-8">
              <DshContributionSlotSurface
                attachedClassName="w-full"
                slot={WEWORK_DSH_SLOTS.home}
                props={{ heading, onSelectSuggestion: selectSuggestion, showWorkbenchBackground }}
              />
            </div>
          </div>
          <div className={`${contentWidth} max-h-[50%] overflow-y-auto`} hidden={!visible}>
            {guidance ? (
              <TaskHomeGuide
                {...guidance}
                visible={visible}
                projectName={projectName}
                onFocusComposer={() =>
                  launcherRef.current?.querySelector<HTMLElement>(composerInputSelector)?.focus()
                }
                onInsert={selectSuggestion}
              >
                <HomeTip />
              </TaskHomeGuide>
            ) : (
              visible && <HomeTip />
            )}
          </div>
        </div>
      )}
      <div
        data-testid="desktop-empty-composer-dock"
        className={compact ? 'w-full min-w-0 shrink-0' : contentWidth}
      >
        {connectorAuthCard}
        {composer}
      </div>
    </section>
  )
}
