import { useState, type ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { HoverCard } from '@/components/ui/hover-card'
import { useTranslation } from '@/hooks/useTranslation'
import { Bot, Folder, MessagesSquare } from 'lucide-react'
import { interactionSource } from './runtimeInteractions'
import { useOpenPendingQueue, usePendingSummary } from './usePendingQueue'
import { pendingProjectRow } from './pendingWorkRows'
import { usePreviewTextScroll } from './usePreviewTextScroll'
import { pendingCardClass, PendingPreviewContent } from './PendingPreviewContent'

const sourceIcons = { task: MessagesSquare, project: Folder, stand_in: Bot }

export function PendingPreview({ children }: { children?: ReactNode }) {
  const queue = usePendingSummary()
  const open = useOpenPendingQueue()
  const { t } = useTranslation('common')
  // A newer question must not replace the editor while its request is still pending.
  const [pin, setPin] = useState<{ id: string; focus: boolean }>()
  const pinnedId = pin?.id
  const pinned = pinnedId ? queue?.pendingById.get(pinnedId) : undefined
  const pinnedProject = pinnedId && !pinned ? queue?.findProject(pinnedId) : undefined
  if (pinnedId && !pinned && !pinnedProject) setPin(undefined)
  const request = pinnedProject ? undefined : (pinned ?? queue?.request)
  const issue = pinnedProject ?? queue?.project
  const project = !request && issue ? pendingProjectRow(issue) : undefined
  const id = request?.id ?? project?.id
  const handleOpen = () => open(id)
  const { handlers, setText } = usePreviewTextScroll(handleOpen)
  if (!request && !project) return children ?? null
  const title = request ? request.task.task.title : project!.title
  const question = request ? request.question || title : project!.question
  const source = request ? interactionSource(request) : 'project'
  const Icon = sourceIcons[source]
  const label = t(`interactions.sources.${source}`)
  return (
    <div className="workspace-rail-preview electron-titlebar-interactive-region mr-1 w-full min-w-0 max-w-72">
      <HoverCard
        pinned={Boolean(pinnedId)}
        testId="pending-preview-card"
        interactive
        showClose
        openOnFocus
        pinOnInteraction
        onPinnedChange={next => setPin(next && id ? { id, focus: false } : undefined)}
        pinOnInteractionSelector="[data-pending-editor]"
        closeLabel={t('interactions.close_preview')}
        cardClassName={pendingCardClass}
        estimatedWidth={null}
        content={
          <PendingPreviewContent
            key={id}
            focusOnMount={pin?.focus}
            onSelect={next => setPin({ id: next.id, focus: true })}
            label={label}
            title={title}
            question={question}
            request={request}
            project={project}
            onOpen={handleOpen}
          />
        }
      >
        <Button
          type="button"
          variant="unstyled"
          showTooltip={false}
          data-testid="pending-preview"
          data-interaction-id={id}
          aria-label={`${t('interactions.pending')} · ${label} · ${question}`}
          className="flex h-7 w-full min-w-0 touch-pan-y select-none items-center gap-1.5 rounded-lg border border-sidebar-text-primary/15 bg-transparent px-2 text-left text-sm text-sidebar-text-secondary hover:bg-sidebar-hover hover:text-sidebar-text-primary keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-inset keyboard:focus-visible:ring-focus"
          {...handlers}
        >
          <Icon aria-hidden="true" className="size-4 shrink-0" />
          <span
            ref={setText}
            data-testid="pending-preview-text"
            className="pending-preview-scroll horizontal-scroll-fade min-w-0 flex-1 overflow-x-auto overflow-y-hidden overscroll-x-contain whitespace-nowrap scrollbar-none"
          >
            <span className="pending-preview-content inline-block w-max">{question}</span>
          </span>
        </Button>
      </HoverCard>
    </div>
  )
}
