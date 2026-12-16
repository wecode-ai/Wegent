// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { Check, ChevronDown, ChevronLeft, ChevronRight, LoaderCircle, Plus, X } from 'lucide-react'
import { useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { IconButton } from '../controls/IconButton'
import { SearchableSelect } from '../controls/SearchableSelect'
import { SegmentedControl } from '../controls/SegmentedControl'
import { Button } from '../markdown/Button'
import type {
  AgentGrantChange,
  AgentResourceOptions,
  CollaborationAgentAccess,
  SharedWorkspaceApi,
} from '../ports/SharedWorkspaceApi'
import { AgentAccessPicker, GrantIdentity } from './AgentAccessPicker'
import {
  accessChanges,
  accessDraft,
  appendGrants,
  editGrant,
  grantKey,
  hasAccessChanges,
  savedAccess,
  type AccessDraft,
  type DraftResources,
  grantResource,
  type GrantRole,
  type GrantTarget,
} from './agentAccessDraft'
import { agentAccessMessages } from './agentAccessMessages'
import { navigationMessages } from './navigationMessages'
import { InvitationPolicy } from './AgreementTerms'
import styles from './AgentAccessPanel.module.css'

interface AccessProps {
  onPolicyDirty?(dirty: boolean): void
  onPolicySaving?(saving: boolean): void
  invitedProject?: { id: string; name: string }
  grants?: ReturnType<typeof createGrantResource>
  teamId?: number
  namespace?: string
  revision?: number
  ownerId: number
  ownerLabel: string
  access: CollaborationAgentAccess
  members: SharedWorkspaceApi['members']
  locale: keyof typeof agentAccessMessages
  savingAgent?: boolean
  onSavingChange?(saving: boolean): void
  onDirtyChange?(dirty: boolean): void
  onDraftChange?(
    getChanges: (revision?: number) => AgentGrantChange[],
    dirty: boolean,
    maintainers: AccessDraft['Maintainer']['entries']
  ): void
}

function AccessSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className={styles.section}>
      <h3 className="font-semibold text-text-primary">{title}</h3>
      <div className="min-w-0">{children}</div>
    </section>
  )
}

function resourceChoices(
  options: AgentResourceOptions,
  copy: (typeof agentAccessMessages)[AccessProps['locale']]
) {
  const personal = new Set<string>()
  const choices = (rows: AgentResourceOptions['devices']) => {
    const labels = new Map<string, { label: string; description: string }>()
    const items: {
      value: string
      label: string
      description?: string
      group?: string
    }[] = [{ value: '', label: copy.none }]
    for (const item of rows) {
      const group = item.namespace && item.namespace !== 'default' ? item.namespace : null
      if (!group) personal.add(item.id)
      const source = group ? copy.groupLabel + ' · ' + group : copy.personal
      const detail = { label: item.name, description: source + ' #' + item.id }
      labels.set(item.id, detail)
      items.push({ value: item.id, group: source, ...detail })
    }
    return { labels, items }
  }
  return {
    personal,
    device_id: choices(options.devices),
    model_id: choices(options.models),
  }
}

const pageSize = 6
const closedChoices: never[] = []

function ResourceSelect({
  inventory,
  copy,
  value,
  ...props
}: {
  inventory: ReturnType<typeof resourceChoices>['model_id']
  copy: (typeof agentAccessMessages)[AccessProps['locale']]
  value: string
  testId: string
  accessibleLabel: string
  disabled: boolean
  onChange: (id: string) => void
}) {
  const [open, setOpen] = useState(false)
  const selected = inventory.labels.get(value)
  const label = selected?.label ?? (value ? copy.unavailableResource + ' #' + value : copy.none)
  return (
    <SearchableSelect<string>
      {...props}
      density="compact"
      className="w-full"
      value={value}
      options={open ? inventory.items : closedChoices}
      groupLimit={8}
      showAllLabel={(source, count) => copy.more + ' · ' + source + ' (' + count + ')'}
      open={open}
      onOpenChange={setOpen}
      searchPlaceholder={copy.resourceSearch}
      emptyLabel={copy.resourceEmpty}
      triggerContent={
        <>
          <span className={styles.resourceLabel}>
            {label}
            {selected && (
              <span className="block text-xs text-text-secondary">{selected.description}</span>
            )}
          </span>
          <ChevronDown className="h-4 w-4 shrink-0 text-text-secondary" aria-hidden />
        </>
      }
    />
  )
}

