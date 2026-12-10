import type { Site, SiteAccessAudience, SitesApi } from '@/api/sites'
import { ApiError } from '@/api/http'
import { useTranslation } from '@/hooks/useTranslation'
import { createRequestId } from '@/lib/request-id'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { Radio, RadioGroup } from '@wegent/collaboration/controls/RadioGroup'
import { Textarea as ControlTextarea } from '@wegent/collaboration/controls/Textarea'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { AlertCircle, Loader2, X } from 'lucide-react'
import { useCallback, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import { useSiteDialogScope } from './useSiteDialogScope'
import { SiteAccessTargetPicker } from './SiteAccessTargetPicker'

interface SiteAccessDialogProps {
  api: SitesApi
  site: Site
  onClose: () => void
}

const SUBJECT_PATTERN = /^[A-Za-z0-9._+-]+$/

function parseSubjects(value: string): string[] | null {
  const subjects = value
    .split(/[,\n]+/)
    .map(subject => subject.trim())
    .filter(Boolean)
  if (
    subjects.length > 1000 ||
    subjects.some(subject => subject.length > 255 || !SUBJECT_PATTERN.test(subject)) ||
    new Set(subjects).size !== subjects.length
  ) {
    return null
  }
  return [...subjects].sort()
}

export function SiteAccessDialog(props: SiteAccessDialogProps) {
  const scope = useSiteDialogScope(props.api, props.site.siteid)
  return <SiteAccessDialogContent key={scope.key} {...props} restoreFocus={scope.restoreFocus} />
}

function SiteAccessDialogContent({
  api,
  site,
  onClose,
  restoreFocus,
}: SiteAccessDialogProps & { restoreFocus: () => HTMLElement | null }) {
  const { t } = useTranslation('sites')
  const [resource] = useState(() =>
    createAsyncResource(site.siteid, () => api.getSiteAccess(site.siteid))
  )
  const snapshot = useSyncExternalStore(resource.subscribe, resource.getSnapshot)
  const [draft, setDraft] = useState<{ audience: SiteAccessAudience; subjectsText: string } | null>(
    null
  )
  const [departmentDraft, setDepartmentDraft] = useState<Record<string, string> | null>(null)
  const [manualOpen, setManualOpen] = useState<boolean | null>(null)
  const [conflict, setConflict] = useState(false)
  const audience = draft?.audience ?? snapshot.data?.audience ?? 'all'
  const subjectsText = draft?.subjectsText ?? snapshot.data?.subjects.join(', ') ?? ''
  const subjects = useMemo(() => parseSubjects(subjectsText), [subjectsText])
  const departmentSharing = snapshot.data?.department_sharing === true
  const versionedPolicy = snapshot.data?.department_ids !== undefined || departmentSharing
  const savedDepartments = useMemo(
    () =>
      Object.fromEntries(
        (snapshot.data?.department_ids ?? []).map(id => [
          id,
          snapshot.data?.department_names?.[id] ?? id,
        ])
      ),
    [snapshot.data]
  )
  const departments = departmentDraft ?? savedDepartments
  const departmentCount = Object.keys(departments).length
  const loading = snapshot.status === 'idle' || snapshot.status === 'loading'
  const loadFailed = snapshot.status === 'error'
  const [saving, setSaving] = useState(false)
  const [loadingMembers, setLoadingMembers] = useState(false)
  const [actionError, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const operation = useRef(false)
  const rosterRequest = useRef<AbortController | null>(null)
  const pendingWrite = useRef<{ signature: string; key: string } | null>(null)
  const abortRosterOnDetach = useCallback((element: HTMLDivElement | null) => {
    if (element) return () => rosterRequest.current?.abort()
  }, [])
  const close = () => {
    if (operation.current) return
    rosterRequest.current?.abort()
    onClose()
  }
  const error =
    actionError ??
    (loadFailed
      ? snapshot.error instanceof Error
        ? snapshot.error.message || t('access_load_failed', '访问权限加载失败')
        : t('access_load_failed', '访问权限加载失败')
      : null)
  const retryLoad = async () => {
    setError(null)
    setSaved(false)
    await resource.reload()
    if (resource.getSnapshot().status === 'ready') {
      setDraft(null)
      setDepartmentDraft(null)
      pendingWrite.current = null
      setConflict(false)
    }
  }
  const updateSubjects = (value: string) => {
    setDraft({ audience, subjectsText: value })
    setSaved(false)
    setError(null)
  }
  const updateMembers = (usernames: string[], checked: boolean) => {
    if (!subjects) {
      setError(t('access_subjects_invalid'))
      return
    }
    const next = new Set(subjects)
    for (const username of usernames) {
      if (checked) next.add(username)
      else next.delete(username)
    }
    if (next.size > 1000) {
      setError(t('access_member_limit'))
      return
    }
    updateSubjects([...next].join(', '))
  }
  const toggleMember = (username: string) =>
    updateMembers([username], !subjects?.includes(username))
  const toggleRoster = async (load: (signal: AbortSignal) => Promise<string[]>) => {
    if (operation.current || rosterRequest.current) return
    if (!subjects) {
      setError(t('access_subjects_invalid'))
      return
    }
    const controller = new AbortController()
    rosterRequest.current = controller
    setLoadingMembers(true)
    setSaved(false)
    setError(null)
    try {
      const usernames = await load(controller.signal)
      if (controller.signal.aborted) return
      const selected = new Set(subjects)
      updateMembers(usernames, !usernames.every(username => selected.has(username)))
    } catch {
      if (!controller.signal.aborted) setError(t('access_search_failed'))
    } finally {
      rosterRequest.current = null
      if (!controller.signal.aborted) setLoadingMembers(false)
    }
  }
  const clearSelection = () => {
    setDepartmentDraft({})
    updateSubjects('')
  }
  const toggleDepartment = (id: string, name: string) => {
    const next = { ...departments }
    if (Object.hasOwn(next, id)) delete next[id]
    else if (departmentCount >= 100) {
      setError(t('access_departments_limit'))
      return
    } else next[id] = name
    setDepartmentDraft(next)
    setSaved(false)
    setError(null)
  }

  const save = async () => {
    if (
      operation.current ||
      rosterRequest.current ||
      loading ||
      loadFailed ||
      conflict ||
      !snapshot.data
    )
      return
    const departmentIds = audience === 'custom' ? Object.keys(departments).sort() : []
    if (audience === 'custom' && (!subjects || (!subjects.length && !departmentIds.length))) {
      setSaved(false)
      setError(t(subjects ? 'access_targets_required' : 'access_subjects_invalid'))
      return
    }
    operation.current = true
    setSaving(true)
    setSaved(false)
    setError(null)
    const input = {
      audience,
      subjects: audience === 'custom' ? (subjects ?? []) : [],
      ...(versionedPolicy && {
        department_ids: departmentIds,
        expected_revision_number: snapshot.data.revision_number,
      }),
    }
    const signature = JSON.stringify(input)
    if (pendingWrite.current?.signature !== signature) {
      pendingWrite.current = { signature, key: createRequestId('site-access') }
    }
    try {
      const policy = await api.updateSiteAccess(site.siteid, input, pendingWrite.current.key)
      resource.update(() => policy)
      pendingWrite.current = null
      setDraft(null)
      setDepartmentDraft(null)
      setSaved(true)
    } catch (reason) {
      if (reason instanceof ApiError && reason.status === 409) {
        setConflict(true)
        setError(t('access_conflict'))
      } else {
        setError(
          t(
            reason instanceof ApiError && reason.status === 403
              ? 'access_department_selection_denied'
              : reason instanceof ApiError && reason.status === 503
                ? 'access_directory_unavailable'
                : 'access_save_failed'
          )
        )
      }
    } finally {
      operation.current = false
      setSaving(false)
    }
  }

  const options: Array<{
    value: SiteAccessAudience
    label: string
    description: string
  }> = [
    {
      value: 'all',
      label: t('access_all', '所有人（免登录）'),
      description: t('access_all_description', '任何人都可以直接打开内网站点'),
    },
    {
      value: 'login',
      label: t('access_login', '登录用户'),
      description: t('access_login_description', '任何已登录的公司用户都可以访问'),
    },
    {
      value: 'owner',
      label: t('access_project_members', '仅项目成员'),
      description: t('access_project_members_description', '仅项目所有者和协作者可以访问'),
    },
    {
      value: 'custom',
      label: t(
        departmentSharing || departmentCount ? 'access_custom_departments' : 'access_custom'
      ),
      description: t(
        departmentSharing || departmentCount
          ? 'access_custom_departments_description'
          : 'access_custom_description'
      ),
    },
  ]

  return (
    <div
      ref={abortRosterOnDetach}
      className="fixed inset-0 z-modal flex items-center justify-center bg-black/40 px-4"
    >
      <DialogSurface
        onClose={close}
        initialFocus={'[data-testid="site-access-close"]'}
        finalFocus={restoreFocus}
        render={
          <section
            aria-labelledby="site-access-title"
            data-testid="site-access-dialog"
            className="flex max-h-[min(92dvh,54rem)] w-full max-w-[800px] flex-col rounded-[20px] border border-border bg-popover p-3 shadow-lg md:p-5"
          />
        }
      >
        <header className="flex shrink-0 items-start justify-between gap-4">
          <div className="min-w-0">
            <h2 id="site-access-title" className="truncate text-base font-medium">
              {t('manage_access', '访问权限')}
            </h2>
            <p className="mt-1 truncate text-sm text-text-secondary">{site.name}</p>
          </div>
          <ControlButton
            variant="unstyled"
            type="button"
            data-testid="site-access-close"
            aria-label={t('close', '关闭')}
            disabled={saving}
            onClick={close}
            className="flex h-8 w-8 items-center justify-center rounded-lg text-text-secondary hover:bg-surface hover:text-text-primary focus-visible:outline-none keyboard:focus-visible:ring-2 keyboard:focus-visible:ring-focus/30 disabled:opacity-50"
          >
            <X className="h-4 w-4" aria-hidden="true" />
          </ControlButton>
        </header>

        <div className="min-h-0 overflow-y-auto overscroll-contain pr-1">
          {loading ? (
            <div
              className="flex min-h-48 items-center justify-center text-text-secondary"
              role="status"
              aria-label={t('access_loading', '正在加载访问权限')}
            >
              <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" />
            </div>
          ) : loadFailed ? null : (
            <>
              <RadioGroup
                value={audience}
                name="site-access-audience"
                aria-label={t('access_scope', '访问范围')}
                onValueChange={next => {
                  const option = options.find(option => option.value === next)
                  if (option) {
                    setDraft({ audience: option.value, subjectsText })
                    setSaved(false)
                    setError(null)
                  }
                }}
                render={<fieldset />}
                className="mt-2 space-y-1"
                disabled={saving || loadingMembers}
              >
                <legend className="sr-only">{t('access_scope', '访问范围')}</legend>
                {options.map(option => (
                  <label
                    key={option.value}
                    className="flex min-h-12 cursor-pointer items-center gap-3 rounded-xl border border-border/50 px-3 py-1.5 transition-colors hover:bg-surface"
                  >
                    <Radio
                      value={option.value}
                      data-testid={`site-access-audience-${option.value}`}
                    />
                    <span className="min-w-0">
                      <strong className="block text-sm font-medium text-text-primary">
                        {option.label}
                      </strong>
                      <span className="mt-0.5 block text-xs leading-4 text-text-secondary">
                        {option.description}
                      </span>
                    </span>
                  </label>
                ))}
              </RadioGroup>

              {audience === 'custom' ? (
                <div className="mt-2 space-y-2">
                  <SiteAccessTargetPicker
                    api={api}
                    subjects={subjects ?? []}
                    departments={departments}
                    departmentSharing={departmentSharing}
                    disabled={saving || loadingMembers}
                    onMember={toggleMember}
                    onMembers={updateMembers}
                    onLoadMembers={toggleRoster}
                    onClear={clearSelection}
                    onDepartment={toggleDepartment}
                  />
                  <details
                    open={manualOpen ?? !departmentSharing}
                    onToggle={event => setManualOpen(event.currentTarget.open)}
                  >
                    <summary
                      data-testid="site-access-manual-selection"
                      className="min-h-11 cursor-pointer rounded px-1 py-2 text-sm text-text-secondary md:min-h-8"
                    >
                      {t('access_manual_selection')}
                    </summary>
                    <label className="block">
                      <span className="sr-only">
                        {t('access_custom_subjects', '指定成员用户名')}
                      </span>
                      <ControlTextarea
                        value={subjectsText}
                        data-testid="site-access-subjects"
                        disabled={saving || loadingMembers}
                        rows={3}
                        maxLength={8192}
                        placeholder={t('access_custom_subjects_placeholder', '例如 alice, bob')}
                        className="mt-2 w-full resize-y rounded-lg border border-border bg-background px-3 py-2 text-sm text-text-primary outline-none placeholder:text-text-muted keyboard:focus:border-focus/70 keyboard:focus:ring-2 keyboard:focus:ring-focus/15 disabled:opacity-60"
                        onChange={event => updateSubjects(event.target.value)}
                      />
                      <span className="mt-1 block text-xs leading-5 text-text-muted">
                        {t('access_custom_subjects_hint', '多个用户名使用逗号或换行分隔')}
                      </span>
                    </label>
                  </details>
                </div>
              ) : null}

              <p className="mt-2 text-xs leading-5 text-text-muted">
                {t('access_members_always_allowed', '项目所有者和协作者始终可以访问该站点。')}
              </p>
            </>
          )}
        </div>
        {error ? (
          <div className="mt-3 flex items-start gap-2 text-sm text-danger" role="alert">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <span>{error}</span>
          </div>
        ) : null}
        {saved ? (
          <p className="mt-3 text-sm text-success" role="status">
            {t('access_saved', '访问权限已保存')}
          </p>
        ) : null}

        <footer className="mt-5 flex shrink-0 flex-wrap items-center justify-end gap-2">
          {audience === 'custom' && !loading && !loadFailed && (
            <span className="mr-auto text-xs text-text-secondary" role="status">
              {t(
                departmentSharing || departmentCount
                  ? 'access_selection_summary'
                  : 'access_members_summary',
                {
                  departments: departmentCount,
                  members: subjects?.length ?? 0,
                }
              )}
            </span>
          )}
          {loadingMembers && (
            <span role="status" className="text-xs text-text-secondary">
              {t('access_loading_roster')}
            </span>
          )}
          {loadFailed || conflict ? (
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="site-access-retry"
              disabled={loadingMembers}
              onClick={() => void retryLoad()}
              className="h-10 rounded-lg px-4 text-sm text-text-primary hover:bg-surface"
            >
              {t(conflict ? 'access_reload_policy' : 'retry')}
            </ControlButton>
          ) : null}
          <ControlButton
            variant="ghost"
            size="sm"
            type="button"
            data-testid="site-access-cancel"
            disabled={saving}
            onClick={close}
            className="h-10 rounded-lg px-4 text-sm text-text-primary hover:bg-surface disabled:opacity-50"
          >
            {t('cancel', '取消')}
          </ControlButton>
          <ControlButton
            variant="primary"
            size="sm"
            type="button"
            data-testid="site-access-save"
            disabled={loading || saving || loadingMembers || loadFailed || conflict}
            onClick={() => void save()}
          >
            {saving ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
            {saving ? t('access_saving', '保存中…') : t('save', '保存')}
          </ControlButton>
        </footer>
      </DialogSurface>
    </div>
  )
}
