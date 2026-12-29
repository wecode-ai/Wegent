import { useState } from 'react'
import { createPortal } from 'react-dom'
import { Button } from '@/components/ui/button'
import { HoverCard } from '@/components/ui/hover-card'
import { useTranslation } from '@/hooks/useTranslation'
import { ArrowRight, Bot, Folder, MessagesSquare } from 'lucide-react'
import { RuntimeInteractionReply } from './RuntimeInteractionReply'
import { canReplyToInteraction, interactionSource } from './runtimeInteractions'
import { useOpenPendingQueue, usePendingSummary } from './usePendingQueue'
import { projectItemId } from './usePendingProjectIssues'

const sourceIcons = { task: MessagesSquare, project: Folder, stand_in: Bot }

function RailBrand() {
  const { t } = useTranslation('common')
  return (
    <span
      data-testid="workspace-rail-brand"
      className="electron-titlebar-drag-region mr-1 w-full min-w-0 max-w-72 truncate px-1 text-sm font-medium text-sidebar-text-secondary"
    >
      {t('workbench.brand')}
    </span>
  )
}

export function PendingPreview({ enabled }: { enabled: boolean }) {
  return enabled ? <QueuePreview /> : <RailBrand />
}

function QueuePreview() {
  const queue = usePendingSummary()
  const open = useOpenPendingQueue()
  const { t } = useTranslation('common')
  // A newer question must not replace the editor while its request is still pending.
  const [pinnedId, setPinnedId] = useState<string>()
  const pinned = pinnedId ? queue?.pendingById.get(pinnedId) : undefined
  if (pinnedId && !pinned) setPinnedId(undefined)
  const request = pinned ?? queue?.request
  const project = queue?.project
  if (!request && !project) return <RailBrand />
  const id = request?.id ?? projectItemId(project!)
  const title = request ? request.task.task.title : project!.item.project_name
  const question = request ? request.question || title : project!.item.title
  const source = request ? interactionSource(request) : 'project'
  const Icon = sourceIcons[source]
  const label = t(`interactions.sources.${source}`)
  const handleOpen = () => open(id)
  return (
    <div className="electron-titlebar-interactive-region mr-1 w-full min-w-0 max-w-72">
      {/* Both anchors must precede the pointer, outside the scrollable sidebar. */}
      {createPortal(
        <span
          data-testid="pending-preview-pointer"
          aria-hidden="true"
          className="pointer-events-none fixed left-[anchor(--pending-tab_center,-100px)] top-[anchor(--pending-preview_bottom,-100px)] z-chrome h-1.5 w-3 -translate-x-1/2 bg-[rgb(var(--color-sidebar-attention))] [clip-path:polygon(0_0,100%_0,50%_100%)]"
        />,
        document.body
      )}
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
          className="flex h-8 w-full min-w-0 items-center gap-1.5 rounded-lg bg-primary/10 px-2 text-left text-sm text-sidebar-text-secondary [anchor-name:--pending-preview] hover:bg-primary/15 hover:text-sidebar-text-primary keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-inset keyboard:focus-visible:ring-focus"
          onClick={handleOpen}
        >
          <Icon
            aria-hidden="true"
            className="size-3.5 shrink-0 text-[rgb(var(--color-sidebar-attention))]"
          />
          <span className="min-w-0 flex-1 truncate">{question}</span>
        </Button>
      </HoverCard>
    </div>
  )
}