function GrantList({
  role,
  list,
  locale,
  index,
  onNavigate,
  saving,
  paging,
  onMore,
  onRemove,
  resources,
  revision,
  onResources,
}: {
  role: GrantRole
  list: AccessDraft[GrantRole]
  locale: AccessProps['locale']
  index: number
  onNavigate(page: number): void
  saving: boolean
  paging?: 'pending' | 'failed'
  onMore(): void
  onRemove(target: GrantTarget): void
  resources?: ReturnType<typeof resourceChoices>
  revision: number
  onResources(target: GrantTarget, resources: DraftResources): void
}) {
  const copy = agentAccessMessages[locale]
  const nav = navigationMessages[locale]
  const { entries, cursor } = list
  const pages = Math.ceil(entries.size / pageSize)
  if (!pages && !cursor) return null
  const page = Math.max(0, Math.min(index, pages - 1))
  const last = page + 1 >= pages
  const prefix = role === 'Maintainer' ? 'agent-access-maintainers' : 'agent-access-members'
  return (
    <div className="mt-1" data-testid={prefix + '-list'}>
      {entries.slice(page * pageSize, (page + 1) * pageSize).map(target => {
        const recipient =
          target.entity_type === 'everyone'
            ? copy.everyone
            : target.display_name + ' #' + target.entity_id
        return (
          <div key={grantKey(target)} className={styles.row}>
            <GrantIdentity target={target} copy={copy} />
            {resources && (
              <div className={styles.provisions}>
                {(['device_id', 'model_id'] as const).map(field => {
                  const label = field === 'device_id' ? copy.device : copy.model
                  const value = grantResource(target, field, revision) ?? ''
                  const id = 'agent-access-' + field + '-' + grantKey(target)
                  return (
                    <div key={field} className="min-w-0">
                      <span className="text-xs text-text-secondary">{label}</span>
                      <ResourceSelect
                        testId={id}
                        accessibleLabel={label + ' · ' + recipient}
                        inventory={resources[field]}
                        copy={copy}
                        value={value}
                        disabled={saving}
                        onChange={id => {
                          const origin = id && !resources.personal.has(id) ? revision : undefined
                          onResources(
                            target,
                            field === 'device_id'
                              ? {
                                  device_id: id || null,
                                  deviceRevision: origin,
                                }
                              : { model_id: id || null, modelRevision: origin }
                          )
                        }}
                      />
                      {target[field] && !value && (
                        <span role="status" className="text-xs text-text-secondary">
                          {copy.groupResourceCleared}
                        </span>
                      )}
                    </div>
                  )
                })}
              </div>
            )}
            <IconButton
              type="button"
              aria-label={copy.revoke + ' ' + recipient}
              data-testid={'agent-access-remove-' + grantKey(target)}
              disabled={saving}
              onClick={() => onRemove(target)}
            >
              <X aria-hidden="true" />
            </IconButton>
          </div>
        )
      })}
      {paging === 'failed' && (
        <div className={styles.feedback} role="alert">
          {copy.loadAccessFailed}
          <Button
            type="button"
            variant="ghost"
            size="sm"
            data-testid={prefix + '-retry'}
            disabled={saving}
            onClick={onMore}
          >
            {copy.retry}
          </Button>
        </div>
      )}
      {paging === 'pending' && (
        <p className={styles.feedback} role="status">
          {copy.loading}
        </p>
      )}
      {!pages && cursor && !paging && (
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid={prefix + '-next'}
          disabled={saving}
          onClick={onMore}
        >
          {copy.more}
        </Button>
      )}
      {(pages > 1 || (pages > 0 && cursor)) && (
        <div className="flex items-center justify-end gap-1 text-xs text-text-secondary">
          <IconButton
            type="button"
            data-testid={prefix + '-previous'}
            aria-label={nav.previous}
            disabled={saving || page === 0}
            onClick={() => onNavigate(page - 1)}
          >
            <ChevronLeft aria-hidden="true" />
          </IconButton>
          <span aria-live="polite">
            {page + 1} / {pages}
            {cursor ? '+' : ''}
          </span>
          <IconButton
            type="button"
            data-testid={prefix + '-next'}
            aria-label={nav.next}
            disabled={saving || (last && !cursor)}
            onClick={() => (last ? onMore() : onNavigate(page + 1))}
          >
            <ChevronRight aria-hidden="true" />
          </IconButton>
        </div>
      )}
    </div>
  )
}

