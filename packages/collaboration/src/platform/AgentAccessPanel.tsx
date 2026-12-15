// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { createAsyncResource, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { Check, ChevronLeft, ChevronRight, LoaderCircle, Plus, X } from 'lucide-react'
import { useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { IconButton } from '../controls/IconButton'
import { SegmentedControl } from '../controls/SegmentedControl'
import { Button } from '../markdown/Button'
import type {
  AgentGrantChange,
  CollaborationAgentAccess,
  SharedWorkspaceApi,
} from '../ports/SharedWorkspaceApi'
import type { CollaborationWorkspace } from '../types'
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
  type GrantRole,
  type GrantTarget,
} from './agentAccessDraft'
import { agentAccessMessages } from './agentAccessMessages'
import { navigationMessages } from './navigationMessages'
import styles from './AgentAccessPanel.module.css'

interface AccessProps {
  teamId?: number
  ownerId: number
  ownerLabel: string
  access: CollaborationAgentAccess
  members: SharedWorkspaceApi['members']
  workspaces: CollaborationWorkspace[]
  locale: keyof typeof agentAccessMessages
  savingAgent?: boolean
  onSavingChange?(saving: boolean): void
  onDirtyChange?(dirty: boolean): void
  onDraftChange?(getChanges: () => AgentGrantChange[], dirty: boolean): void
}

function AccessSection({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className={styles.section}>
      <h3 className="font-semibold text-text-primary">{title}</h3>
      <div className="min-w-0">{children}</div>
    </section>
  )
}

const pageSize = 6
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
      {entries.slice(page * pageSize, (page + 1) * pageSize).map(target => (
        <div key={grantKey(target)} className={styles.row}>
          <GrantIdentity target={target} copy={copy} />
          <IconButton
            type="button"
            aria-label={copy.revoke + ' ' + target.display_name + ' #' + target.entity_id}
            data-testid={'agent-access-remove-' + grantKey(target)}
            disabled={saving}
            onClick={() => onRemove(target)}
          >
            <X aria-hidden="true" />
          </IconButton>
        </div>
      ))}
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

export function AgentAccessPanel(props: AccessProps) {
  const { teamId, access, ownerId, locale } = props
  const copy = agentAccessMessages[locale]
  const resource = useMemo(
    () =>
      createAsyncResource(
        'agent-grants-' + ownerId + '-' + teamId,
        async () =>
          accessDraft(teamId === undefined ? { items: [] } : await access.list(teamId), ownerId),
        { initialData: teamId === undefined ? accessDraft({ items: [] }, ownerId) : undefined }
      ),
    [access, ownerId, teamId]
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
  teamId,
  ownerLabel,
  ownerId,
  access,
  members,
  workspaces,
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
  const [paging, setPaging] = useState<{ role: GrantRole; status: 'pending' | 'failed' }>()
  const [status, setStatus] = useState<Status>('idle')
  const lock = useRef(false)
  const draft = local ?? saved
  const dirty = hasAccessChanges(saved, draft)
  const saving = savingAgent || status === 'saving' || paging?.status === 'pending'
  const maintainers = draft.Maintainer.entries.size || draft.Maintainer.cursor
  const privateLabel = maintainers ? copy.maintainersOnly : copy.private
  const privateHint = maintainers ? copy.maintainersHint : copy.privateHint

  function stage(next: AccessDraft, lookup: GrantRole | null = null, baseline = saved) {
    if (savingAgent || lock.current) return
    setLocal(next === saved ? undefined : next)
    setPicker(lookup)
    setStatus('idle')
    const nextDirty = hasAccessChanges(baseline, next)
    if (teamId === undefined) {
      onDraftChange?.(() => accessChanges(saved, next), nextDirty)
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
      const changes = accessChanges(saved, draft)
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
          onRemove={target => stage(editGrant(draft, target, null))}
        />
        {picker === role && !saving && (
          <AgentAccessPicker
            access={access}
            teamId={teamId}
            role={role}
            draft={draft}
            copy={copy}
            ownerId={ownerId}
            members={members}
            workspaces={workspaces}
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
              const next = editGrant(current, target, role)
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
            target={{ entity_type: 'user', entity_id: String(ownerId), display_name: ownerLabel }}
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
        <div className={styles.line}>
          <SegmentedControl<'private' | 'selected' | 'unknown'>
            label={copy.scope}
            value={
              draft.selected === undefined ? 'unknown' : draft.selected ? 'selected' : 'private'
            }
            options={[
              { value: 'private', label: privateLabel, testId: 'agent-access-private' },
              { value: 'selected', label: copy.selected, testId: 'agent-access-selected' },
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
        <p className={styles.hint}>{draft.selected !== false ? copy.selectedHint : privateHint}</p>
        {draft.selected !== false && recipients('Developer')}
      </AccessSection>
      <div className={styles.note}>
        {draft.selected === false &&
          (saved.Developer.entries.size > 0 || !!saved.Developer.cursor) && (
            <p className="font-medium text-text-primary">{copy.clearHint}</p>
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
