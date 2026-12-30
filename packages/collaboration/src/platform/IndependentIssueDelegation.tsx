// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { memo, useCallback, useMemo, useRef, useState, type ReactNode } from 'react'
import {
  Bot,
  ChevronDown,
  Info,
  LockKeyhole,
  Settings2,
  UserRound,
  UserRoundPlus,
  X,
} from 'lucide-react'
import { CollapsiblePanel, CollapsibleRoot, CollapsibleTrigger } from '../controls/Collapsible'
import { DialogForm } from '../controls/DialogForm'
import { Popover, PopoverContent, PopoverTrigger } from '../controls/Popover'
import { TextField } from '../controls/TextField'
import { Tooltip } from '../controls/Tooltip'
import { Button } from '../markdown/Button'
import type { CollaborationProject } from '../types'
import type { IndependentIssueDialogProps } from './IndependentIssueDialog'
import {
  issueAssigneeKey,
  type IndependentIssueDraft,
  type IssueDraftState,
} from './independentIssueDraft'
import { IssueParticipantPicker } from './IssueParticipantPicker'
import { participantLabel, type IssueParticipant } from './issueParticipants'
import {
  identifyParticipants,
  createIssueDirectory,
  type IssueResourceCandidate,
} from './issueParticipantDirectory'
import type { IssueDelegationMessages } from './issueDelegationMessages'
import { usePersonalIssueTranslation } from './personalIssueMessages'
import { usePanelData } from './usePanelData'
import styles from './IndependentIssueDelegation.module.css'

type DelegationProps = Pick<
  IndependentIssueDialogProps,
  'api' | 'collaborationApi' | 'userId' | 'renderExecutionSettings'
> & {
  model: IndependentIssueDraft
  snapshot: IssueDraftState
  messages: IssueDelegationMessages
  project?: CollaborationProject
  projectPicker: ReactNode
  projectUnavailable: boolean
  closeButton: ReactNode
  embedded?: boolean
  draftAction?: ReactNode
  onStash?(): void
  attachments: ReactNode
  options: ReactNode
  description: ReactNode
  visibility: string
  busy: boolean
  canSave: boolean
  onCancel(): void
  onSave(projectStatus?: string): void
}

type PeopleProps = Pick<
  DelegationProps,
  'api' | 'collaborationApi' | 'userId' | 'model' | 'project' | 'busy' | 'messages'
> & {
  people: IssueParticipant[]
  assigneeKey: string
  resources: ReturnType<typeof createIssueDirectory>
  resolvingProject: boolean
}

function delegateName(
  person: IssueParticipant,
  people: IssueParticipant[],
  userId: number,
  t: ReturnType<typeof usePersonalIssueTranslation>
) {
  return participantLabel(person, people, {
    id: userId,
    name: t('personalHome.me'),
  })
}

function DelegationPicker({
  context,
  mode,
  label,
  children,
}: {
  context: PeopleProps
  mode: 'assign' | 'invite' | 'manage'
  label: string
  children: ReactNode
}) {
  const [open, setOpen] = useState(false)
  const trigger = useRef<HTMLButtonElement>(null)
  const {
    api,
    collaborationApi,
    project,
    userId,
    busy,
    people,
    assigneeKey,
    model,
    resources,
    resolvingProject,
    messages,
  } = context
  const assign = mode === 'assign'
  const testId = assign ? 'independent-issue-assignee' : 'independent-issue-add-collaborator'
  const choose = (person: IssueParticipant | null) => {
    model.delegateTo(person)
    setOpen(false)
  }
  return (
    <Popover modal open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Button
            ref={trigger}
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            showTooltip={false}
          />
        }
        data-testid={testId}
        aria-label={label}
        className={
          assign
            ? 'min-w-0 max-w-full gap-1.5 px-2 aria-expanded:bg-muted'
            : 'gap-1.5 px-2 font-normal text-text-secondary hover:text-text-primary aria-expanded:bg-muted'
        }
      >
        {children}
      </PopoverTrigger>
      <PopoverContent
        align="start"
        initialFocus="input"
        finalFocus={() => trigger.current}
        aria-label={label}
        data-testid={`${testId}-menu`}
        className="w-[min(21rem,calc(100vw-1rem))] max-h-[var(--available-height)] overflow-y-auto p-2"
      >
        <IssueParticipantPicker
          mode={mode}
          initialTab={assign && collaborationApi ? 'agent' : 'human'}
          api={api}
          collaborationApi={collaborationApi}
          project={project}
          resolvingProject={resolvingProject}
          userId={userId}
          ownerId={userId}
          disabled={busy}
          selected={people}
          onChange={model.setPeople}
          assigneeKey={assigneeKey}
          onAssign={choose}
          directory={resources}
        />
        {assign && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="mt-1 w-full font-normal text-text-secondary"
            data-testid="independent-issue-unassign"
            onClick={() => choose(null)}
          >
            {messages.noOwner}
          </Button>
        )}
      </PopoverContent>
    </Popover>
  )
}

