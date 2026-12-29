import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { HoverCard } from '@/components/ui/hover-card'
import { useTranslation } from '@/hooks/useTranslation'
import { ArrowRight, Bot, Folder, MessagesSquare } from 'lucide-react'
import { RuntimeInteractionReply } from './RuntimeInteractionReply'
import { canReplyToInteraction, interactionSource } from './runtimeInteractions'
import { useOpenPendingQueue, usePendingSummary } from './usePendingQueue'
import { projectItemId } from './usePendingProjectIssues'

const sourceIcons = { task: MessagesSquare, project: Folder, stand_in: Bot }

export function PendingPreview() {
  const queue = usePendingSummary()
  const open = useOpenPendingQueue()
  const { t } = useTranslation('common')
  // A newer question must not replace the editor while its request is still pending.
  const [pinnedId, setPinnedId] = useState<string>()
  const pinned = pinnedId ? queue?.pendingById.get(pinnedId) : undefined
  if (pinnedId && !pinned) setPinnedId(undefined)
  const request = pinned ?? queue?.request
  const project = queue?.project
  if (!request && !project) return null
  const id = request?.id ?? projectItemId(project!)
  const title = request ? request.task.task.title : project!.item.project_name
  const question = request ? request.question || title : project!.item.title
  const source = request ? interactionSource(request) : 'project'
  const Icon = sourceIcons[source]
  const label = t(`interactions.sources.${source}`)
  const handleOpen = () => open(id)
  return (
    <div className="mt-2 mb-1 shrink-0">
      {/* Keep the pointer and its anchor in the navigation's containing block. */}
      <span
        aria-hidden="true"
        className="pointer-events-none absolute left-[anchor(center)] z-[1] size-2 -translate-x-1/2 -translate-y-[40%] rotate-45 border-l border-t border-border bg-background [position-anchor:--pending-target]"
      />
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
            <p className="text-xs text-text-secondary [overflow-wrap:anywhere]">
              {label} · {title}
            </p>
            {question !== title && (
              <p className="whitespace-pre-wrap font-medium [overflow-wrap:anywhere]">{question}</p>
            )}
            {request && !request.cached && canReplyToInteraction(request) && (
              <RuntimeInteractionReply item={request} detail />
            )}
            <Button
              variant="ghost"
              size="sm"
              data-testid="pending-preview-open"
              onClick={handleOpen}
              className="self-start text-text-secondary"
            >
              {t('interactions.view_context')} <ArrowRight aria-hidden="true" />
            </Button>
          </div>
        }
      >
        <Button
          type="button"
          variant="unstyled"
          data-testid="pending-preview"
          data-interaction-id={id}
          aria-label={`${t('interactions.pending')} · ${label} · ${question}`}
          className="relative flex h-9 w-full items-center gap-2 rounded-[10px] bg-background px-2 text-left text-sm text-text-primary ring-1 ring-inset ring-border hover:ring-text-secondary"
          onClick={handleOpen}
        >
          <Icon aria-hidden="true" className="size-4 shrink-0 text-text-secondary" />
          <span className="min-w-0 flex-1 truncate">{question}</span>
          <ArrowRight aria-hidden="true" className="size-3.5 shrink-0 text-text-secondary" />
        </Button>
      </HoverCard>
    </div>
  )
}
