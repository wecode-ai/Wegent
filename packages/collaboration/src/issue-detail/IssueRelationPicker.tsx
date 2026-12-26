import { collectIssueSubtreeIds } from '../board'
import { ArrowLeft, Folder, Link2 } from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { SearchableSelect, type SearchableSelectOption } from '../controls/SearchableSelect'
import { Button } from '../markdown/Button'
import type { CollaborationTranslate } from '../i18n'
import type { CollaborationIssue, CollaborationProject } from '../types'
import type { SharedIssueDetailPort } from './createSharedIssueDetailPort'

type Directory = NonNullable<SharedIssueDetailPort['hierarchy']>
type Page =
  | { kind: 'projects'; rows: CollaborationProject[] }
  | { kind: 'issues'; project: CollaborationProject; rows: CollaborationIssue[] }

export function nativeIssueProject(project: CollaborationProject) {
  return (
    project.metadata?.system_kind !== 'default_work_items' &&
    ['local', 'native', 'backend'].includes(project.task_provider || 'local')
  )
}

export function issueReference(issue: CollaborationIssue, currentProject?: CollaborationProject) {
  const name =
    issue.cloud_project_id === currentProject?.id ? currentProject?.name : issue.project_name
  return [name, issue.id, issue.title].filter(Boolean).join(' · ')
}

interface PickerProps {
  testId: string
  project?: CollaborationProject
  directory?: Directory
  current: CollaborationIssue | null
  candidates: CollaborationIssue[]
  parent?: { value: string; empty: string }
  disabled?: boolean
  className?: string
  onSelect(issue: CollaborationIssue | null): void
  translate: CollaborationTranslate
}