const DelegationCrew = memo(function DelegationCrew({
  people,
  assigneeKey,
  model,
  userId,
  messages,
  assignee,
}: Pick<PeopleProps, 'people' | 'assigneeKey' | 'model' | 'userId' | 'messages'> & {
  assignee?: IssueResourceCandidate
}) {
  const t = usePersonalIssueTranslation()
  const extra = useMemo(() => {
    const identify = identifyParticipants(people)
    return people
      .filter(person => person.key !== assigneeKey && person.key !== `human:${userId}`)
      .map(identify)
  }, [people, assigneeKey, userId])
  const group = assignee?.group
  if (!group && !extra.length) return null
  return (
    <section
      className="grid min-w-0 gap-2 border-t border-border py-3 text-sm"
      data-testid="independent-issue-delegation-crew"
    >
      {group && (
        <div className="grid min-w-0 gap-1.5">
          <span className="text-text-secondary">{messages.contributors}</span>
          {[
            group.leader,
            ...group.members.filter(
              member => member.kind !== group.leader.kind || member.id !== group.leader.id
            ),
          ].map(member => {
            const lead = member === group.leader
            const Icon = member.kind === 'agent' ? Bot : UserRound
            const name = member.name || `#${member.id}`
            return (
              <span
                key={`${member.kind}:${member.id}`}
                className={
                  lead
                    ? 'inline-flex min-w-0 items-center gap-2 font-medium'
                    : 'ml-2 inline-flex min-w-0 items-center gap-2 border-l border-border py-1 pl-4'
                }
              >
                <Icon aria-hidden="true" className="size-4 shrink-0" />
                <span className="min-w-0 break-words">
                  {[lead ? t('issue_creation.team_lead', { name }) : name, member.responsibility]
                    .filter(Boolean)
                    .join(' · ')}
                </span>
              </span>
            )
          })}
        </div>
      )}
      {extra.length > 0 && (
        <div className="flex min-w-0 flex-wrap items-center gap-2">
          <span className="text-text-secondary">{messages.collaborators}</span>
          {extra.map(person => {
            const name = delegateName(person, [], userId, t)
            return (
              <Button
                key={person.key}
                variant="outline"
                type="button"
                size="sm"
                data-testid={`independent-issue-remove-collaborator-${person.key}`}
                aria-label={t('independentIssues.removePerson', { name })}
                className="max-w-full px-2 font-normal"
                onClick={() => model.setPeople(people.filter(item => item.key !== person.key))}
              >
                <span className="truncate">{name}</span>
                <X aria-hidden="true" />
              </Button>
            )
          })}
        </div>
      )}
    </section>
  )
})

