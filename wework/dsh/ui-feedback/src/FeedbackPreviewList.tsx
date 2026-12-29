import { useTranslation } from '@/hooks/useTranslation'
import { cn } from '@/lib/utils'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { ChevronDown, ChevronRight, FileText, ShieldAlert } from 'lucide-react'

export type FeedbackCategory =
  | 'report'
  | 'attachments'
  | 'logs'
  | 'task'
  | 'system'
  | 'screenshot'
  | 'other'

export type FeedbackPreviewSection = 'standard' | 'user' | 'full'

interface FeedbackEntryPreview {
  category: string
  archivePath: string
  sizeBytes: number
  previewable: boolean
  content: string | null
  truncated: boolean
}

export interface FeedbackPreviewResult {
  stagingId: string
  reportId: string
  entries: FeedbackEntryPreview[]
  skipped: string[]
  warnings: string[]
  finalFileName: string
}

type PreviewGroup = {
  key: FeedbackCategory
  label: string
  description: string
  section: FeedbackPreviewSection
  icon: typeof FileText
  entries: FeedbackEntryPreview[]
}

interface FeedbackPreviewListProps {
  preview: FeedbackPreviewResult
  groupedPreview: PreviewGroup[]
  skippedLabels: string[]
  expandedCategory: FeedbackCategory | null
  expandedEntry: string | null
  onToggleCategory: (key: FeedbackCategory) => void
  onToggleEntry: (path: string) => void
}

export function FeedbackPreviewList({
  preview,
  groupedPreview,
  skippedLabels,
  expandedCategory,
  expandedEntry,
  onToggleCategory,
  onToggleEntry,
}: FeedbackPreviewListProps) {
  const { t } = useTranslation('common')
  const formatSize = (bytes: number) => {
    if (bytes < 1024) return `${bytes} B`
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
    return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  }
  const sections = [
    {
      key: 'standard',
      sensitive: false,
      label: t('workbench.feedback_group_standard'),
      groups: groupedPreview.filter(group => group.section === 'standard'),
    },
    {
      key: 'user',
      sensitive: true,
      label: t('workbench.feedback_group_user_content'),
      groups: groupedPreview.filter(group => group.section === 'user'),
    },
    {
      key: 'full',
      sensitive: true,
      label: t('workbench.feedback_group_full_task'),
      groups: groupedPreview.filter(group => group.section === 'full'),
    },
  ].filter(section => section.groups.length > 0)

  return (
    <div
      data-testid="task-feedback-preview-scroll"
      className="mt-4 min-h-0 min-w-0 flex-1 overflow-y-auto [overflow-wrap:anywhere]"
    >
      {skippedLabels.length > 0 ? (
        <div
          data-testid="task-feedback-skipped-notice"
          className="mb-3 rounded-lg bg-muted px-3 py-2"
        >
          <p className="text-xs text-text-secondary">
            {t('workbench.feedback_skipped_missing', {
              items: skippedLabels.join('、'),
            })}
          </p>
        </div>
      ) : null}
      {preview.warnings.length > 0 ? (
        <div
          data-testid="task-feedback-warnings-notice"
          className="mb-3 rounded-lg bg-muted px-3 py-2"
        >
          {preview.warnings.map(warning => (
            <p key={warning} className="text-xs text-text-secondary">
              {t(`workbench.feedback_warning_${warning}`, { defaultValue: warning })}
            </p>
          ))}
        </div>
      ) : null}
      <div className="space-y-3" data-testid="task-feedback-preview-list">
        {sections.map(section => (
          <section key={section.key}>
            <p
              className={cn(
                'mb-1 flex items-center gap-1.5 px-1 text-xs font-medium',
                section.sensitive ? 'text-destructive wework:text-red-500' : 'text-text-secondary'
              )}
            >
              {section.sensitive ? <ShieldAlert className="h-3.5 w-3.5" /> : null}
              {section.label}
            </p>
            <ul className="space-y-1">
              {section.groups.map(group => (
                <PreviewGroupItem
                  key={group.key}
                  group={group}
                  expanded={expandedCategory === group.key}
                  expandedEntry={expandedEntry}
                  formatSize={formatSize}
                  truncatedLabel={t('workbench.feedback_preview_truncated')}
                  onToggle={() => onToggleCategory(group.key)}
                  onToggleEntry={onToggleEntry}
                />
              ))}
            </ul>
          </section>
        ))}
      </div>
    </div>
  )
}

