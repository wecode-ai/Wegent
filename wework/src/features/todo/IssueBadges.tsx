import { ChangeRequestStatusGlyph } from '@/components/common/ChangeRequestStatusGlyph'
import { changeRequestStatusTone } from '@/components/common/changeRequestStatusTone'
import type { ChangeRequestVisualStatus } from '@/features/workbench/changeRequestStatus'
import { Tooltip } from '@/components/ui/tooltip'
import { useTranslation } from '@/hooks/useTranslation'
import { openExternalUrl } from '@/lib/external-links'
import type { CollaborationIssueBadge } from '@wegent/collaboration'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import {
  Check,
  CircleCheck,
  CircleX,
  Clock3,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  Link2,
  Loader2,
  TriangleAlert,
} from 'lucide-react'

export interface IssueBadgeDisplay extends CollaborationIssueBadge {
  requestStatus?: ChangeRequestVisualStatus
  objectIcon?: keyof typeof badgeIcons
  displayRef?: string
  statusLabel?: string
  detailTitle?: string
}

export function IssueBadges({
  badges,
  compact = false,
  testId = 'issue-badges',
}: {
  badges: IssueBadgeDisplay[]
  compact?: boolean
  testId?: string
}) {
  const { t } = useTranslation('common')
  if (!badges.length) return null
  if (compact) {
    return (
      <section
        className="mb-2 mt-1 flex flex-wrap items-center gap-1"
        data-testid={testId}
        aria-label={t('todo.issue_badges_title')}
      >
        {badges.map(badge => (
          <IssueBadgeView key={badge.id} badge={badge} compact />
        ))}
      </section>
    )
  }
  return (
    <section
      className="mt-4 space-y-1.5"
      data-testid={testId}
      aria-label={t('todo.issue_badges_title')}
    >
      <div className="text-xs font-medium text-text-secondary">{t('todo.issue_badges_title')}</div>
      <div className="flex flex-col gap-1.5">
        {badges.map(badge => (
          <IssueBadgeView key={badge.id} badge={badge} compact={false} />
        ))}
      </div>
    </section>
  )
}

const badgeIcons = {
  check: Check,
  'circle-check': CircleCheck,
  'circle-x': CircleX,
  'git-merge': GitMerge,
  'git-pull-request-closed': GitPullRequestClosed,
  loader: Loader2,
  clock: Clock3,
  link: Link2,
  warning: TriangleAlert,
  'git-pull-request': GitPullRequest,
}
const badgeTones = {
  neutral: 'text-text-secondary',
  success: 'text-success wework:text-green-600',
  warning: 'text-warning wework:text-amber-600',
  danger: 'text-destructive wework:text-red-600',
}

function IssueBadgeView({ badge, compact }: { badge: IssueBadgeDisplay; compact: boolean }) {
  const Icon = badgeIcons[badge.icon as keyof typeof badgeIcons]
  const ObjectIcon = badge.objectIcon ? badgeIcons[badge.objectIcon] : undefined
  const toneClass = badge.requestStatus
    ? changeRequestStatusTone(badge.requestStatus)
    : badgeTones[badge.tone ?? 'neutral']
  const iconNode = badge.requestStatus ? (
    <ChangeRequestStatusGlyph status={badge.requestStatus} className="size-3.5" />
  ) : Icon ? (
    <Icon
      aria-hidden="true"
      className={
        badge.icon === 'loader'
          ? `h-3.5 w-3.5 shrink-0 animate-spin ${toneClass}`
          : `h-3.5 w-3.5 shrink-0 ${toneClass}`
      }
    />
  ) : null
  const leadingIconNode =
    !compact && badge.statusLabel ? (
      ObjectIcon ? (
        <ObjectIcon aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-text-secondary" />
      ) : null
    ) : (
      iconNode
    )
  const content = compact ? (
    <>
      {iconNode}
      <span>{badge.label}</span>
    </>
  ) : (
    <>
      <span className="inline-flex min-w-0 flex-1 items-center gap-2">
        {leadingIconNode}
        <span
          className={
            badge.detailTitle
              ? 'shrink-0 font-medium text-text-primary'
              : 'min-w-0 truncate font-medium text-text-primary'
          }
        >
          {badge.displayRef ?? badge.label}
        </span>
        {badge.detailTitle ? (
          <span className="min-w-0 truncate text-text-secondary">{badge.detailTitle}</span>
        ) : null}
      </span>
      {badge.statusLabel ? (
        <span className={`inline-flex shrink-0 items-center gap-1 font-medium ${toneClass}`}>
          {iconNode}
          <span>{badge.statusLabel}</span>
        </span>
      ) : null}
    </>
  )
  const className = compact
    ? `inline-flex h-6 items-center gap-1.5 rounded-md px-1.5 text-xs ${toneClass}`
    : 'flex min-h-9 w-full min-w-0 items-center justify-between gap-3 rounded-lg bg-muted/50 px-3 py-1.5 text-left text-xs text-text-secondary transition-colors max-md:min-h-11'
  const tooltipLabel = badge.tooltip || badge.label
  const view = badge.url ? (
    <ControlButton
      variant="unstyled"
      type="button"
      className={`${className} hover:bg-muted`}
      data-testid={`issue-badge-${badge.id}`}
      aria-label={badge.tooltip ? badge.label + ' · ' + badge.tooltip : badge.label}
      onClick={event => {
        event.stopPropagation()
        void openExternalUrl(badge.url!)
      }}
    >
      {content}
    </ControlButton>
  ) : (
    <span className={className} data-testid={`issue-badge-${badge.id}`}>
      {content}
    </span>
  )
  return (
    <Tooltip label={tooltipLabel} onlyWhenTruncated="not-full">
      {view}
    </Tooltip>
  )
}
