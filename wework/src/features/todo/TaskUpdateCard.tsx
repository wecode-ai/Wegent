import { useState, type ReactNode } from 'react'
import { formatIssueTimestamp } from '@wegent/collaboration'
import type { ActivityResultGroup } from '@wegent/collaboration/conversation'
import {
  CollapsiblePanel,
  CollapsibleRoot,
  CollapsibleTrigger,
} from '@wegent/collaboration/controls/Collapsible'
import { ListPagination } from '@wegent/collaboration/controls/ListPagination'
import { ActionMenu, type ActionMenuItem } from '@/components/common/ActionMenu'
import { useTranslation } from '@/hooks/useTranslation'

type Props = {
  messageId: string
  title: string
  summary: string
  status: string
  attention: boolean
  createdAt: string
  original: ReactNode
  group: ActivityResultGroup
  menu: ActionMenuItem[]
  children: ReactNode
}

function Timestamp({ at }: { at: string }) {
  return (
    <time
      dateTime={at}
      className="shrink-0 whitespace-nowrap text-xs tabular-nums text-text-secondary"
    >
      {formatIssueTimestamp(at)}
    </time>
  )
}

const pageSize = 10

function HistoryContent({ group }: Pick<Props, 'group'>) {
  const { t } = useTranslation('common')
  const pages = Math.ceil(group.previousCount / pageSize)
  const [requested, setRequested] = useState(pages - 1)
  const page = Math.min(requested, pages - 1)
  const start = page * pageSize
  return (
    <>
      {Array.from({ length: Math.min(pageSize, group.previousCount - start) }, (_, offset) => {
        const { message, article } = group.previous(start + offset)
        return (
          <div key={message.id} className="min-w-0">
            <Timestamp at={message.createdAt} />
            {article}
          </div>
        )
      })}
      <ListPagination
        testId="stand-in-handoff-history-pages"
        page={page}
        pages={pages}
        navigation={{
          previous: t('workbench.portable_history_previous_page'),
          next: t('workbench.portable_history_next_page'),
        }}
        openPage={setRequested}
      />
    </>
  )
}

export function PreviousUpdates({ group }: Pick<Props, 'group'>) {
  const { t } = useTranslation('common')
  if (!group.previousCount) return null
  return (
    <CollapsibleRoot>
      <CollapsibleTrigger
        className="w-auto cursor-pointer text-text-secondary hover:text-text-primary"
        data-testid="stand-in-handoff-history"
      >
        {({ open }) =>
          open
            ? t('standIn.handoff.collapse')
            : t('standIn.handoff.previous', { count: group.previousCount })
        }
      </CollapsibleTrigger>
      <CollapsiblePanel keepMounted={false} className="space-y-3 border-l border-border pl-3">
        <HistoryContent group={group} />
      </CollapsiblePanel>
    </CollapsibleRoot>
  )
}

const width = 'w-full max-w-[31rem] min-w-0'

export function TaskUpdateCard({
  messageId,
  title,
  summary,
  status,
  attention,
  createdAt,
  original,
  group,
  menu,
  children,
}: Props) {
  const { t } = useTranslation('common')
  const [expanded, setExpanded] = useState(false)
  const time = <Timestamp at={createdAt} />
  const history = <PreviousUpdates group={group} />
  if (!group.latest) {
    return (
      <CollapsibleRoot open={expanded} onOpenChange={setExpanded} className={width}>
        <CollapsibleTrigger
          className="cursor-pointer text-text-secondary hover:text-text-primary"
          data-message-id={expanded ? undefined : messageId}
          data-testid="stand-in-handoff-details"
        >
          <span className="max-w-[40%] truncate font-medium text-text-primary" title={title}>
            {title}
          </span>
          <span className="min-w-0 flex-1 truncate">{summary}</span>
          {time}
        </CollapsibleTrigger>
        <CollapsiblePanel
          keepMounted={false}
          className="ml-2 space-y-2 border-l border-border pl-3"
        >
          <div className="break-words font-medium">{title}</div>
          {original}
          {history}
        </CollapsiblePanel>
      </CollapsibleRoot>
    )
  }

  return (
    <div
      role="group"
      aria-label={title}
      className={
        width +
        ' rounded-2xl px-4 py-3 [overflow-wrap:anywhere] ' +
        (attention ? 'border border-border bg-background' : 'bg-muted')
      }
    >
      <div className="flex items-center gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-baseline gap-x-2">
          <span className="font-medium text-text-primary">{title}</span>
          <span role="status" className={attention ? 'font-medium' : 'text-xs text-text-secondary'}>
            {status}
          </span>
        </div>
        {time}
        {menu.length > 0 && (
          <ActionMenu
            testId="stand-in-handoff-more"
            ariaLabel={t('standIn.handoff.more', { title })}
            placement="bottom-end"
            triggerClassName="-mr-1 shrink-0"
            items={menu}
          />
        )}
      </div>
      <CollapsibleRoot open={expanded} onOpenChange={setExpanded}>
        <CollapsibleTrigger
          data-message-id={expanded ? undefined : messageId}
          data-testid="stand-in-handoff-details"
          className="cursor-pointer flex-row-reverse justify-end text-text-secondary [&>.collapsible-chevron]:h-3.5 [&>.collapsible-chevron]:w-3.5"
        >
          {({ open }) =>
            open ? (
              t('standIn.handoff.less')
            ) : (
              <span className="line-clamp-3 text-chat text-text-primary">{summary}</span>
            )
          }
        </CollapsibleTrigger>
        <CollapsiblePanel keepMounted={false}>{original}</CollapsiblePanel>
      </CollapsibleRoot>
      {history}
      {children}
    </div>
  )
}