export function createGrantResource(
  access: CollaborationAgentAccess,
  ownerId: number,
  teamId?: number
) {
  return createAsyncResource(
    'agent-grants-' + ownerId + '-' + teamId,
    async () =>
      accessDraft(teamId === undefined ? { items: [] } : await access.list(teamId), ownerId),
    {
      initialData: teamId === undefined ? accessDraft({ items: [] }, ownerId) : undefined,
    }
  )
}

export function AgentAccessPanel(props: AccessProps) {
  const { teamId, access, ownerId, locale, grants } = props
  const copy = agentAccessMessages[locale]
  const resource = useMemo(
    () => grants ?? createGrantResource(access, ownerId, teamId),
    [grants, access, ownerId, teamId]
  )
  const current = useSyncExternalStore(
    teamId === undefined ? subscribeIdleResource : resource.subscribe,
    resource.getSnapshot,
    resource.getSnapshot
  )
  if (current.status === 'error') {
    return (
      <div className={styles.feedback} role="alert">
        {copy.loadAccessFailed}
        <Button
          type="button"
          variant="ghost"
          size="sm"
          data-testid="agent-access-retry"
          onClick={resource.reload}
        >
          {copy.retry}
        </Button>
      </div>
    )
  }
  if (!current.data)
    return (
      <p className={styles.feedback} role="status">
        {copy.loading}
      </p>
    )
  return (
    <AccessEditor
      key={resource.key}
      {...props}
      saved={current.data}
      active={resource.hasSubscribers}
      commit={next => resource.update(() => next)}
    />
  )
}

type Status = 'idle' | 'saving' | 'saved' | 'error'

