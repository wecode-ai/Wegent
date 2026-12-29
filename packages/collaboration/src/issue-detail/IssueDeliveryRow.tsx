import { Button as ControlButton } from '../markdown/Button'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { deliveryMessages } from './deliveryMessages'
import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useIntersectionEvent } from '../dom-events'
import { ChevronRight, Package } from 'lucide-react'
import type { CollaborationTranslate } from '../i18n'
import type {
  SharedIssueDetailDelivery,
  SharedIssueDetailDeliveryDetail,
} from './createSharedIssueDetailPort'
import { formatIssueTimestamp } from './issueTimestamp'
import { Tooltip } from '../controls/Tooltip'

const PREVIEW_LIMIT = 255

function deliverySummary(delivery: SharedIssueDetailDelivery) {
  const markdown = delivery.markdown?.trim()
  return {
    creatorId: delivery.created_by_user_id,
    hasNotes: Boolean(markdown),
    preview: markdown
      ?.slice(0, PREVIEW_LIMIT)
      .split(/\r?\n/, 1)[0]
      .replace(/^#{1,6}\s+/, ''),
    messageCount: delivery.message_count ?? deliveryMessages(delivery.chat).length,
  }
}

export function IssueDeliveryRow({
  delivery,
  getDelivery,
  memberName,
  onOpen,
  translate,
}: {
  delivery: SharedIssueDetailDelivery
  getDelivery(id: string): Promise<SharedIssueDetailDeliveryDetail>
  memberName(id: number): string | null
  onOpen(id: string): void
  translate: CollaborationTranslate
}) {
  const { id, version, markdown } = delivery
  const title = delivery.title?.trim()
  const needsPreview = !title && markdown === undefined && delivery.has_notes !== false
  const row = useRef<HTMLButtonElement>(null)
  const [revealed, setRevealed] = useState(() => typeof IntersectionObserver === 'undefined')
  const reveal = useCallback<IntersectionObserverCallback>(entries => {
    if (entries.some(entry => entry.isIntersecting)) setRevealed(true)
  }, [])
  useIntersectionEvent(row, reveal, { enabled: needsPreview && !revealed })
  const resource = useMemo(
    () =>
      needsPreview && revealed
        ? createAsyncResource(JSON.stringify([id, version]), () =>
            getDelivery(id).then(deliverySummary)
          )
        : null,
    [id, version, getDelivery, needsPreview, revealed]
  )
  const state = useSyncExternalStore(
    resource?.subscribe ?? subscribeIdleResource,
    resource?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  const failed = state.status === 'error'
  const snapshot = useMemo(
    () => (delivery.markdown === undefined ? state.data : deliverySummary(delivery)),
    [delivery, state.data]
  )
  const notePreview = title || snapshot?.preview
  const messageCount = snapshot?.messageCount ?? delivery.message_count ?? 0
  const attachments = useMemo(
    () => ({
      paths: delivery.assets.map(asset => asset.relative_path).join('\n'),
      names: delivery.assets.map(asset => asset.display_name || asset.relative_path).join('、'),
    }),
    [delivery.assets]
  )
  const contents: string[] = []
  if (snapshot?.hasNotes ?? delivery.has_notes)
    contents.push(translate('todo.delivery_notes', '交付说明'))
  if (messageCount > 0) {
    contents.push(
      translate('todo.delivery_message_count', '{{count}} 条消息', {
        count: messageCount,
      })
    )
  }
  if (delivery.assets.length)
    contents.push(
      translate('todo.attachment_count', '{{count}} 个附件', {
        count: delivery.assets.length,
      })
    )
  if (needsPreview && !snapshot)
    contents.push(
      failed
        ? translate('todo.delivery_summary_failed', '内容加载失败，点击查看')
        : translate('todo.delivery_summary_loading', '正在加载内容…')
    )
  if (!notePreview && contents.length === 0)
    contents.push(translate('todo.delivery_empty', '无交付内容'))
  const creatorId = delivery.created_by_user_id ?? snapshot?.creatorId
  const creator =
    creatorId == null
      ? translate('todo.delivery_unknown_author', '交付人未知')
      : memberName(creatorId) ||
        translate('todo.delivery_author_id', '用户 #{{id}}', { id: creatorId })
  const at = delivery.delivered_at ?? delivery.created_at

  return (
    <ControlButton
      ref={row}
      variant="unstyled"
      type="button"
      data-testid={`todo-detail-open-delivery-${delivery.id}`}
      onClick={() => onOpen(delivery.id)}
      className="task-detail-workspace-sub-row w-full text-left"
    >
      <Package className="h-4 w-4 shrink-0 text-text-muted" />
      <span className="min-w-0 flex-1 py-1">
        {notePreview && (
          <Tooltip label={notePreview ?? ''} onlyWhenTruncated="not-full">
            <span className="block truncate text-sm font-medium text-text-primary">
              {notePreview}
            </span>
          </Tooltip>
        )}
        {contents.length > 0 && (
          <span className="block text-sm text-text-primary">{contents.join(' · ')}</span>
        )}
        {delivery.assets.length > 0 && (
          <Tooltip label={attachments.paths ?? ''} onlyWhenTruncated="not-full">
            <span className="mt-0.5 block truncate text-xs text-text-secondary">
              {attachments.names}
            </span>
          </Tooltip>
        )}
        <span className="mt-0.5 block text-xs text-text-muted">
          {translate('todo.delivery_by', '{{name}} 交付', { name: creator })} ·{' '}
          <time dateTime={at}>{formatIssueTimestamp(at)}</time>
        </span>
      </span>
      <ChevronRight className="h-4 w-4 shrink-0 text-text-muted" />
    </ControlButton>
  )
}
