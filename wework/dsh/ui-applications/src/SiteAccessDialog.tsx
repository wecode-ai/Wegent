import type { SiteDepartmentTarget, Site, SiteAccessAudience, SitesApi } from '@/api/sites'
import { ApiError } from '@/api/http'
import { useTranslation } from '@/hooks/useTranslation'
import { createRequestId } from '@/lib/request-id'
import { createAsyncResource } from '@wegent/chat-core/async-resource'
import { DialogSurface } from '@wegent/collaboration/controls/DialogSurface'
import { Radio, RadioGroup } from '@wegent/collaboration/controls/RadioGroup'
import { Button as ControlButton } from '@wegent/collaboration/markdown/Button'
import { AlertCircle, Loader2, X } from 'lucide-react'
import { useRef, useState, useSyncExternalStore } from 'react'
import type { PluginAccessTarget } from '@/types/api'
import { useSiteDialogScope } from './useSiteDialogScope'
import { SiteAccessTargetPicker } from './SiteAccessTargetPicker'

interface SiteAccessDialogProps {
  api: SitesApi
  site: Site
  onClose: () => void
}

function accessSaveErrorKey(error: unknown) {
  const detail = error instanceof ApiError ? error.detail : null
  if (!detail || typeof detail !== 'object' || !('details' in detail)) return 'access_save_failed'
  const { details } = detail
  if (!details || typeof details !== 'object' || !('reason' in details)) return 'access_save_failed'

  switch (details.reason) {
    case 'access_revision_conflict':
      return 'access_conflict'
    case 'department_policy_requires_client':
      return 'access_department_client_required'
    case 'access_managed_by_operations':
      return 'access_managed_by_operations'
    case 'access_capacity_exceeded':
      return 'access_capacity_exceeded'
    case 'department_selection_denied':
      return 'access_department_selection_denied'
    case 'department_directory_unavailable':
      return 'access_directory_unavailable'
    default:
      return 'access_save_failed'
  }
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
  const [audienceDraft, setAudienceDraft] = useState<SiteAccessAudience | null>(null)
  const [subjectsDraft, setSubjectsDraft] = useState<string[] | null>(null)
  const [departmentDraft, setDepartmentDraft] = useState<SiteDepartmentTarget[] | null>(null)
  const [conflict, setConflict] = useState(false)
  const audience = audienceDraft ?? snapshot.data?.audience ?? 'all'
  const subjects = subjectsDraft ?? snapshot.data?.subjects ?? []
  const departmentSharing = snapshot.data?.department_sharing === true
  const versionedPolicy = snapshot.data?.department_targets !== undefined || departmentSharing
  const departments = departmentDraft ?? snapshot.data?.department_targets ?? []
  const departmentCount = departments.length
  const emptySelection = audience === 'custom' && !subjects.length && !departmentCount
  const loading = snapshot.status === 'idle' || snapshot.status === 'loading'
  const loadFailed = snapshot.status === 'error'
  const [saving, setSaving] = useState(false)
  const [actionError, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const operation = useRef(false)
  const pendingWrite = useRef<{ signature: string; key: string } | null>(null)
  const close = () => {
    if (!operation.current) onClose()
  }
  const error =
    actionError ??
    (loadFailed
      ? snapshot.error instanceof Error
        ? snapshot.error.message || t('access_load_failed', '访问权限加载失败')
        : t('access_load_failed', '访问权限加载失败')
      : null)
  const resetDraft = () => {
    setAudienceDraft(null)
    setSubjectsDraft(null)
    setDepartmentDraft(null)
    pendingWrite.current = null
  }
  const retryLoad = async () => {
    setError(null)
    setSaved(false)
    await resource.reload()
    if (resource.getSnapshot().status === 'ready') {
      resetDraft()
      setConflict(false)
    }
  }
  const editSelection = () => {
    setSaved(false)
    setError(null)
  }
  const selectTarget = (target: PluginAccessTarget) => {
    if (target.entityType === 'user') {
      if (subjects.includes(target.displayName)) return
      if (!/^[A-Za-z0-9._+-]{1,255}$/.test(target.displayName)) {
        setError(t('access_member_username_invalid', { name: target.displayName }))
        return
      }
      if (subjects.length >= 1000) {
        setError(t('access_member_limit'))
        return
      }
      setSubjectsDraft([...subjects, target.displayName])
    } else {
      if (target.entityType !== 'namespace') return
      if (
        departments.some(
          d => d.entity_type === target.entityType && d.entity_id === target.entityId
        )
      )
        return
      if (departmentCount >= 20) {
        setError(t('access_departments_limit'))
        return
      }
      setDepartmentDraft([
        ...departments,
        {
          entity_type: target.entityType,
          entity_id: target.entityId,
          display_name: target.displayName,
        },
      ])
    }
    editSelection()
  }
  const removeTarget = (type: PluginAccessTarget['entityType'], id: string) => {
    if (type === 'user') {
      setSubjectsDraft(subjects.filter(subject => subject !== id))
    } else {
      setDepartmentDraft(departments.filter(d => d.entity_type !== type || d.entity_id !== id))
    }
    editSelection()
  }

  const save = async () => {
    if (operation.current || loading || loadFailed || conflict || emptySelection || !snapshot.data)
      return
    operation.current = true
    setSaving(true)
    setSaved(false)
    setError(null)
    const input = {
      audience,
      subjects: audience === 'custom' ? [...subjects].sort() : [],
      ...(versionedPolicy && {
        department_targets: audience === 'custom' ? departments : [],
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
      resetDraft()
      setSaved(true)
    } catch (reason) {
      const key = accessSaveErrorKey(reason)
      setConflict(key === 'access_conflict')
      setError(t(key))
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
    <div className="fixed inset-0 z-modal flex items-center justify-center bg-black/40 px-4">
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
                    setAudienceDraft(option.value)
                    editSelection()
                  }
                }}
                render={<fieldset />}
                className="mt-2 space-y-1"
                disabled={saving}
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

              {audience === 'custom' && (
                <SiteAccessTargetPicker
                  api={api}
                  subjects={subjects}
                  departments={departments}
                  departmentSharing={departmentSharing}
                  disabled={saving}
                  onSelect={selectTarget}
                  onRemove={removeTarget}
                />
              )}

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
          {loadFailed || conflict ? (
            <ControlButton
              variant="unstyled"
              type="button"
              data-testid="site-access-retry"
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
            disabled={loading || saving || loadFailed || conflict || emptySelection}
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