function AccessEditor({
  onPolicyDirty,
  onPolicySaving,
  invitedProject,
  teamId,
  namespace = 'default',
  revision = 0,
  ownerLabel,
  ownerId,
  access,
  members,
  locale,
  saved,
  active,
  commit,
  savingAgent = false,
  onSavingChange,
  onDirtyChange,
  onDraftChange,
}: AccessProps & {
  saved: AccessDraft
  active(): boolean
  commit(next: AccessDraft): void
}) {
  const copy = agentAccessMessages[locale]
  const [local, setLocal] = useState<AccessDraft>()
  const [picker, setPicker] = useState<GrantRole | null>(null)
  const [pages, setPages] = useState({ Maintainer: 0, Developer: 0 })
  const [paging, setPaging] = useState<{
    role: GrantRole
    status: 'pending' | 'failed'
  }>()
  const [status, setStatus] = useState<Status>('idle')
  const lock = useRef(false)
  const draft = local ?? saved
  const draftNamespace = teamId === undefined ? namespace : undefined
  const projects = useMemo(() => {
    const load = access.projectOptions
    if (!load || teamId === undefined) return null
    return createAsyncResource('grant-projects-' + ownerId + '-' + teamId, signal =>
      load(teamId, signal)
    )
  }, [access, teamId, ownerId])
  const projectOptions = useSyncExternalStore(
    picker === 'Developer' && projects ? projects.subscribe : subscribeIdleResource,
    projects?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  const catalog = useMemo(() => {
    const load = access.resourceOptions
    if (!load) return null
    return createAsyncResource(
      'grant-resources-' + ownerId + '-' + (teamId ?? draftNamespace),
      signal => load(teamId, signal, draftNamespace)
    )
  }, [access, teamId, ownerId, draftNamespace])
  const needCatalog = Boolean(
    draft.Maintainer.entries.size || draft.Developer.entries.size || (teamId && access.agreements)
  )
  const options = useSyncExternalStore(
    needCatalog && catalog ? catalog.subscribe : subscribeIdleResource,
    catalog?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  const resources = useMemo(
    () => options.data && resourceChoices(options.data, copy),
    [options.data, copy]
  )
  const dirty = hasAccessChanges(saved, draft)
  const saving = savingAgent || status === 'saving' || paging?.status === 'pending'
  const maintainers = draft.Maintainer.entries.size || draft.Maintainer.cursor
  const hasRecipients = draft.Developer.entries.size > 0 || Boolean(draft.Developer.cursor)
  const invitedTarget = invitedProject && {
    entity_type: 'project' as const,
    entity_id: invitedProject.id,
    display_name: invitedProject.name,
  }
  const projectSelected =
    invitedTarget && draft.selected && draft.Developer.entries.indexOf(invitedTarget) >= 0
  const privateLabel = maintainers ? copy.maintainersOnly : copy.private
  const privateHint = maintainers ? copy.maintainersHint : copy.privateHint

  function stage(next: AccessDraft, lookup: GrantRole | null = null, baseline = saved) {
    if (savingAgent || lock.current) return
    setLocal(next === saved ? undefined : next)
    setPicker(lookup)
    setStatus('idle')
    const nextDirty = hasAccessChanges(baseline, next)
    if (teamId === undefined) {
      onDraftChange?.(
        (scope = revision) => accessChanges(saved, next, scope),
        nextDirty,
        next.Maintainer.entries
      )
    } else if (nextDirty !== dirty) {
      onDirtyChange?.(nextDirty)
    }
  }

  async function loadMore(role: GrantRole) {
    const cursor = saved[role].cursor
    if (teamId === undefined || savingAgent || lock.current || !cursor) return
    lock.current = true
    setPaging({ role, status: 'pending' })
    setPicker(null)
    try {
      const page = await access.list(teamId, { role, cursor })
      if (!active()) return
      const baseline = appendGrants(saved, role, page, ownerId)
      const next = local ? appendGrants(local, role, page, ownerId) : baseline
      commit(baseline)
      if (local) setLocal(next)
      const first = page.items.find(target => next[role].entries.indexOf(target) >= 0)
      if (first) {
        const index = Math.floor(next[role].entries.indexOf(first) / pageSize)
        setPages(current => ({ ...current, [role]: index }))
      }
      setPaging(undefined)
    } catch {
      if (active()) setPaging({ role, status: 'failed' })
    } finally {
      lock.current = false
    }
  }

  async function save() {
    if (teamId === undefined || savingAgent || lock.current || !dirty) return
    lock.current = true
    setPicker(null)
    setStatus('saving')
    onSavingChange?.(true)
    try {
      const changes = accessChanges(saved, draft, revision)
      if (draft.selected === false && saved.Developer.cursor) {
        await access.change(teamId, changes, { clearDevelopers: true })
      } else {
        await access.change(teamId, changes)
      }
    } catch {
      if (active()) setStatus('error')
      return
    } finally {
      lock.current = false
      if (active()) onSavingChange?.(false)
    }
    if (!active()) return
    commit(savedAccess(draft))
    setPaging(undefined)
    setLocal(undefined)
    setStatus('saved')
    onDirtyChange?.(false)
  }

  function addButton(role: GrantRole) {
    if (picker === role && !saving) return null
    return (
      <Button
        type="button"
        size="sm"
        variant="ghost"
        disabled={saving}
        className="gap-1 px-2 text-text-link"
        data-testid={
          role === 'Maintainer' ? 'agent-access-add-maintainer' : 'agent-access-add-member'
        }
        onClick={() => setPicker(role)}
      >
        <Plus aria-hidden="true" />
        {role === 'Maintainer' ? copy.addMaintainer : copy.addMember}
      </Button>
    )
  }

  function recipients(role: GrantRole) {
    const navigate = (page: number) => setPages(current => ({ ...current, [role]: page }))
    return (
      <>
        <GrantList
          role={role}
          list={draft[role]}
          index={pages[role]}
          onNavigate={navigate}
          locale={locale}
          saving={saving}
          paging={paging?.role === role ? paging.status : undefined}
          onMore={() => void loadMore(role)}
          resources={resources}
          revision={revision}
          onResources={(target, values) => stage(editGrant(saved, draft, target, role, values))}
          onRemove={target => stage(editGrant(saved, draft, target, null))}
        />
        {picker === role && !saving && (
          <AgentAccessPicker
            access={access}
            projects={projectOptions.data?.projects}
            teamId={teamId}
            role={role}
            draft={draft}
            copy={copy}
            ownerId={ownerId}
            members={members}
            previous={navigationMessages[locale].previous}
            onPick={(target, stored) => {
              let baseline = saved
              let current = draft
              if (stored) {
                const page = {
                  items: [stored],
                  next_cursor: { [stored.role]: saved[stored.role].cursor },
                }
                baseline = appendGrants(saved, stored.role, page, ownerId)
                current = appendGrants(draft, stored.role, page, ownerId)
                commit(baseline)
              }
              const next = editGrant(baseline, current, target, role)
              navigate(Math.floor(next[role].entries.indexOf(target) / pageSize))
              stage(next, null, baseline)
            }}
            onClose={() => setPicker(null)}
          />
        )}
      </>
    )
  }

  return (
    <div data-testid="agent-access-panel" className={styles.panel} aria-busy={saving}>
      <AccessSection title={copy.admin}>
        <p className={styles.hint}>{copy.adminHint}</p>
        <div className={styles.row} data-testid="agent-access-owner">
          <GrantIdentity
            target={{
              entity_type: 'user',
              entity_id: String(ownerId),
              display_name: ownerLabel,
            }}
            copy={copy}
            detail={copy.owner}
          />
        </div>
      </AccessSection>
      <AccessSection title={copy.Maintainer}>
        <div className={styles.line}>
          <p className={styles.hint}>{copy.maintainerHint}</p>
          {addButton('Maintainer')}
        </div>
        {recipients('Maintainer')}
      </AccessSection>
      <AccessSection title={copy.scope}>
        {invitedProject && (
          <p
            className="pb-3 break-words text-sm text-text-secondary"
            data-testid="agent-access-invited-project"
          >
            {copy.joined.replace('{project}', () => invitedProject.name)}{' '}
            {projectSelected
              ? status === 'saved'
                ? copy.savedProject
                : copy.configureProject
              : copy.addProject}
          </p>
        )}
        <div className={styles.line}>
          <SegmentedControl<'private' | 'selected' | 'unknown'>
            label={copy.scope}
            value={
              draft.selected === undefined ? 'unknown' : draft.selected ? 'selected' : 'private'
            }
            options={[
              {
                value: 'private',
                label: privateLabel,
                testId: 'agent-access-private',
              },
              {
                value: 'selected',
                label: copy.selected,
                testId: 'agent-access-selected',
              },
            ]}
            disabled={saving}
            className={styles.segments}
            onChange={value => {
              const selected = value === 'selected'
              stage(
                { ...draft, selected },
                selected && !draft.Developer.entries.size ? 'Developer' : null
              )
            }}
          />
          {draft.selected !== false && addButton('Developer')}
        </div>
        <p className={styles.hint}>
          {draft.selected === false
            ? privateHint
            : draft.selected && !hasRecipients
              ? copy.emptySelected.replace('{scope}', privateLabel)
              : copy.selectedHint}
        </p>
        {draft.selected !== false && recipients('Developer')}
      </AccessSection>
      {teamId && access.agreements && options.data && onPolicyDirty && onPolicySaving ? (
        <InvitationPolicy
          api={access.agreements}
          team={teamId}
          zh={locale === 'zh-CN'}
          choices={options.data}
          onDirty={onPolicyDirty}
          onSaving={onPolicySaving}
        />
      ) : null}
      <div className={styles.note}>
        {draft.selected === false &&
          (saved.Developer.entries.size > 0 || !!saved.Developer.cursor) && (
            <p className="font-medium text-text-primary">{copy.clearHint}</p>
          )}
        {picker === 'Developer' && projects && projectOptions.status === 'error' && (
          <div role="alert">
            {copy.projectError}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="agent-access-retry-projects"
              onClick={projects.reload}
            >
              {copy.retry}
            </Button>
          </div>
        )}
        {needCatalog && catalog && options.status === 'error' && (
          <div role="alert">
            {copy.resourceError}
            <Button
              type="button"
              variant="ghost"
              size="sm"
              data-testid="agent-access-retry-options"
              onClick={catalog.reload}
            >
              {copy.retry}
            </Button>
          </div>
        )}
        <p>{copy.rules}</p>
        {teamId === undefined && <p className="font-medium text-text-primary">{copy.createHint}</p>}
      </div>
      {teamId !== undefined && (
        <div className={styles.actions}>
          {status === 'error' && (
            <p role="alert" className="text-destructive">
              {copy.failedAccess}
            </p>
          )}
          {status === 'saved' && (
            <p role="status" className="text-text-secondary">
              {copy.savedAccess}
            </p>
          )}
          <Button
            type="button"
            variant="ghost"
            data-testid="agent-access-cancel"
            disabled={saving || (!local && !picker)}
            onClick={() => stage(saved)}
          >
            {copy.cancel}
          </Button>
          <Button
            type="button"
            variant="primary"
            data-testid="agent-access-save"
            disabled={!dirty || saving}
            onClick={save}
          >
            {status === 'saving' ? (
              <LoaderCircle aria-hidden="true" className="animate-spin" />
            ) : (
              <Check aria-hidden="true" />
            )}
            {status === 'saving' ? copy.savingAccess : copy.saveAccess}
          </Button>
        </div>
      )}
    </div>
  )
}
