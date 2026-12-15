import { ChevronRight, MessageCircle } from 'lucide-react'
import type { ReactNode } from 'react'
import type { CollaborationTranslate } from '../i18n'
import { activityClassNames as cn } from '../issue-detail/activityClassNames'
import { Button as ControlButton } from '../markdown/Button'
import { DESKTOP_CHAT_CONTENT_WIDTH_CLASS } from './conversationLayout'

/** Native side-conversation layout. Hosts supply the shared message and composer adapters. */
export function TemporaryConversationLayout({
  testId = 'right-workspace-chat-panel',
  emptyStateText,
  messageCount,
  loading = false,
  loadError,
  onRetry,
  expanded = false,
  wideComposer = false,
  contentWidthClassName,
  showWorkbenchBackground = false,
  onRestoreConversation,
  translate: t,
  children,
  composer,
  bodyOverride,
  bodyOverrideVisible = Boolean(bodyOverride),
}: {
  testId?: string
  emptyStateText: string
  messageCount: number
  loading?: boolean
  loadError?: string | null
  onRetry?(): void
  expanded?: boolean
  wideComposer?: boolean
  contentWidthClassName?: string
  showWorkbenchBackground?: boolean
  onRestoreConversation?(): void
  translate: CollaborationTranslate
  children: ReactNode
  composer: ReactNode
  bodyOverride?: ReactNode
  bodyOverrideVisible?: boolean
}) {
  const hasRestoreButton = expanded && Boolean(onRestoreConversation)
  const hasComposerContent = Boolean(composer) || hasRestoreButton
  const overlayExpandedComposer =
    expanded && hasComposerContent && !bodyOverrideVisible && messageCount > 0

  return (
    <section
      data-testid={testId}
      aria-busy={loading}
      className="flex min-h-0 min-w-0 flex-1 flex-col"
    >
      <div className={bodyOverrideVisible ? 'hidden' : 'contents'} inert={bodyOverrideVisible}>
        {messageCount > 0 ? (
          children
        ) : loading ? (
          <div
            className="flex flex-1 flex-col gap-4 p-8 motion-safe:animate-pulse"
            aria-busy="true"
            data-testid="temporary-conversation-loading"
          >
            <div className="h-4 w-2/3 rounded bg-muted" />
            <div className="h-4 w-1/2 rounded bg-muted" />
            <div className="h-4 w-3/4 rounded bg-muted" />
          </div>
        ) : loadError ? (
          <div
            role="alert"
            className="flex flex-1 flex-col items-center justify-center gap-3 px-8 text-center text-sm text-text-secondary"
          >
            <p>{t('activity.task_activity_transcript_unavailable')}</p>
            <p>
              {loadError.startsWith('device_offline:')
                ? t('activity.task_activity_device_offline')
                : loadError}
            </p>
            {onRetry ? (
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid="temporary-conversation-retry"
                onClick={onRetry}
                className="min-h-11 rounded-md px-3 py-2 hover:bg-muted md:min-h-8"
              >
                {t('activity.retry')}
              </ControlButton>
            ) : null}
          </div>
        ) : (
          <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-3 px-8 text-center text-sm text-text-secondary">
            {emptyStateText && (
              <>
                <MessageCircle aria-hidden="true" className="h-5 w-5 text-text-secondary" />
                <p>{emptyStateText}</p>
              </>
            )}
          </div>
        )}
      </div>
      {bodyOverride && (
        <div className={bodyOverrideVisible ? 'contents' : 'hidden'}>{bodyOverride}</div>
      )}
      <div
        data-testid="right-workspace-chat-composer-shell"
        className={cn(
          'shrink-0',
          expanded
            ? cn(
                'pointer-events-none relative z-10 w-full bg-transparent',
                hasComposerContent && 'pb-2 pt-6',
                overlayExpandedComposer && '-mt-6'
              )
            : showWorkbenchBackground
              ? cn('bg-transparent', hasComposerContent && 'pb-2 pt-3')
              : cn('bg-background', hasComposerContent && 'pb-2 pt-3')
        )}
      >
        {overlayExpandedComposer && !showWorkbenchBackground ? (
          <>
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 top-0 h-6 bg-gradient-to-t from-background to-transparent"
            />
            <div
              aria-hidden="true"
              className="pointer-events-none absolute inset-x-0 bottom-0 top-6 bg-background"
            />
          </>
        ) : null}
        <div
          className={cn(
            expanded &&
              (wideComposer
                ? 'relative mx-auto w-[min(68rem,calc(100%_-_2rem))] max-w-[calc(100%_-_2rem)]'
                : contentWidthClassName
                  ? cn('relative', contentWidthClassName)
                  : 'relative mx-auto w-[min(46rem,calc(100%_-_2rem))] max-w-[calc(100%_-_2rem)]')
          )}
        >
          {hasRestoreButton ? (
            <ControlButton
              variant="outline"
              size="sm"
              type="button"
              data-testid="restore-conversation-from-expanded-workspace-button"
              className="pointer-events-auto mb-1 flex h-8 w-full items-center justify-between rounded-xl border border-border/45 bg-background/95 px-4 text-xs text-text-secondary shadow-sm hover:bg-muted hover:text-text-primary"
              onClick={onRestoreConversation}
            >
              <span>{t('workbench.latest_conversation_turn')}</span>
              <ChevronRight className="h-4 w-4" aria-hidden="true" />
            </ControlButton>
          ) : null}
          <div
            data-testid="side-chat-composer-layout"
            className={cn(
              'pointer-events-auto',
              !expanded && (contentWidthClassName ?? DESKTOP_CHAT_CONTENT_WIDTH_CLASS)
            )}
          >
            {composer}
          </div>
        </div>
      </div>
    </section>
  )
}