interface PreviewGroupItemProps {
  group: PreviewGroup
  expanded: boolean
  expandedEntry: string | null
  formatSize: (bytes: number) => string
  truncatedLabel: string
  onToggle: () => void
  onToggleEntry: (path: string) => void
}

function PreviewGroupItem({
  group,
  expanded,
  expandedEntry,
  formatSize,
  truncatedLabel,
  onToggle,
  onToggleEntry,
}: PreviewGroupItemProps) {
  const Icon = group.icon
  const sensitive = group.section !== 'standard'
  const totalBytes = group.entries.reduce((sum, entry) => sum + entry.sizeBytes, 0)
  return (
    <li
      className={cn(
        'rounded-lg border',
        sensitive ? 'border-destructive/40 wework:border-red-500/40' : 'border-border/60'
      )}
    >
      <ControlButton
        variant="unstyled"
        type="button"
        data-testid={`task-feedback-preview-category-${group.key}`}
        aria-expanded={expanded}
        onClick={onToggle}
        className="flex w-full items-center gap-3 px-3 py-2.5 text-left hover:bg-muted"
      >
        <Icon
          className={cn(
            'h-4 w-4 shrink-0',
            sensitive ? 'text-destructive wework:text-red-500' : 'text-text-secondary'
          )}
        />
        <span className="min-w-0 flex-1">
          <span className="block text-sm font-medium">{group.label}</span>
          <span
            className={cn(
              'block truncate text-xs',
              sensitive ? 'text-destructive/80 wework:text-red-500/80' : 'text-text-secondary'
            )}
          >
            {group.description}
          </span>
        </span>
        <span className="shrink-0 text-xs text-text-secondary">{formatSize(totalBytes)}</span>
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-text-secondary" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-text-secondary" />
        )}
      </ControlButton>
      {expanded ? (
        <ul
          className={cn(
            'border-t',
            sensitive ? 'border-destructive/40 wework:border-red-500/40' : 'border-border/60'
          )}
        >
          {group.entries.map(entry => {
            const entryExpanded = expandedEntry === entry.archivePath
            return (
              <li key={entry.archivePath}>
                <ControlButton
                  variant="unstyled"
                  type="button"
                  data-testid={`task-feedback-preview-entry-${entry.archivePath}`}
                  aria-expanded={entry.previewable ? entryExpanded : undefined}
                  disabled={!entry.previewable}
                  onClick={() => onToggleEntry(entry.archivePath)}
                  className={cn(
                    'flex w-full items-center gap-2 py-1.5 pl-10 pr-3 text-left',
                    entry.previewable ? 'hover:bg-muted' : 'cursor-default'
                  )}
                >
                  {entry.previewable ? (
                    entryExpanded ? (
                      <ChevronDown className="h-3 w-3 shrink-0 text-text-secondary" />
                    ) : (
                      <ChevronRight className="h-3 w-3 shrink-0 text-text-secondary" />
                    )
                  ) : (
                    <span className="w-3 shrink-0" />
                  )}
                  <span className="min-w-0 flex-1 truncate text-xs">{entry.archivePath}</span>
                  <span className="shrink-0 text-xs text-text-secondary">
                    {formatSize(entry.sizeBytes)}
                  </span>
                </ControlButton>
                {entryExpanded && entry.content != null ? (
                  <pre
                    data-testid="task-feedback-preview-content"
                    className="max-h-64 overflow-y-auto whitespace-pre-wrap border-t border-border/60 bg-background px-3 py-2 text-xs text-text-secondary"
                  >
                    {entry.content}
                    {entry.truncated ? `\n… ${truncatedLabel}` : ''}
                  </pre>
                ) : null}
              </li>
            )
          })}
        </ul>
      ) : null}
    </li>
  )
}