export function IndependentIssueDelegation({
  api,
  collaborationApi,
  userId,
  model,
  snapshot,
  messages,
  project,
  projectPicker,
  projectUnavailable,
  closeButton,
  embedded,
  draftAction,
  onStash,
  attachments,
  options,
  description,
  visibility,
  busy,
  canSave,
  onCancel,
  onSave,
  renderExecutionSettings,
}: DelegationProps) {
  const t = usePersonalIssueTranslation()
  const { draft, people, projectId, projectStatus } = snapshot
  const assigneeKey = issueAssigneeKey(draft)
  const resource = draft.assignee_resource
  const kind = resource?.kind
  const groupId = resource?.kind === 'group' ? resource.id : undefined
  const resources = useMemo(
    () => createIssueDirectory(collaborationApi, userId, project),
    [collaborationApi, userId, project]
  )
  const loadCandidates = useCallback(
    () => resources.list(kind!, groupId),
    [resources, kind, groupId]
  )
  const resolving = Boolean(projectId && !project)
  const directory = usePanelData(loadCandidates, Boolean(kind && !resolving))
  const eligible = resolving ? undefined : directory.data
  const assignee: IssueResourceCandidate | undefined = useMemo(
    () =>
      resource ? eligible?.get(assigneeKey) : people.find(person => person.key === assigneeKey),
    [resource, eligible, assigneeKey, people]
  )
  const checking = Boolean(resource && (directory.loading || (resolving && !projectUnavailable)))
  const invalid = Boolean(resource && !checking && (!assignee || directory.error !== undefined))
  const self = assigneeKey === `human:${userId}`
  const personal = self || !assigneeKey
  const who = useMemo(() => {
    if (checking) return t('issue_creation.participants_loading')
    if (invalid) return messages.replace
    if (!assignee) return t('independentIssues.unassigned')
    return delegateName(assignee, people, userId, t)
  }, [assignee, checking, invalid, messages.replace, people, t, userId])
  const heading = personal ? t('independentIssues.assignee') : messages.delegateTo
  const Icon = resource && assignee?.group?.leader.kind !== 'human' ? Bot : UserRound
  const selected = useMemo(
    () =>
      !resource
        ? people
        : people.flatMap(person =>
            person.key !== assigneeKey ? [person] : assignee ? [assignee] : []
          ),
    [people, resource, assigneeKey, assignee]
  )
  const context: PeopleProps = {
    api,
    collaborationApi,
    userId,
    model,
    project,
    busy,
    messages,
    people: selected,
    assigneeKey,
    resources,
    resolvingProject: resolving,
  }
  const [more, setMore] = useState(false)
  const input = useRef<HTMLInputElement>(null)
  const example =
    !checking && !invalid && assignee?.example && assignee.example.length <= 255
      ? assignee.example.replace(/\r\n?|\n/g, ' ')
      : undefined
  const statuses = project?.board_config?.statuses
  const statusById = useMemo(
    () => new Map(statuses?.map(status => [status.id, status])),
    [statuses]
  )
  const summary =
    !more &&
    [
      draft.priority !== 'medium' && t(`independentIssues.${draft.priority}`),
      draft.due_at,
      projectStatus && statusById.get(projectStatus)?.name,
      !project && draft.status !== 'pending' && t(`independentIssues.${draft.status}`),
    ]
      .filter(Boolean)
      .join(' · ')
  const ready = canSave && !checking && !invalid && !resolving
  const pending = statusById.get('pending')
  const showLater = pending && (projectStatus || statuses?.[0]?.id) !== pending.id
  const runtime = useMemo(() => {
    if (!resource || !assignee || invalid || checking) return null
    const leader = assignee.group?.leader
    const teamId =
      resource.kind === 'agent' ? resource.id : leader?.kind === 'agent' ? Number(leader.id) : null
    if (!projectId && !teamId) return null
    return renderExecutionSettings?.(
      projectId,
      busy,
      { ...resource, name: assignee.name, team_id: teamId },
      assignee.fixedRouting
    )
  }, [resource, assignee, invalid, checking, renderExecutionSettings, projectId, busy])
  return (
    <DialogForm
      data-embedded={embedded || undefined}
      className={`${styles.form} mx-auto flex min-h-0 w-full min-w-0 flex-col overflow-hidden`}
      data-testid="independent-issue-delegation"
      onSubmit={event => {
        event.preventDefault()
        if (ready) onSave()
      }}
    >
      <header
        className={
          embedded
            ? 'flex shrink-0 flex-wrap items-center gap-2 px-4 pt-4'
            : 'flex shrink-0 items-center gap-2 px-3 pt-3 md:px-4'
        }
      >
        <h2
          id="independent-issue-dialog-title"
          className={embedded ? 'min-w-0 flex-1 px-1 text-heading-lg font-semibold' : 'sr-only'}
        >
          {t('independentIssues.create')}
        </h2>
        {embedded && closeButton}
        <TextField
          ref={input}
          type="text"
          appearance="plain"
          data-testid="independent-issue-title"
          aria-label={t('independentIssues.title')}
          placeholder={
            embedded
              ? t('independentIssues.title')
              : example
                ? messages.examplePrompt(example)
                : t('issue_creation.title_placeholder')
          }
          required
          disabled={busy}
          maxLength={255}
          value={draft.title}
          onChange={event => model.setField('title', event.target.value)}
          className={`${styles.title} min-w-0 rounded-md px-1 hover:bg-muted/40 md:min-h-10 ${embedded ? 'w-full basis-full border border-border px-3' : 'flex-1'}`}
        />
        {example && !draft.title.trim() && (
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            className="shrink-0 text-text-link hover:underline"
            data-testid="independent-issue-use-example"
            onClick={() => {
              model.setField('title', example)
              input.current?.focus()
            }}
          >
            {messages.useExample}
          </Button>
        )}
        {!embedded && closeButton}
      </header>
      <div
        data-testid="independent-issue-editor-scroll"
        className="min-h-0 overflow-y-auto px-4 py-1 md:px-5 [container-type:inline-size]"
      >
        <fieldset disabled={busy} className="min-w-0">
          {draftAction}
          <div
            className={`-mx-2 mb-3 flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 text-sm ${embedded ? '' : 'justify-between'}`}
          >
            <DelegationPicker context={context} mode="assign" label={`${heading} · ${who}`}>
              <Icon aria-hidden="true" className="text-text-secondary" />
              <span className="shrink-0 font-normal text-text-secondary">{heading}</span>
              <span className="truncate">{who}</span>
              <ChevronDown aria-hidden="true" className="text-text-secondary" />
            </DelegationPicker>
            {projectPicker}
          </div>
          {description}
          <CollapsibleRoot open={more} onOpenChange={setMore}>
            <div className="-ml-2 mb-3 mt-2 flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-sm">
              {!checking && !invalid && (
                <DelegationPicker
                  context={context}
                  mode={personal ? 'manage' : 'invite'}
                  label={messages.addPeople}
                >
                  <UserRoundPlus aria-hidden="true" />
                  {messages.addPeople}
                </DelegationPicker>
              )}
              <CollapsibleTrigger
                data-testid="independent-issue-options"
                className="w-auto gap-1.5 rounded-lg px-2 text-text-secondary hover:bg-muted hover:text-text-primary aria-expanded:bg-muted [&>.collapsible-chevron]:order-last [&>.collapsible-chevron]:rotate-90 [&[data-open]>.collapsible-chevron]:-rotate-90"
              >
                <Settings2 className="size-4" aria-hidden="true" />
                {t('taskIssueShare.issueOptions')}
              </CollapsibleTrigger>
              {attachments}
              {summary && (
                <span className="ml-auto min-w-0 break-words text-text-secondary">{summary}</span>
              )}
            </div>
            <CollapsiblePanel data-testid="independent-issue-options-panel">
              <div className="grid min-w-0 gap-3 border-t border-border py-3">{options}</div>
            </CollapsiblePanel>
          </CollapsibleRoot>
          {checking && renderExecutionSettings && (
            <p role="status" className="pt-3 text-sm text-text-secondary">
              {projectId ? messages.projectRuntimeLoading : messages.runtimeLoading}
            </p>
          )}
          {runtime && (
            <div
              key={`${assigneeKey}:${projectId}`}
              data-testid="independent-issue-delegation-runtime"
              className="flex min-w-0 flex-wrap items-center gap-x-5 gap-y-2 border-t border-border py-3 text-sm"
            >
              {runtime}
              <p className="w-full text-xs text-text-secondary">
                {projectId
                  ? t('issue_creation.project_device_settings_hint')
                  : messages.runtimeHint}
              </p>
            </div>
          )}
          <DelegationCrew
            people={selected}
            assigneeKey={assigneeKey}
            model={model}
            userId={userId}
            messages={messages}
            assignee={assignee}
          />
          {(invalid || projectUnavailable) && (
            <div
              className="flex min-w-0 flex-wrap items-center gap-2 rounded-lg bg-muted px-3 py-2 text-sm"
              role="alert"
              data-testid="independent-issue-delegation-warning"
            >
              <Info className="size-4 shrink-0 text-text-secondary" aria-hidden="true" />
              <span className="min-w-0 flex-1">
                {projectUnavailable
                  ? messages.projectUnavailable
                  : directory.error !== undefined
                    ? t('issue_creation.participants_load_failed')
                    : project
                      ? messages.projectDenied
                      : messages.inaccessible}
              </span>
              {directory.error !== undefined && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="independent-issue-assignee-retry"
                  onClick={() => {
                    resources.clear()
                    void directory.refresh()
                  }}
                >
                  {t('independentIssues.retry')}
                </Button>
              )}
              {projectId && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  data-testid="independent-issue-make-independent"
                  onClick={() => model.setProjectId('')}
                >
                  {messages.independent}
                </Button>
              )}
            </div>
          )}
        </fieldset>
      </div>
      <footer
        data-testid="independent-issue-editor-actions"
        className="mx-4 flex shrink-0 flex-wrap items-center gap-2 border-t border-border py-3 md:mx-5"
      >
        <span
          role="status"
          data-testid="task-issue-share-visibility"
          className="flex min-w-0 items-center gap-1.5 text-xs text-text-secondary"
        >
          <LockKeyhole aria-hidden="true" className="size-3.5 shrink-0" />
          {visibility}
        </span>
        <div className="ml-auto flex max-w-full flex-wrap justify-end gap-1 md:gap-2">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            disabled={busy}
            data-testid="independent-issue-editor-cancel"
            onClick={onCancel}
          >
            {t('independentIssues.cancel')}
          </Button>
          {onStash && (
            <Tooltip label={messages.draftHint}>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                disabled={busy || !draft.title.trim()}
                data-testid="independent-issue-save-draft"
                onClick={onStash}
              >
                {messages.saveDraft}
              </Button>
            </Tooltip>
          )}
          {showLater && (
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={!ready}
              data-testid="independent-issue-pending"
              onClick={() => onSave(pending.id)}
            >
              {messages.later}
            </Button>
          )}
          <Button
            type="submit"
            variant="primary"
            size="sm"
            disabled={!ready}
            className="min-w-[5.9em]"
            data-testid="independent-issue-save"
          >
            {busy
              ? t('independentIssues.saving')
              : personal
                ? t('issue_creation.create_issue')
                : messages.delegate}
          </Button>
        </div>
      </footer>
    </DialogForm>
  )
}
