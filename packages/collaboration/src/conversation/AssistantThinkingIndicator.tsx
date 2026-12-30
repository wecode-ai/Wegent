import { Bot, Brain, FileText, Hourglass, Search } from 'lucide-react'
import { memo } from 'react'
import { useConversationTranslation } from './ConversationTranslation'
import { activityClassNames as cn } from '../issue-detail/activityClassNames'
import { ActivityShimmerText } from '../issue-card/ActivityShimmerText'

const THINKING_PREVIEW_MAX_LENGTH = 96

const activities = {
  thinking: { icon: Brain, label: 'thinking.running' },
  search: { icon: Search, label: 'thinking.searching' },
  read: { icon: FileText, label: 'thinking.reading' },
  delegate: { icon: Bot, label: 'thinking.delegating' },
  wait: { icon: Hourglass, label: 'thinking.waiting' },
}

export type AssistantActivity = keyof typeof activities

export const AssistantThinkingIndicator = memo(function AssistantThinkingIndicator({
  content,
  testId = 'thinking-indicator',
  className,
  variant,
  activity = 'thinking',
}: {
  content?: string
  testId?: string
  className?: string
  variant?: 'dots' | 'icon-dots'
  activity?: AssistantActivity
}) {
  const { t } = useConversationTranslation()
  if (variant) {
    const withIcon = variant === 'icon-dots'
    const { icon: Icon, label } = activities[activity]
    const delays = withIcon
      ? ['', 'motion-safe:[animation-delay:250ms]', 'motion-safe:[animation-delay:500ms]']
      : ['', '[animation-delay:150ms]', '[animation-delay:300ms]']
    return (
      <div
        className={cn(
          'inline-flex min-h-8 items-center gap-2 text-sm text-text-secondary',
          className
        )}
        role="status"
        data-testid={testId}
      >
        <span>
          {withIcon && <Icon aria-hidden="true" className="size-4" />}
          <span className={withIcon ? 'sr-only' : undefined}>{t(label)}</span>
        </span>
        {delays.map(delay => (
          <span
            key={delay}
            aria-hidden="true"
            className={cn(
              'size-1 rounded-full bg-current motion-safe:animate-pulse',
              withIcon && 'motion-safe:[animation-duration:1s]',
              delay
            )}
          />
        ))}
      </div>
    )
  }
  const preview = buildThinkingPreview(content ?? '')
  const text = preview ? `${t('thinking.running')} · ${preview}` : t('thinking.running')

  return (
    <div
      className={cn('inline-flex min-w-0 max-w-full items-center text-chat', className)}
      data-testid={testId}
    >
      <ActivityShimmerText variant="thinking" className="min-w-0 truncate">
        {text}
      </ActivityShimmerText>
    </div>
  )
})

function buildThinkingPreview(content: string): string {
  const normalized = content
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]*)`/g, '$1')
    .replace(/[#>*_[\]()-]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()

  if (!normalized) return ''

  let end = normalized.length
  while (end > 0 && (normalized[end - 1] === ' ' || isSentenceBoundary(normalized, end - 1))) {
    end--
  }
  let start = end
  while (start > 0 && !isSentenceBoundary(normalized, start - 1)) start--
  const preview = end === 0 ? normalized : normalized.slice(start, end).trim()

  return preview.length <= THINKING_PREVIEW_MAX_LENGTH
    ? preview
    : `${preview.substring(0, THINKING_PREVIEW_MAX_LENGTH - 3)}...`
}

function isSentenceBoundary(text: string, index: number): boolean {
  const character = text[index]
  return (
    '。！？!?'.includes(character) ||
    (character === '.' && (index === text.length - 1 || text[index + 1] === ' '))
  )
}
