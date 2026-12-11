import {
  WEWORK_HOST_SERVICES,
  type ConversationOutput,
  type ConversationOutputSource,
  type ConversationOutputsHostService,
} from '@/features/dsh-runtime/conversationHostServices'
import type { ConversationSummarySurfaceProps } from '@/features/dsh-runtime/conversationSummarySurface'
import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import {
  ChevronDown,
  ChevronUp,
  FileText,
  Globe2,
  Image,
  Paperclip,
  ScrollText,
} from 'lucide-react'
import { useId, useState } from 'react'

const SUMMARY_PREVIEW_SIZE = 3

const ITEM_ICONS = {
  file: FileText,
  image: Image,
  website: Globe2,
  attachment: Paperclip,
  memory: ScrollText,
}

function SummaryList({
  items,
  group,
  openResource,
}: {
  items: readonly (ConversationOutputSource | ConversationOutput)[]
  group: 'output' | 'source'
  openResource: ConversationSummarySurfaceProps['services']['openResource']
}) {
  const { t } = useTranslation('common')
  const [expanded, setExpanded] = useState(false)
  const listId = useId()
  const hiddenCount = items.length - SUMMARY_PREVIEW_SIZE
  const visibleItems = expanded ? items : items.slice(0, SUMMARY_PREVIEW_SIZE)
  const Chevron = expanded ? ChevronUp : ChevronDown
  const listTestId = group === 'output' ? 'conversation-output-list' : 'conversation-source-items'

  return (
    <div data-testid={listTestId}>
      <div id={listId} className="space-y-0.5">
        {visibleItems.map(({ id, kind, resource, title }) => {
          const Icon = ITEM_ICONS[kind]
          const rowProps = {
            title,
            'data-testid': `conversation-${group}-item-${id}`,
            className: 'flex h-9 w-full min-w-0 items-center gap-3 text-sm text-text-primary',
          }
          const content = (
            <>
              <Icon aria-hidden="true" className="h-4 w-4 shrink-0 text-text-secondary" />
              <span className="min-w-0 flex-1 truncate">{title}</span>
            </>
          )
          return resource ? (
            <ControlButton
              {...rowProps}
              key={id}
              variant="unstyled"
              type="button"
              className={cn(rowProps.className, 'rounded-md text-left hover:bg-hover')}
              onClick={() => void openResource(resource)}
            >
              {content}
            </ControlButton>
          ) : (
            <div {...rowProps} key={id}>
              {content}
            </div>
          )
        })}
      </div>
      {hiddenCount > 0 && (
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid={`${listTestId}-toggle`}
          aria-expanded={expanded}
          aria-controls={listId}
          onClick={() => setExpanded(value => !value)}
          className="mt-0.5 flex min-h-11 w-full items-center gap-2 rounded-md text-left text-sm text-text-secondary hover:bg-hover md:min-h-8"
        >
          <Chevron aria-hidden="true" className="h-4 w-4 shrink-0" />
          {expanded
            ? t('workbench.output_summary_show_less')
            : t('workbench.output_summary_show_more', { count: hiddenCount })}
        </ControlButton>
      )}
    </div>
  )
}

export default function OutputsConversationSummary({ services }: ConversationSummarySurfaceProps) {
  const { t } = useTranslation('common')
  const summary = services
    .getService<ConversationOutputsHostService>(WEWORK_HOST_SERVICES.conversationOutputs)
    ?.read()
  if (!summary) return null

  return (
    <section className="mt-3 border-t border-border pt-3" data-testid="conversation-output-summary">
      <h2 className="mb-3 text-sm font-medium text-text-primary">
        {t('workbench.output_summary_title', '输出内容')}
      </h2>

      {summary.outputs.length > 0 ? (
        <SummaryList items={summary.outputs} group="output" openResource={services.openResource} />
      ) : (
        <p className="text-sm text-text-muted" data-testid="conversation-output-empty">
          {t(
            'workbench.output_summary_empty',
            '暂无可在摘要打开的输出。工作区文件可在文件面板查看。'
          )}
        </p>
      )}

      {summary.sources.length > 0 && (
        <section
          className="mt-3 border-t border-border pt-3"
          data-testid="conversation-source-list"
        >
          <h3 className="mb-2 text-xs font-medium text-text-secondary">
            {t('workbench.output_summary_sources', '来源')}
          </h3>
          <SummaryList
            items={summary.sources}
            group="source"
            openResource={services.openResource}
          />
        </section>
      )}
    </section>
  )
}
