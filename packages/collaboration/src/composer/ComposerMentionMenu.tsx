import { Listbox, ListboxItem } from '@ui-sdk/react/listbox'
import { controlOption } from '../controls/recipes'
import {
  ArrowLeft,
  Bot,
  ChevronRight,
  ClipboardList,
  Cloud,
  File,
  Folder,
  Globe2,
  Laptop,
  MessageCircle,
  Package,
  Paperclip,
  PencilLine,
  Server,
  Target,
  UserRound,
  UsersRound,
} from 'lucide-react'
import type { RefObject } from 'react'
import type { CollaborationTranslate } from '../i18n'
import { Button as ControlButton } from '../markdown/Button'
import type { ExecutionMentionOption } from './composerExecutionMentions'
import type {
  ComposerExternalMentionPresentation,
  ComposerMentionPresentation,
  RuntimeWorkspaceSearchItem,
} from './workspaceMentionTypes'
import { Tooltip } from '../controls/Tooltip'
import { mentionRowKey, type indexMentionRows } from './composerMentionRows'

export type MentionMenuRow<
  C extends ComposerMentionPresentation = ComposerMentionPresentation,
  E extends ComposerExternalMentionPresentation = ComposerExternalMentionPresentation,
> =
  | { kind: 'candidate'; candidate: C }
  | { kind: 'external'; candidate: E }
  | { kind: 'path'; item: RuntimeWorkspaceSearchItem }
  | { kind: 'execution'; option: ExecutionMentionOption }
  | { kind: 'files-action' }
  | { kind: 'goal-action' }
  | { kind: 'plan-action' }
  | { kind: 'draw-action' }
  | { kind: 'cloud-back-action' }
  | { kind: 'cloud-space-direct-action' }
  | { kind: 'cloud-projects-action' }

export interface ComposerMentionMenuProps<
  C extends ComposerMentionPresentation,
  E extends ComposerExternalMentionPresentation,
> {
  translate: CollaborationTranslate
  menuRef: RefObject<HTMLDivElement | null>
  rows: ReturnType<typeof indexMentionRows<MentionMenuRow<C, E>>>
  selectedIndex: number
  className: string
  mentionMode: boolean
  projectSpaceScope?: boolean
  executionScopeLabel?: string
  showExecutionEmpty?: boolean
  loading: boolean
  error: boolean
  canBrowseFiles: boolean
  onRetry: () => void
  onHighlight: (index: number) => void
  onSelect: (index: number) => void
}

export function ComposerMentionMenu<
  C extends ComposerMentionPresentation,
  E extends ComposerExternalMentionPresentation,
