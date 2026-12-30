import i18n from '@/i18n'
import { formatOperationError } from '@/lib/operation-error'
import { createAsyncResource, getIdleResourceSnapshot } from '@wegent/chat-core/async-resource'
import { AvatarMark } from '@wegent/collaboration'
import { useClock } from '@wegent/collaboration/clock'
import { Checkbox } from '@wegent/collaboration/controls/Checkbox'
import {
  SelectContent,
  SelectItem,
  SelectRoot,
  SelectTrigger,
} from '@wegent/collaboration/controls/SelectParts'
import { normalizeSelectValue } from '@wegent/collaboration/controls/selectValue'
import { Textarea as ControlTextarea } from '@wegent/collaboration/controls/Textarea'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import {
  ChevronDown,
  ChevronRight,
  ExternalLink,
  FileText,
  Loader2,
  LockKeyhole,
  Pencil,
  RefreshCw,
  Sparkles,
  X,
} from 'lucide-react'
import { useMemo, useState, useSyncExternalStore } from 'react'

import type { AITableApi, AITableField } from '@/api/aitable'
import type { CloudLoopItem, CloudProject } from '@/api/deliveries'
import { cn } from '@/lib/utils'
import { track } from '@/telemetry/client'
import { useTranslation } from '@/hooks/useTranslation'
import { AITableMemberEditor } from './AITableMemberEditor'
import { aitableMemberLabels, isAITableMemberField } from './aitableMemberIdentity'
import { Tooltip } from '@/components/ui/tooltip'

const READONLY_TYPES = new Set([
  'formula',
  'creator',
  'createdTime',
  'lastModifier',
  'lastModifiedTime',
  'autoNumber',
  'primaryDoc',
])
const EDITABLE_TYPES = new Set([
  'text',
  'singleLineText',
  'multiLineText',
  'richText',
  'number',
  'singleSelect',
  'date',
  'checkbox',
  'url',
  'phone',
  'email',
])
const CONTENT_TYPES = new Set(['multiLineText', 'richText'])
const PROPERTY_LIMIT = 8
const EMPTY_FIELDS: AITableField[] = []