export function IssueRelationPicker({
  testId,
  project,
  directory,
  current,
  candidates,
  parent,
  disabled,
  className,
  onSelect,
  translate: t,
}: PickerProps) {
  const [page, setPage] = useState<Page>()
  const [phase, setPhase] = useState<'loading' | 'error' | 'ready'>('ready')
  const [query, setQuery] = useState('')
  const request = useRef<AbortController | null>(null)
  const [open, setOpen] = useState(false)
  const projects = useRef<CollaborationProject[] | undefined>(undefined)
  const localPage = useMemo(
    () => ({ kind: 'issues' as const, project, rows: candidates }),
    [project, candidates]
  )
  const active = page ?? localPage
  const choosingProject = active.kind === 'projects'
  const emptyParent = parent?.empty
  const label = parent ? t('todo.parent_issue') : t('todo.link_child')
  async function load(target?: CollaborationProject) {
    if (!directory || !project) return
    request.current?.abort()
    const controller = new AbortController()
    request.current = controller
    const { signal } = controller
    setQuery('')
    setPage(target ? { kind: 'issues', project: target, rows: [] } : { kind: 'projects', rows: [] })
    setPhase('loading')
    try {
      if (target) {
        const rows =
          target.id === project.id
            ? candidates
            : await directory.issues(target.id, { hierarchy: true, signal })
        if (signal.aborted) return
        setPage({ kind: 'issues', project: target, rows })
      } else {
        const rows =
          projects.current ??
          (await directory.projects()).filter(
            candidate =>
              candidate.project_store === project.project_store && nativeIssueProject(candidate)
          )
        if (signal.aborted) return
        projects.current = rows
        setPage({ kind: 'projects', rows })
      }
      setPhase('ready')
    } catch {
      if (!signal.aborted) setPhase('error')
    }
  }
  const options = useMemo((): SearchableSelectOption[] => {
    if (!open) return []
    if (active.kind === 'projects')
      return active.rows.map(row => ({
        value: row.id,
        label: row.name,
        description: row.project_key,
        icon: <Folder size={16} />,
        group: t('todo.choose_project'),
        testId: `issue-link-project-${row.id}`,
      }))
    const rows: SearchableSelectOption[] = []
    const choosingParent = emptyParent !== undefined
    const exclude =
      choosingParent && current ? collectIssueSubtreeIds(active.rows, current.id) : undefined
    if (choosingParent && active.project?.id === project?.id)
      rows.push({ value: '', label: emptyParent })
    for (const issue of active.rows) {
      if (
        issue.id === current?.id ||
        exclude?.has(issue.id) ||
        issue.archived_at ||
        issue.can_view_detail === false ||
        (active.project && issue.cloud_project_id !== active.project.id)
      )
        continue
      const isParent = !choosingParent && current?.parent_id === issue.id
      const alreadyLinked = !choosingParent && issue.parent_id === current?.id
      const readOnly = !choosingParent && !issue.can_edit
      rows.push({
        value: issue.id,
        label: issue.title,
        group: t('todo.choose_issue'),
        searchText: `${issue.id} #${issue.sequence_number}`,
        description: [
          issue.id,
          isParent
            ? t('todo.parent_issue')
            : alreadyLinked
              ? t('todo.already_linked')
              : readOnly
                ? t('todo.issue_readonly')
                : !choosingParent && issue.parent_id
                  ? t('todo.has_parent')
                  : '',
        ]
          .filter(Boolean)
          .join(' · '),
        disabled: isParent || alreadyLinked || readOnly,
        testId: choosingParent ? undefined : `issue-link-child-${issue.id}`,
      })
    }
    return rows
  }, [active, current, emptyParent, project?.id, t, open])
  const byId = useMemo(() => {
    const index = new Map<string, CollaborationIssue | CollaborationProject>()
    if (open) for (const row of active.rows) index.set(row.id, row)
    return index
  }, [active, open])
  return (
    <SearchableSelect
      testId={testId}
      accessibleLabel={label}
      tooltip={parent ? undefined : label}
      className={className}
      appearance={parent ? 'outline' : 'chip'}
      triggerContent={
        parent ? undefined : (
          <>
            <Link2 size={14} aria-hidden="true" />
            <span>{label}</span>
          </>
        )
      }
      disabled={disabled}
      value={choosingProject ? null : (parent?.value ?? null)}
      query={query}
      indexedSearch
      groupLimit={20}
      showAllLabel={(_group, count) => t('todo.view_all_count', undefined, { count })}
      onSearchChange={setQuery}
      onOpenChange={open => {
        setOpen(open)
        if (open && !parent) void load()
        if (!open) {
          request.current?.abort()
          projects.current = undefined
          setPage(undefined)
          setPhase('ready')
        }
      }}
      keepOpenOnSelect={choosingProject}
      header={
        choosingProject ? (
          <p className="px-2 py-1.5 text-xs text-text-secondary">
            {t(
              project?.project_store === 'local'
                ? 'todo.link_local_projects'
                : 'todo.link_cloud_projects'
            )}
          </p>
        ) : (
          directory && (
            <Button
              variant="unstyled"
              type="button"
              data-testid={testId + '-projects'}
              className="flex min-h-11 w-full items-center gap-2 rounded-lg px-2 text-sm hover:bg-muted md:min-h-8"
              onClick={() => void load()}
            >
              <ArrowLeft size={16} aria-hidden="true" />
              <span className="min-w-0 flex-1 truncate text-left">{active.project?.name}</span>
              <span className="text-xs text-text-secondary">{t('todo.switch_project')}</span>
            </Button>
          )
        )
      }
      searchPlaceholder={choosingProject ? t('todo.find_project') : t('todo.find_issue')}
      emptyLabel={choosingProject ? t('todo.no_matching_projects') : t('todo.no_matching_issues')}
      searchStatus={
        phase === 'loading' ? (
          <p role="status" className="p-2">
            {t('common.loading')}
          </p>
        ) : phase === 'error' ? (
          <p role="alert" className="p-2 text-sm">
            {t('todo.hierarchy_load_failed')}
            <Button
              type="button"
              variant="unstyled"
              data-testid={testId + '-retry'}
              className="min-h-11 px-2 underline md:min-h-8"
              onClick={() => void load(choosingProject ? undefined : active.project)}
            >
              {t('common.retry')}
            </Button>
          </p>
        ) : undefined
      }
      options={options}
      onChange={value => {
        if (!value) return onSelect(null)
        const row = byId.get(value)
        if (!row) return
        if (!('cloud_project_id' in row)) return void load(row)
        if (active.kind === 'issues')
          onSelect(
            active.project && active.project.id !== project?.id
              ? { ...row, project_name: active.project.name }
              : row
          )
      }}
    />
  )
}