>({
  translate: t,
  menuRef,
  rows,
  selectedIndex,
  className,
  mentionMode,
  projectSpaceScope = false,
  executionScopeLabel,
  showExecutionEmpty,
  loading,
  error,
  canBrowseFiles,
  onRetry,
  onHighlight,
  onSelect,
}: ComposerMentionMenuProps<C, E>) {
  return (
    <div
      onPointerDownCapture={event => event.preventDefault()}
      ref={menuRef}
      data-testid="local-skill-autocomplete"
      className={className}
    >
      <div className="px-2 pb-1 pt-0.5 text-xs font-normal leading-4 text-text-muted">
        {executionScopeLabel ??
          (projectSpaceScope
            ? t('workbench.mention_cloud_project_space', '项目空间')
            : mentionMode
              ? t('workbench.mention_add', '添加')
              : t('workbench.local_skills', '技能'))}
      </div>
      {loading && (
        <div role="status" className="px-2.5 py-2 text-sm leading-[18px] text-text-muted">
          {t('workbench.mention_loading', '正在搜索...')}
        </div>
      )}
      {error && (
        <ControlButton
          variant="unstyled"
          type="button"
          data-testid="local-skill-load-error"
          className="flex h-8 max-md:min-h-11 w-full min-w-0 items-center gap-2 rounded-lg px-2 text-left text-sm leading-5 text-text-muted hover:bg-muted"
          onClick={onRetry}
        >
          <Package className="h-3.5 w-3.5 shrink-0 text-text-secondary" />
          <span role="status" className="min-w-0 flex-1 truncate">
            {rows.length
              ? t('workbench.mention_partial_error', '部分搜索结果未能加载')
              : t('workbench.mention_search_error', '搜索失败')}
          </span>
          <span
            data-testid="local-skill-retry-label"
            className="shrink-0 text-xs font-medium leading-5 text-text-secondary"
          >
            {t('workbench.retry_local_skills')}
          </span>
        </ControlButton>
      )}
      {rows.length === 0 && !loading && !error && (
        <div className="px-2.5 py-2 text-sm leading-[18px] text-text-muted">
          {t('workbench.mention_no_results', '没有匹配结果')}
        </div>
      )}
      {rows.length > 0 && (
        <Listbox
          aria-label={
            executionScopeLabel ??
            (projectSpaceScope
              ? t('workbench.mention_cloud_project_space', '项目空间')
              : t('workbench.mention_add', '添加'))
          }
          value={String(selectedIndex)}
          onValueChange={next => {
            if (next !== null) onHighlight(Number(next))
          }}
          onMouseDown={event => event.preventDefault()}
        >
          {rows.map((row, index) => {
            if (row.kind === 'execution') {
              const { option } = row
              const Icon = executionMentionIcons[option.icon]
              return (
                <ListboxItem
                  key={mentionRowKey(row)}
                  render={<button type="button" />}
                  value={String(index)}
                  data-testid={`mention-execution-${option.id}`}
                  onMouseEnter={() => onHighlight(index)}
                  onPointerEnter={() => onHighlight(index)}
                  onClick={() => onSelect(index)}
                  className={[controlOption, index === selectedIndex ? 'bg-muted' : ''].join(' ')}
                >
                  <Icon className="h-4 w-4 shrink-0 text-text-secondary" aria-hidden />
                  <span className="min-w-0 flex-1 truncate">{option.title}</span>
                  {option.description && (
                    <Tooltip label={option.description ?? ''} onlyWhenTruncated="not-full">
                      <span className="min-w-0 max-w-[45%] truncate text-text-secondary">
                        {option.description}
                      </span>
                    </Tooltip>
                  )}
                  {option.status && (
                    <span className="shrink-0 text-xs text-text-secondary">
                      {t(`workbench.project_device_status_${option.status}`)}
                    </span>
                  )}
                  {typeof option.action === 'object' && 'view' in option.action && (
                    <ChevronRight className="h-4 w-4 shrink-0 text-text-secondary" aria-hidden />
                  )}
                </ListboxItem>
              )
            }
            const candidate = row.kind === 'candidate' ? row.candidate : null
            const externalCandidate = row.kind === 'external' ? row.candidate : null
            const pathItem = row.kind === 'path' ? row.item : null
            const enabled = externalCandidate
              ? true
              : candidate
                ? candidate.enabled
                : row.kind !== 'files-action' || canBrowseFiles
            const Icon = externalCandidate
              ? externalCandidate.type === 'browser'
                ? Globe2
                : externalCandidate.type === 'agent'
                  ? Bot
                  : externalCandidate.type === 'group'
                    ? UsersRound
                    : externalCandidate.type === 'issue'
                      ? ClipboardList
                      : UserRound
              : pathItem
                ? pathItem.matchType === 'directory'
                  ? Folder
                  : File
                : row.kind === 'files-action'
                  ? Paperclip
                  : row.kind === 'goal-action'
                    ? Target
                    : row.kind === 'plan-action'
                      ? ClipboardList
                      : row.kind === 'draw-action'
                        ? PencilLine
                        : row.kind === 'cloud-space-direct-action' ||
                            row.kind === 'cloud-projects-action' ||
                            candidate?.kind === 'cloud'
                          ? Cloud
                          : candidate?.kind === 'conversation'
                            ? MessageCircle
                            : row.kind === 'cloud-back-action'
                              ? ArrowLeft
                              : Package
            const title = externalCandidate
              ? externalCandidate.title
              : candidate
                ? candidate.title
                : pathItem
                  ? pathItem.fileName
                  : row.kind === 'files-action'
                    ? t('workbench.mention_files_and_folders', '文件和文件夹')
                    : row.kind === 'goal-action'
                      ? t('workbench.goal_chip', '目标')
                      : row.kind === 'draw-action'
                        ? t('workbench.drawing.title', '绘图')
                        : row.kind === 'cloud-back-action'
                          ? t('workbench.mention_cloud_back', '返回')
                          : row.kind === 'cloud-space-direct-action'
                            ? t('workbench.mention_cloud_project_space', '项目空间')
                            : row.kind === 'cloud-projects-action'
                              ? t('workbench.mention_cloud_project_space_list', '项目空间列表')
                              : t('workbench.plan_mode', '计划模式')
            const description =
              externalCandidate?.metaLabel ??
              candidate?.description ??
              (row.kind === 'cloud-space-direct-action'
                ? t(
                    'workbench.mention_cloud_project_space_description',
                    '@ 我的云空间能力,用自然语言做任何有权限的操作'
                  )
                : row.kind === 'cloud-projects-action'
                  ? t(
                      'workbench.mention_cloud_project_space_list_description',
                      '列出所有可访问的云项目空间'
                    )
                  : row.kind === 'draw-action'
                    ? t('workbench.drawing.description', '绘制草图')
                    : pathItem
                      ? parentComposerPath(pathItem.path)
                      : undefined)
            return (
              <ListboxItem
                key={mentionRowKey(row)}
                render={<button type="button" disabled={!enabled} />}
                value={String(index)}
                data-testid={
                  externalCandidate
                    ? (externalCandidate.testId ??
                      `external-mention-${externalCandidate.type}-${externalCandidate.id}`)
                    : candidate
                      ? `${
                          candidate.kind === 'app'
                            ? 'local-app'
                            : candidate.kind === 'extension'
                              ? 'extension-reference'
                              : candidate.kind === 'cloud'
                                ? 'cloud-reference'
                                : candidate.kind === 'conversation'
                                  ? 'conversation-reference'
                                  : 'local-skill'
                        }-option-${candidate.testId}`
                      : pathItem
                        ? `workspace-mention-option-${index}`
                        : `mention-${row.kind}`
                }
                disabled={!enabled}
                aria-disabled={!enabled}
                onMouseEnter={() => enabled && onHighlight(index)}
                onPointerEnter={() => enabled && onHighlight(index)}
                onClick={() => enabled && onSelect(index)}
                style={
                  externalCandidate?.type === 'browser' && rows.length > 24
                    ? { contentVisibility: 'auto', containIntrinsicBlockSize: 'auto 32px' }
                    : undefined
                }
                className={[controlOption, index === selectedIndex ? 'bg-muted' : ''].join(' ')}
              >
                <Icon className="h-3.5 w-3.5 shrink-0 text-text-secondary" />
                <span className="flex min-w-0 flex-1 items-baseline gap-2">
                  <span className="shrink-0 truncate text-sm font-normal leading-5 text-text-primary">
                    {title}
                  </span>
                  {candidate?.kind === 'cloud' && candidate.statusLabel && (
                    <span
                      data-testid={`cloud-reference-status-${candidate.testId}`}
                      className="shrink-0 rounded bg-muted px-1.5 py-0.5 text-xs font-normal leading-4 text-text-muted"
                    >
                      {candidate.statusLabel}
                    </span>
                  )}
                  {description && (
                    <span className="min-w-0 truncate text-sm font-normal leading-5 text-text-muted">
                      {description}
                    </span>
                  )}
                </span>
                {candidate && !(projectSpaceScope && candidate.kind === 'cloud') && (
                  <span
                    data-testid={
                      candidate.kind === 'conversation'
                        ? `conversation-reference-source-${candidate.testId}`
                        : `local-skill-source-${candidate.testId}`
                    }
                    className="shrink-0 text-xs leading-5 text-text-muted"
                  >
                    {candidate.metaLabel}
                  </span>
                )}
                {row.kind === 'cloud-projects-action' && (
                  <ChevronRight className="h-3.5 w-3.5 shrink-0 text-text-muted" />
                )}
              </ListboxItem>
            )
          })}
        </Listbox>
      )}
      {showExecutionEmpty && (
        <div role="status" className="px-2.5 py-2 text-sm text-text-secondary">
          {t('workbench.mention_no_results', 'No matches')}
        </div>
      )}
    </div>
  )
}

const executionMentionIcons = {
  device: Laptop,
  project: Folder,
  cloud: Cloud,
  server: Server,
  back: ArrowLeft,
  next: ChevronRight,
}

function parentComposerPath(path: string): string {
  const normalized = path.replaceAll('\\', '/')
  const separator = normalized.lastIndexOf('/')
  return separator > 0 ? normalized.slice(0, separator) : ''
}
