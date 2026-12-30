import { useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { HoverCard } from '@/components/ui/hover-card'
import { useTranslation } from '@/hooks/useTranslation'
import { ArrowRight, Bot, Folder, MessagesSquare } from 'lucide-react'
import { ProjectActionLabel } from './IssueWaitingTime'
import { RuntimeInteractionReply } from './RuntimeInteractionReply'
import { interactionReplyTarget, interactionSource } from './runtimeInteractions'
import { useOpenPendingQueue, usePendingSummary } from './usePendingQueue'
import { projectItemId } from './usePendingProjectIssues'
import { usePreviewTextScroll } from './usePreviewTextScroll'
import { InteractionActions, InteractionPrompt, InteractionQuestion } from './InteractionContent'

const sourceIcons = { task: MessagesSquare, project: Folder, stand_in: Bot }

export function PendingPreview({ children }: { children?: ReactNode }) {
  const queue = usePendingSummary()
  const open = useOpenPendingQueue()
  const { t } = useTranslation('common')
  // A newer question must not replace the editor while its request is still pending.
  const [pinnedId, setPinnedId] = useState<string>()
  const pinned = pinnedId ? queue?.pendingById.get(pinnedId) : undefined
  if (pinnedId && !pinned) setPinnedId(undefined)
  const request = pinned ?? queue?.request
  const target = request && interactionReplyTarget(request)
  const project = queue?.project
  const id = request?.id ?? (project && projectItemId(project))
  const handleOpen = () => open(id)
  const { handlers, setText } = usePreviewTextScroll(handleOpen)
  if (!request && !project) return children ?? null
  const title = request ? request.task.task.title : project!.item.project_name
  const question = request ? request.question || title : project!.item.title
  const source = request ? interactionSource(request) : 'project'
  const Icon = sourceIcons[source]
  const label = t(`interactions.sources.${source}`)
  return (
    <div className="workspace-rail-preview electron-titlebar-interactive-region mr-1 w-full min-w-0 max-w-72">
      <HoverCard
        key={id}
        testId="pending-preview-card"
        interactive
        openOnFocus
        pinOnInteraction
        onPinnedChange={next => setPinnedId(next ? request?.id : undefined)}
        pinOnInteractionSelector="input"
        closeLabel={t('interactions.close_preview')}
        estimatedWidth={360}
        content={
          <div className="flex min-w-0 flex-col gap-3">
            <p className="text-sm font-normal text-text-secondary [overflow-wrap:anywhere]">
              {label}
              {title && title !== question && ' · ' + title}
            </p>
            {!request && project?.followUp && (
              <p className="text-sm text-text-secondary">
                <ProjectActionLabel action={project.followUp.kind} since={project.followUp.since} />
              </p>
            )}
            {request && target && <InteractionPrompt item={request} target={target} />}
            <InteractionQuestion testId="pending-preview-question">{question}</InteractionQuestion>
            {request && target && <RuntimeInteractionReply item={request} detail />}
            <InteractionActions>
              <Button
                variant="ghost"
                size="sm"
                data-testid="pending-preview-open"
                onClick={handleOpen}
                className="gap-1.5 px-2 font-normal text-text-secondary"
              >
                {t('interactions.view_context')} <ArrowRight aria-hidden="true" />
              </Button>
            </InteractionActions>
          </div>
        }
      >
        <Button
          type="button"
          variant="unstyled"
          showTooltip={false}
          data-testid="pending-preview"
          data-interaction-id={id}
          aria-label={`${t('interactions.pending')} · ${label} · ${question}`}
          className="flex h-8 w-full min-w-0 touch-pan-y select-none items-center gap-1.5 rounded-lg bg-sidebar-hover px-2 text-left text-sm text-sidebar-text-secondary hover:bg-[rgb(var(--color-sidebar-active))] hover:text-sidebar-text-primary keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-inset keyboard:focus-visible:ring-focus"
          {...handlers}
        >
          <Icon
            aria-hidden="true"
            className="size-3.5 shrink-0 text-[rgb(var(--color-sidebar-attention))]"
          />
          <span
            ref={setText}
            data-testid="pending-preview-text"
            className="pending-preview-scroll horizontal-scroll-fade min-w-0 flex-1 overflow-x-auto overflow-y-hidden overscroll-x-contain whitespace-nowrap scrollbar-none"
          >
            <span className="inline-block w-max">{question}</span>
          </span>
        </Button>
      </HoverCard>
    </div>
  )
}