function textValue(value: unknown): string {
  if (value === null || value === undefined) return ''
  if (typeof value === 'string') return value
  if (typeof value === 'number' || typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return value.map(textValue).filter(Boolean).join(', ')
  if (typeof value === 'object') {
    const object = value as Record<string, unknown>
    if (typeof object.markdown === 'string') return object.markdown
    return String(object.name ?? object.title ?? object.text ?? object.link ?? '')
  }
  return String(value)
}

function fieldOptions(field: AITableField): string[] {
  return Array.isArray(field.config?.options)
    ? field.config.options
        .map(option =>
          typeof option === 'object' && option !== null && 'name' in option
            ? String(option.name)
            : ''
        )
        .filter(Boolean)
    : []
}

function editableField(field: AITableField): boolean {
  return (
    (isAITableMemberField(field.type) || EDITABLE_TYPES.has(field.type)) &&
    !READONLY_TYPES.has(field.type) &&
    !field.ai_config
  )
}

function contentField(field: AITableField, value: unknown, descriptionFieldId?: string): boolean {
  if (isAITableMemberField(field.type)) return false
  const text = textValue(value)
  return (
    field.id === descriptionFieldId ||
    CONTENT_TYPES.has(field.type) ||
    text.includes('\n') ||
    text.length > 140
  )
}

function normalizeValue(field: AITableField, current: unknown, next: unknown): unknown {
  if (field.type === 'number' && typeof next === 'string' && next.trim()) return Number(next)
  if (field.type === 'url' && typeof next === 'string') {
    return typeof current === 'object' && current !== null
      ? { ...(current as Record<string, unknown>), link: next }
      : { text: next, link: next }
  }
  if (field.type === 'richText' && typeof next === 'string') return { markdown: next }
  return next
}

function externalHttpUrl(value: unknown) {
  if (typeof value !== 'string') return null
  try {
    const url = new URL(value)
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : null
  } catch {
    return null
  }
}

function FieldValue({
  field,
  value,
  emptyLabel = '—',
}: {
  field: AITableField
  value: unknown
  emptyLabel?: string
}) {
  if (isAITableMemberField(field.type)) {
    const names = aitableMemberLabels(value)
    if (!names.length) return <span className="text-text-secondary">{emptyLabel}</span>
    return (
      <span className="inline-flex flex-wrap items-center gap-1.5">
        {names.map((name, index) => (
          <span key={index} className="inline-flex items-center gap-1.5">
            <span aria-hidden="true">
              <AvatarMark name={name} index={index + 2} size="xs" />
            </span>
            {name}
          </span>
        ))}
      </span>
    )
  }
  const text = textValue(value)
  if (!text) return <span className="text-text-secondary">{emptyLabel}</span>
  if (field.type === 'checkbox')
    return <span>{value === true || value === 'true' ? '是' : '否'}</span>
  const link =
    field.type === 'url' && typeof value === 'object' && value !== null
      ? externalHttpUrl((value as Record<string, unknown>).link)
      : null
  if (link) {
    return (
      <a
        href={link}
        target="_blank"
        rel="noreferrer"
        className="inline-flex max-w-full items-center gap-1 break-all text-focus hover:underline"
      >
        <FileText className="h-3.5 w-3.5 shrink-0" aria-hidden="true" /> {text || '打开链接'}
      </a>
    )
  }
  return <span className="whitespace-pre-wrap break-words">{text || '—'}</span>
}

function FieldEditor({
  field,
  value,
  expanded = false,
  onCancel,
  onSave,
}: {
  field: AITableField
  value: unknown
  expanded?: boolean
  onCancel: () => void
  onSave: (value: unknown) => Promise<void>
}) {
  const { t } = useTranslation('common')
  const [draft, setDraft] = useState(textValue(value))
  const [saveFailed, setSaveFailed] = useState(false)
  const [saving, setSaving] = useState(false)
  const options = fieldOptions(field)

  async function save(next: unknown = draft) {
    setSaving(true)
    setSaveFailed(false)
    try {
      await onSave(normalizeValue(field, value, next))
      onCancel()
    } catch {
      setSaveFailed(true)
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="space-y-2">
      {field.type === 'singleSelect' && options.length > 0 ? (
        <SelectRoot
          value={normalizeSelectValue(draft)}
          onValueChange={selectedValue => {
            if (selectedValue !== null) return setDraft(selectedValue)
          }}
        >
          <SelectTrigger
            aria-label={field.name}
            autoFocus
            data-testid={`aitable-detail-edit-${field.id}`}
            className="h-9 w-full"
          />
          <SelectContent>
            <SelectItem value="">—</SelectItem>
            {options.map(option => (
              <SelectItem key={option} value={String(option)}>
                {option}
              </SelectItem>
            ))}
          </SelectContent>
        </SelectRoot>
      ) : field.type === 'checkbox' ? (
        <label className="flex h-9 items-center gap-2 text-sm">
          <Checkbox
            aria-label={field.name}
            checked={draft === 'true' || value === true}
            onCheckedChange={checked => setDraft(String(checked === true))}
          />
          已选中
        </label>
      ) : (
        <ControlTextarea
          aria-label={field.name}
          autoFocus
          data-testid={`aitable-detail-edit-${field.id}`}
          value={draft}
          onChange={event => setDraft(event.target.value)}
          rows={expanded ? 8 : 2}
          className="w-full resize-y rounded-lg border border-border bg-background px-3 py-2 text-sm leading-6 outline-none keyboard:focus:border-focus"
        />
      )}
      {saveFailed && (
        <p role="alert" className="text-xs text-destructive">
          {t('todo.aitable_save_failed')}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <ControlButton
          variant="unstyled"
          type="button"
          onClick={onCancel}
          className="flex h-8 items-center gap-1 rounded-lg px-2.5 text-sm text-text-secondary hover:bg-muted"
        >
          <X className="h-3.5 w-3.5" /> 取消
        </ControlButton>
        <ControlButton
          variant="primary"
          size="sm"
          type="button"
          disabled={saving}
          onClick={() => void save(field.type === 'checkbox' ? draft === 'true' : draft)}
          className="h-8 rounded-lg bg-text-primary px-3 text-sm font-medium text-background disabled:opacity-40"
        >
          {saving ? '保存中…' : '保存'}
        </ControlButton>
      </div>
    </div>
  )
}

function ContentBlock({
  field,
  value,
  canEdit,
  onSave,
}: {
  field: AITableField
  value: unknown
  canEdit: boolean
  onSave: (value: unknown) => Promise<void>
}) {
  const text = textValue(value)
  const [expanded, setExpanded] = useState(false)
  const [editing, setEditing] = useState(false)
  const long = text.length > 140 || text.split('\n').length > 4

  return (
    <article
      className="border-t border-border py-5 first:border-t-0"
      data-testid={`aitable-content-${field.id}`}
    >
      <header className="mb-2 flex items-center gap-2">
        {field.ai_config ? <Sparkles className="h-4 w-4 text-text-muted" /> : null}
        <h3 className="text-sm font-medium">{field.name}</h3>
        {!editableField(field) ? (
          <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs text-text-muted">只读</span>
        ) : null}
        <span className="flex-1" />
        {canEdit && editableField(field) && !editing ? (
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid={`aitable-detail-edit-button-${field.id}`}
            onClick={() => setEditing(true)}
            className="flex h-7 items-center gap-1 rounded-md px-2 text-xs text-text-muted hover:bg-muted hover:text-text-primary"
          >
            <Pencil className="h-3.5 w-3.5" /> 编辑
          </ControlButton>
        ) : null}
      </header>
      {editing ? (
        <FieldEditor
          field={field}
          value={value}
          expanded
          onCancel={() => setEditing(false)}
          onSave={onSave}
        />
      ) : (
        <>
          <div
            data-testid={`aitable-detail-value-${field.id}`}
            className={cn(
              'text-sm leading-6 text-text-secondary',
              long && !expanded && 'line-clamp-4'
            )}
          >
            <FieldValue field={field} value={value} />
          </div>
          {long ? (
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid={`aitable-detail-expand-${field.id}`}
              onClick={() => setExpanded(current => !current)}
              className="mt-1 inline-flex h-7 items-center gap-1 rounded-md text-xs text-text-muted hover:text-text-primary"
            >
              {expanded ? (
                <ChevronDown className="h-3.5 w-3.5" />
              ) : (
                <ChevronRight className="h-3.5 w-3.5" />
              )}
              {expanded ? '收起' : '展开全部'}
            </ControlButton>
          ) : null}
        </>
      )}
    </article>
  )
}

function PropertyItem({
  field,
  value,
  canEdit,
  onSave,
}: {
  field: AITableField
  value: unknown
  canEdit: boolean
  onSave: (value: unknown) => Promise<void>
}) {
  const [editing, setEditing] = useState(false)
  const { t } = useTranslation('common')
  const memberField = isAITableMemberField(field.type)
  const editable = canEdit && editableField(field)
  const isLink = field.type === 'url'
  const valueContent = (
    <FieldValue field={field} value={value} emptyLabel={t('todo.aitable_empty_value')} />
  )
  const editAction = (
    <ControlButton
      variant="unstyled"
      type="button"
      data-testid={`aitable-detail-edit-button-${field.id}`}
      aria-label={t('todo.aitable_edit_field', { field: field.name })}
      className="desktop-issue-inline-action max-w-full"
      onClick={() => setEditing(true)}
    >
      {isLink ? <Pencil size={14} aria-hidden="true" /> : valueContent}
      {!isLink && (memberField || ['singleSelect', 'date'].includes(field.type)) && (
        <ChevronDown size={12} aria-hidden="true" />
      )}
    </ControlButton>
  )
  return (
    <div className="grid min-w-0 grid-cols-[5.5rem_minmax(0,1fr)] gap-x-3">
      <span className="flex min-h-8 items-center break-words text-sm text-text-secondary">
        {field.name}
      </span>
      <div className="flex min-h-8 min-w-0 items-center gap-1 text-sm">
        {editing ? (
          memberField ? (
            <AITableMemberEditor
              value={value}
              multiple={field.config?.multiple !== false}
              onSave={onSave}
              onCancel={() => setEditing(false)}
            />
          ) : (
            <FieldEditor
              field={field}
              value={value}
              onCancel={() => setEditing(false)}
              onSave={onSave}
            />
          )
        ) : editable && !isLink ? (
          editAction
        ) : (
          <>
            {valueContent}
            {editable && editAction}
          </>
        )}
      </div>
    </div>
  )
}

function AITableSyncTime({ syncedAt }: { syncedAt?: number }) {
  const { t, i18n } = useTranslation('common')
  const now = useClock(syncedAt !== undefined, { resolutionMs: 60_000 })
  if (syncedAt === undefined) return null
  const minutes = Math.floor(Math.max(0, now - syncedAt) / 60_000)
  const relative = new Intl.RelativeTimeFormat(i18n.resolvedLanguage, { numeric: 'auto' }).format(
    minutes >= 60 ? -Math.floor(minutes / 60) : -minutes,
    minutes >= 60 ? 'hour' : 'minute'
  )
  return (
    <Tooltip
      label={new Date(syncedAt).toLocaleString(i18n.resolvedLanguage) ?? ''}
      onlyWhenTruncated="not-full"
    >
      <time dateTime={new Date(syncedAt).toISOString()}>
        {t('todo.aitable_loaded', '已同步')} {relative}
      </time>
    </Tooltip>
  )
}

async function loadAITableIssue(
  api: AITableApi,
  projectId: string,
  recordId: string,
  signal: AbortSignal
) {
  await Promise.resolve()
  signal.throwIfAborted()
  if (!api.getRecord) throw new Error('字段加载失败')
  const [description, record] = await Promise.all([
    api.describe(projectId),
    api.getRecord(projectId, recordId),
  ])
  return { fields: description.fields, record, syncedAt: Date.now() }
}

export function AITableTaskFields({
  api,
  project,
  item,
}: {
  api: AITableApi
  project: CloudProject
  item: CloudLoopItem
}) {
  const { t } = useTranslation('common')
  const [moreOpen, setMoreOpen] = useState(false)
  const recordId = item.id.split(':').at(-1) ?? ''
  const resource = useMemo(
    () =>
      createAsyncResource(JSON.stringify([project.id, recordId]), signal =>
        loadAITableIssue(api, project.id, recordId, signal)
      ),
    [api, project.id, recordId]
  )
  const snapshot = useSyncExternalStore(
    resource.subscribe,
    resource.getSnapshot,
    getIdleResourceSnapshot
  )
  const fields = snapshot.data?.fields ?? EMPTY_FIELDS
  const record = snapshot.data?.record ?? null
  const error =
    snapshot.status === 'error'
      ? formatOperationError(snapshot.error, i18n.t('operation_errors.load_dingtalk_fields'))
      : null

  const layout = useMemo(() => {
    if (!record) return { content: [], properties: [], more: [] }
    const mapping = project.provider_config?.board_mapping ?? {}
    const titleFieldId = mapping.title_field_id
    const descriptionFieldId = mapping.description_field_id
    const candidates = fields.filter(field => field.id !== titleFieldId)
    const content = candidates.filter(field =>
      contentField(field, record.cells[field.id], descriptionFieldId)
    )
    const contentIds = new Set(content.map(field => field.id))
    const remaining = candidates.filter(field => !contentIds.has(field.id))
    const mappedOrder = [
      mapping.status_field_id,
      mapping.assignee_field_id,
      mapping.priority_field_id,
      mapping.due_field_id,
      mapping.parent_field_id,
    ].filter((id): id is string => Boolean(id))
    const ranked = [...remaining].sort((left, right) => {
      const leftMapped = mappedOrder.indexOf(left.id)
      const rightMapped = mappedOrder.indexOf(right.id)
      if (leftMapped >= 0 || rightMapped >= 0) {
        return (leftMapped < 0 ? 999 : leftMapped) - (rightMapped < 0 ? 999 : rightMapped)
      }
      return 0
    })
    return {
      content,
      properties: ranked.slice(0, PROPERTY_LIMIT),
      more: ranked.slice(PROPERTY_LIMIT),
    }
  }, [fields, project.provider_config?.board_mapping, record])

  async function updateField(fieldId: string, value: unknown) {
    try {
      const updated = await api.updateRecord(project.id, recordId, { [fieldId]: value })
      resource.update(current =>
        current
          ? {
              ...current,
              record: {
                ...current.record,
                cells: { ...current.record.cells, [fieldId]: updated.cells[fieldId] ?? value },
              },
            }
          : current
      )
      track('feature_action_completed', { domain: 'table_record', action: 'update' })
    } catch (error) {
      track('operation_failed', { operation: 'table_action' })
      throw error
    }
  }

  const sourceUrl = externalHttpUrl(project.provider_config?.source_url)
  const refreshing = snapshot.status === 'loading'
  const refreshLabel = t('todo.aitable_refresh_from_source', '从钉钉刷新')
  const refresh = (
    <ControlButton
      variant="unstyled"
      type="button"
      data-testid="aitable-detail-refresh"
      aria-label={refreshLabel}
      disabled={refreshing}
      onClick={() => void resource.reload()}
      className="grid size-11 place-items-center rounded-md text-text-secondary hover:bg-muted md:size-7"
    >
      <RefreshCw
        size={15}
        aria-hidden="true"
        className={cn(refreshing && 'motion-safe:animate-spin')}
      />
    </ControlButton>
  )
  if (error && !record) {
    return (
      <div className="mt-5 flex items-center justify-between gap-2 text-sm">
        <p role="alert" className="text-destructive">
          {error}
        </p>
        {refresh}
      </div>
    )
  }
  if (!record) {
    return (
      <div className="mt-5 flex items-center gap-2 text-sm text-text-muted">
        <Loader2 className="h-4 w-4 animate-spin" /> 加载记录内容…
      </div>
    )
  }

  return (
    <section className="mt-7" data-testid="aitable-task-fields">
      <header className="flex flex-wrap items-center gap-x-2 gap-y-1 pb-2 text-xs text-text-secondary">
        <h2 className="font-medium">{t('todo.aitable_fields', '表格字段')}</h2>
        <span>
          {t('todo.aitable_record_source', '来自钉钉 AI 表格')} ·
          {refreshing ? (
            t('todo.aitable_refreshing', '正在刷新')
          ) : (
            <AITableSyncTime syncedAt={snapshot.data?.syncedAt} />
          )}
        </span>
        <span className="ml-auto inline-flex items-center gap-1">
          {refresh}
          {sourceUrl && (
            <a
              href={sourceUrl}
              target="_blank"
              rel="noreferrer"
              className="desktop-issue-inline-action"
              data-testid="aitable-detail-open-source"
            >
              {t('todo.aitable_open_source')}
              <ExternalLink size={14} aria-hidden="true" />
            </a>
          )}
        </span>
      </header>
      {error ? (
        <p role="alert" className="pb-2 text-sm text-destructive">
          {error}
        </p>
      ) : null}
      {layout.content.length > 0 ? (
        <div data-testid="aitable-detail-content-blocks">
          {layout.content.map(field => (
            <ContentBlock
              key={field.id}
              field={field}
              value={record.cells[field.id]}
              canEdit={item.can_edit !== false}
              onSave={value => updateField(field.id, value)}
            />
          ))}
        </div>
      ) : null}

      {layout.properties.length > 0 ? (
        <section
          data-testid="aitable-detail-properties"
          aria-label={t('todo.aitable_fields', '表格字段')}
        >
          <div className="grid gap-y-0.5 py-1">
            {layout.properties.map(field => (
              <PropertyItem
                key={field.id}
                field={field}
                value={record.cells[field.id]}
                canEdit={item.can_edit !== false}
                onSave={value => updateField(field.id, value)}
              />
            ))}
          </div>
        </section>
      ) : null}

      {layout.more.length > 0 ? (
        <section className="mt-2">
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="aitable-detail-more-toggle"
            aria-expanded={moreOpen}
            onClick={() => setMoreOpen(current => !current)}
            className="flex h-8 items-center gap-1.5 rounded-lg text-sm text-text-muted hover:text-text-primary"
          >
            {moreOpen ? <ChevronDown className="h-4 w-4" /> : <ChevronRight className="h-4 w-4" />}
            更多字段 <span className="text-xs">{layout.more.length}</span>
          </ControlButton>
          {moreOpen ? (
            <div className="grid gap-x-8 md:grid-cols-2" data-testid="aitable-detail-more-fields">
              {layout.more.map(field => (
                <PropertyItem
                  key={field.id}
                  field={field}
                  value={record.cells[field.id]}
                  canEdit={item.can_edit !== false}
                  onSave={value => updateField(field.id, value)}
                />
              ))}
            </div>
          ) : null}
        </section>
      ) : null}
      <p className="mt-2 flex items-center gap-1.5 text-xs text-text-secondary">
        <LockKeyhole size={14} aria-hidden="true" />
        {t('todo.aitable_source_notice')}
      </p>
    </section>
  )
}
