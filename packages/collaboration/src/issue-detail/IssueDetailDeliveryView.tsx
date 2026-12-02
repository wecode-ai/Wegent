import { useCallback, useRef, useState } from 'react'
import { Button as ControlButton } from '../markdown/Button'
import { useDocumentEvent, useIntersectionEvent } from '../dom-events'
import { IssueDeliveryContent } from './IssueDeliveryContent'
import { IssueDeliveryEditor } from './IssueDeliveryEditor'
import { ArrowLeft, X } from 'lucide-react'
import { cn } from './issueEditorSupport'
import type { IssueDetailModel } from './useSharedIssueDetailModel'
export function IssueDetailDeliveryView({ model }: { model: IssueDetailModel }) {
  const {
    props,
    project,
    extensions,
    onClose,
    editorPort,
    t,
    editable,
    workspacePanel,
    item,
    collections,
    setDeliveries,
    selectedDelivery,
    setSelectedDelivery,
    editingDelivery,
    setEditingDelivery,
    fullScreen,
    editItemId,
    handleKeyDown,
  } = model
  const panelRef = useRef<HTMLElement>(null)
  const observation = useRef<'hidden' | 'visible' | 'reported'>('hidden')
  // Use the immutable receipt key from this detail opening.
  const [correlationId] = useState(() => selectedDelivery?.delivery_correlation_id)
  const viewerId = Number(props.currentUserId ?? project?.current_user_id)
  const creatorId = selectedDelivery?.created_by_user_id ?? 0
  const onViewed = extensions?.onDeliveryDetailViewed
  const observe = Boolean(
    correlationId &&
    onViewed &&
    selectedDelivery?.status === 'delivered' &&
    creatorId > 0 &&
    Number.isSafeInteger(viewerId) &&
    viewerId > 0 &&
    viewerId !== creatorId
  )
  const reportViewed = useCallback(() => {
    if (
      !correlationId ||
      observation.current !== 'visible' ||
      document.visibilityState !== 'visible'
    )
      return
    observation.current = 'reported'
    onViewed?.(correlationId)
  }, [correlationId, onViewed])
  const observeVisibility = useCallback<IntersectionObserverCallback>(
    entries => {
      if (observation.current === 'reported') return
      const entry = entries.at(-1)
      observation.current =
        entry?.isIntersecting && entry.intersectionRatio > 0 ? 'visible' : 'hidden'
      reportViewed()
    },
    [reportViewed]
  )
  useIntersectionEvent(panelRef, observeVisibility, {
    enabled: observe,
    threshold: 0.01,
  })
  useDocumentEvent('visibilitychange', reportViewed, { enabled: observe })

  if (!selectedDelivery || !item) return null
  return (
    <aside
      ref={panelRef}
      data-testid="todo-detail-delivery-panel"
      className={cn(
        'flex min-h-0 min-w-0 flex-col overflow-hidden bg-background',
        workspacePanel
          ? cn(
              'task-detail-workspace-panel-shell relative z-10 h-full shrink-0',
              props.workspacePanelFill && 'task-detail-workspace-panel-fill w-full min-w-0',
              fullScreen && 'is-expanded'
            )
          : 'fixed bottom-0 right-0 top-[38px] z-modal w-[min(760px,calc(100vw-48px))] border-l border-border shadow-xl'
      )}
      onKeyDown={handleKeyDown}
    >
      <header className="flex h-12 items-center border-b border-border px-4">
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="todo-detail-delivery-back"
          onClick={() => {
            setSelectedDelivery(null)
            setEditingDelivery(null)
          }}
          className="flex h-7 items-center gap-1 rounded-lg px-2 text-xs text-text-secondary hover:bg-hover"
        >
          <ArrowLeft className="h-3.5 w-3.5" /> {t('todo.back', '返回')}
        </ControlButton>
        <span className="flex-1" />
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="todo-detail-delivery-close"
          aria-label={t('common.close', '关闭')}
          onClick={onClose}
          className="h-7 w-7 rounded-lg hover:bg-hover"
        >
          <X className="mx-auto h-4 w-4" />
        </ControlButton>
      </header>
      <div className="min-h-0 flex-1 overflow-y-auto p-5">
        <p className="font-mono text-xs text-text-secondary">
          {item.id} · {t('todo.delivered', '已交付')}
        </p>
        <div className="mt-2 flex items-center gap-2">
          <h2 className="min-w-0 flex-1 text-heading-md font-semibold">
            {selectedDelivery.title || item.title}
          </h2>
          {editable &&
            editorPort.deliveries.update &&
            editingDelivery?.id !== selectedDelivery.id && (
              <ControlButton
                variant="unstyled"
                type="button"
                data-testid="delivery-edit"
                onClick={() => setEditingDelivery({ id: selectedDelivery.id })}
                className="h-7 rounded-md px-2 text-sm hover:bg-hover"
              >
                {t('delivery.edit')}
              </ControlButton>
            )}
        </div>
        {editingDelivery?.id === selectedDelivery.id ? (
          <IssueDeliveryEditor
            key={selectedDelivery.id}
            delivery={selectedDelivery}
            issueTitle={item.title}
            api={editorPort.deliveries}
            translate={t}
            onCancel={() => setEditingDelivery(null)}
            onSaved={updated => {
              if (!collections.isActive() || editItemId !== updated.loop_item_id) return
              setSelectedDelivery(current => (current?.id === updated.id ? updated : current))
              setDeliveries(current =>
                current.map(delivery => (delivery.id === updated.id ? updated : delivery))
              )
              setEditingDelivery(current => (current === editingDelivery ? null : current))
            }}
          />
        ) : (
          <IssueDeliveryContent delivery={selectedDelivery} translate={t} />
        )}
      </div>
    </aside>
  )
}
