import { IconButton } from '../controls/IconButton'
import { Popover, PopoverContent, PopoverTrigger } from '../controls/Popover'
import { SelectContent, SelectItem, SelectRoot, SelectTrigger } from '../controls/SelectParts'
import { normalizeSelectValue } from '../controls/selectValue'
import { TextField as ControlInput } from '../controls/TextField'
import { Button as ControlButton } from '../markdown/Button'
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useState, useMemo, useRef, useContext } from 'react'
import { ActionMenu, type ActionMenuItem } from '../controls/ActionMenu'
import { ProjectAgentPageContext } from '../platform/ProjectAgentPages'
import { canDelegateIssueInProject } from '../permissions'
import { useFocusRequest } from '../dom-events'
import { ListPagination } from '../controls/ListPagination'
import { Plus, RotateCcw } from 'lucide-react'

import { MemberSearchPicker } from '../controls/MemberSearchPicker'
import { projectSettingsContentClassName } from './ProjectSettingsPage'
import type {
  ProjectManageHost,
  ProjectManageMember,
  ProjectManageProject,
  ProjectManageRole,
  ProjectManageUser,
} from './types'
import type { useProjectMembers } from './useProjectMembers'
import { Tooltip } from '../controls/Tooltip'

const grid = 'collaboration-project-member-grid'
const roles = ['Maintainer', 'Developer', 'Viewer'] as const

function roleLabel(role: ProjectManageRole, host: ProjectManageHost) {
  const labels = {
    Owner: ['todo.permission_owner', '所有者'],
    Maintainer: ['todo.permission_admin', '管理员'],
    Developer: ['todo.permission_member', '成员'],
    Viewer: ['todo.permission_viewer', '只读成员'],
  } as const
  return host.translate(labels[role][0], labels[role][1])
}

function inheritedSource(
  member: ProjectManageMember,
  project: ProjectManageProject,
  host: ProjectManageHost
) {
  const workspace = project.workspace_context
  return workspace && workspace.id === member.inherited_from_workspace_id
    ? host.translate('todo.project_member_inherited_named', '继承自 {{space}}', {
        space: workspace.name,
      })
    : host.translate('todo.project_member_inherited_parent', '继承自父分组')
}

export function ProjectMembersSection<
  Member extends ProjectManageMember,
  User extends ProjectManageUser,
>({
  project,
  host,
  controller,
  inRoster = false,
  canManage,
  membershipModeBusy,
  onMembershipModeChange,
  className,
}: {
  project: ProjectManageProject
  host: ProjectManageHost
  controller: ReturnType<typeof useProjectMembers<ProjectManageProject, Member, User>>
  inRoster?: boolean
  canManage: boolean
  membershipModeBusy: boolean
  onMembershipModeChange(mode: 'inherit' | 'restricted'): void
  className?: string
}) {
  const { LockKeyhole, Trash2 } = host.icons
  const {
    memberPanelRef,
    memberSearchError,
    members,
    loading,
    loadError,
    retryLoad,
    membersOpen,
    setMembersOpen,
    memberComposerRef,
    memberQuery,
    setMemberQuery,
    memberSearchInputRef,
    memberResults,
    memberRole,
    setMemberRole,
    savingUserId,
    addMember,
    removeMember,
    updateMember,
    updateMemberCapability,
  } = controller
  const pageHost = useContext(ProjectAgentPageContext)
  const delegate =
    inRoster &&
    project.project_store !== 'local' &&
    canDelegateIssueInProject(project) &&
    pageHost?.host.currentUser?.id
      ? pageHost.host.delegateIssue
      : undefined
  const table = useRef<HTMLDivElement>(null)
  const [focus, setFocus] = useState<{ selector: string }>()
  useFocusRequest(table, focus, {
    enabled: !!focus,
    animationFrame: true,
    selector: focus?.selector,
  })
  const busy = savingUserId !== null
  const inherited = useMemo(() => members.some(member => member.inherited_role), [members])
  const [pageIndex, setPage] = useState(0)
  const size = 50
  const pages = Math.ceil(members.length / size)
  const page = Math.min(pageIndex, Math.max(0, pages - 1))
  const modeHint =
    project.membership_mode === 'restricted'
      ? host.translate(
          'todo.project_membership_restricted_hint',
          '仅分组管理员自动加入，其他成员需直接邀请。'
        )
      : host.translate(
          'todo.project_membership_inherit_hint',
          '分组成员自动获得项目访问权限，分组管理员始终可管理项目。'
        )

  return (
    <section ref={memberPanelRef} className={className} data-testid="cloud-project-members-panel">
      <div className={projectSettingsContentClassName}>
        <header className="flex flex-wrap items-center justify-between gap-3">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h2
                className={
                  inRoster
                    ? 'text-base font-medium text-text-primary'
                    : 'heading-base text-text-primary'
                }
              >
                {inRoster
                  ? host.translate('todo.project_people', '人员')
                  : host.translate('todo.project_members', '项目成员')}
              </h2>
              {!loading && !loadError && (
                <span
                  className="rounded-md bg-muted px-2 py-0.5 text-xs text-text-secondary"
                  data-testid="cloud-project-member-count"
                >
                  {members.length}
                </span>
              )}
            </div>
            {!inRoster && (
              <p className="mt-1 text-sm text-text-muted">
                {host.translate('todo.project_members_intro', '管理项目访问权限与成员职责。')}
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-2">
            {project.membership_mode !== undefined && (
              <Tooltip label={modeHint ?? ''} onlyWhenTruncated="not-full">
                <div className="min-w-0">
                  <div className="sr-only">
                    <label
                      htmlFor="cloud-project-membership-mode"
                      className="text-sm font-medium text-text-primary"
                    >
                      {host.translate('todo.project_membership_mode', '项目成员模式')}
                    </label>
                    <p
                      className="mt-1 text-xs leading-relaxed text-text-muted"
                      id="cloud-project-membership-hint"
                      data-testid="cloud-project-membership-hint"
                    >
                      {modeHint}
                    </p>
                  </div>
                  <SelectRoot
                    value={normalizeSelectValue(project.membership_mode)}
                    disabled={membershipModeBusy || !canManage}
                    onValueChange={selectedValue => {
                      if (selectedValue !== null)
                        return onMembershipModeChange(selectedValue as 'inherit' | 'restricted')
                    }}
                  >
                    <SelectTrigger
                      density="compact"
                      id="cloud-project-membership-mode"
                      data-testid="cloud-project-membership-mode"
                      aria-describedby="cloud-project-membership-hint"
                      className="w-full shrink-0 border-transparent bg-transparent disabled:opacity-60 md:w-auto keyboard:focus-visible:ring-offset-2"
                    />
                    <SelectContent>
                      <SelectItem value="inherit">
                        {host.translate('todo.project_membership_inherit', '继承分组成员')}
                      </SelectItem>
                      <SelectItem value="restricted">
                        {host.translate('todo.project_membership_restricted_short', '仅邀请成员')}
                      </SelectItem>
                    </SelectContent>
                  </SelectRoot>
                </div>
              </Tooltip>
            )}

            {canManage && (
              <div className="relative shrink-0" ref={memberComposerRef}>
                <Popover
                  open={membersOpen}
                  onOpenChange={(open, details) => {
                    if (!open) {
                      const describeFocus = (target: EventTarget | null | undefined) =>
                        target instanceof Element
                          ? {
                              tag: target.tagName,
                              testId: target.getAttribute('data-testid'),
                              insidePicker: Boolean(
                                target.closest('[data-testid="cloud-project-member-picker"]')
                              ),
                            }
                          : null
                      const event = details.event
                      console.debug(
                        '[project-members] picker closed',
                        details.reason,
                        JSON.stringify({
                          event: event?.type,
                          target: describeFocus(event?.target),
                          previous: describeFocus(
                            event instanceof FocusEvent ? event.relatedTarget : null
                          ),
                          active: describeFocus(
                            memberComposerRef.current?.ownerDocument.activeElement
                          ),
                        })
                      )
                    }
                    setMembersOpen(open)
                  }}
                >
                  <PopoverTrigger
                    render={
                      <ControlButton
                        variant={inRoster ? 'outline' : 'primary'}
                        size="sm"
                        type="button"
                        data-testid="cloud-project-members-toggle"
                        aria-expanded={membersOpen}
                        aria-controls="cloud-project-member-picker"
                        className="gap-1"
                      />
                    }
                  >
                    <Plus aria-hidden="true" />
                    {inRoster
                      ? host.translate('todo.invite_project_member', '邀请成员')
                      : host.translate('todo.add_project_member', '添加成员')}
                  </PopoverTrigger>
                  {membersOpen && (
                    <PopoverContent
                      data-testid="cloud-project-member-picker"
                      initialFocus={() => memberSearchInputRef.current}
                    >
                      <MemberSearchPicker
                        error={memberSearchError}
                        query={memberQuery}
                        onQueryChange={setMemberQuery}
                        users={memberResults}
                        onSelect={user => void addMember(user)}
                        placeholder={host.translate(
                          'todo.member_search_placeholder',
                          '搜索用户名或邮箱'
                        )}
                        emptyLabel={host.translate('todo.no_search_members', '没有匹配的成员')}
                        addLabel={host.translate('common.add', '添加')}
                        addingLabel={host.translate('todo.adding', '添加中…')}
                        inputTestId="cloud-member-search"
                        resultTestId={id => 'cloud-member-result-' + id}
                        inputRef={memberSearchInputRef}
                        savingUserId={savingUserId}
                      >
                        <label className="mt-3 flex items-center justify-between gap-2 text-sm text-text-secondary">
                          <span>{host.translate('todo.member_role', '加入角色')}</span>
                          <SelectRoot
                            value={normalizeSelectValue(memberRole)}
                            onValueChange={selectedValue => {
                              if (selectedValue !== null)
                                return setMemberRole(selectedValue as typeof memberRole)
                            }}
                          >
                            <SelectTrigger
                              density="compact"
                              data-testid="cloud-member-role"
                              className="keyboard:focus-visible:ring-offset-2"
                            />
                            <SelectContent>
                              {roles.map(role => (
                                <SelectItem key={role} value={String(role)}>
                                  {roleLabel(role, host)}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </SelectRoot>
                        </label>
                      </MemberSearchPicker>
                    </PopoverContent>
                  )}
                </Popover>
              </div>
            )}
          </div>
        </header>

        <div
          className="collaboration-project-members-table mt-4"
          ref={table}
          role="table"
          aria-label={host.translate('todo.project_members', '项目成员')}
          data-testid="cloud-project-members-table"
        >
          <div
            role="row"
            className={`${grid} collaboration-project-member-heading border-b border-border px-2 pb-2 text-xs text-text-muted`}
          >
            <span role="columnheader">{host.translate('todo.project_member', '成员')}</span>
            <span role="columnheader" data-testid="cloud-project-member-capability-heading">
              {host.translate('todo.project_member_capability', '职责与能力')}
            </span>
            <span role="columnheader">{host.translate('todo.project_roster_source', '来源')}</span>
            <span role="columnheader">{host.translate('todo.project_roster_role', '角色')}</span>
            <span role="columnheader" className="sr-only">
              {host.translate('todo.project_member_actions', '成员操作')}
            </span>
          </div>
          <div role="rowgroup" className="divide-y divide-border/70">
            {members.slice(page * size, (page + 1) * size).map(member => {
              const inheritedOnly = Boolean(member.inherited_role && !member.direct_role)
              const inheritedAdminOnly = inheritedOnly && member.inherited_role === 'Maintainer'
              const roleReadOnly = member.role === 'Owner' || inheritedAdminOnly || !canManage
              const removeLabel = member.inherited_role
                ? host.translate('todo.reset_member_role', '恢复 {{name}} 的分组角色', {
                    name: member.user_name,
                  })
                : host.translate('todo.remove_member', '移除 {{name}}', {
                    name: member.user_name,
                  })
              const actions: ActionMenuItem[] = []
              if (delegate) {
                const id = member.user_id
                if (canManage)
                  actions.push({
                    label: host.translate('todo.project_edit_responsibilities', '编辑职责'),
                    testId: 'cloud-project-member-edit-' + id,
                    onSelect: () =>
                      setFocus({
                        selector: '[data-testid="cloud-project-member-capability-' + id + '"]',
                      }),
                  })
                actions.push({
                  label: host.translate('todo.project_delegate_issue', '委托事项'),
                  testId: 'cloud-project-member-delegate-' + id,
                  onSelect: () =>
                    delegate({ kind: 'human', id, name: member.user_name }, project.id),
                })
                if (!roleReadOnly && !inheritedOnly)
                  actions.push({
                    testId: 'cloud-project-member-remove-' + id,
                    danger: !member.inherited_role,
                    label: removeLabel,
                    onSelect: () => void removeMember(member),
                  })
              }
              return (
                <div
                  key={member.user_id}
                  role="row"
                  data-testid={`cloud-project-member-${member.user_id}`}
                  className={`${grid} items-center px-2 py-3 transition-colors hover:bg-muted/20`}
                >
                  <div role="rowheader" className="flex min-w-0 items-center gap-3">
                    <span
                      aria-hidden="true"
                      className="flex h-8 w-8 shrink-0 items-center justify-center rounded-full border border-border bg-muted text-xs font-medium text-text-secondary"
                    >
                      {member.user_name.slice(0, 1).toUpperCase()}
                    </span>
                    <div className="min-w-0">
                      <span className="block truncate text-sm font-medium text-text-primary">
                        {member.user_name}
                      </span>
                      {member.email && (
                        <Tooltip label={member.email ?? ''} onlyWhenTruncated="not-full">
                          <span className="mt-0.5 block truncate text-xs text-text-muted">
                            {member.email}
                          </span>
                        </Tooltip>
                      )}
                    </div>
                  </div>
                  <div role="cell" className="min-w-0">
                    <label>
                      <span className="collaboration-project-member-field-label mb-1 block text-xs text-text-secondary">
                        {host.translate('todo.project_member_capability', '职责与能力')}
                      </span>
                      <ControlInput
                        density="compact"
                        key={`${project.id}-${member.direct_role ?? ''}-${member.capability_description ?? ''}`}
                        data-testid={`cloud-project-member-capability-${member.user_id}`}
                        defaultValue={member.capability_description ?? ''}
                        disabled={busy || !canManage}
                        onBlur={event => void updateMemberCapability(member, event.target.value)}
                        className="w-full border-transparent bg-transparent transition-colors placeholder:text-text-tertiary hover:border-border focus:bg-background disabled:cursor-default keyboard:focus-visible:ring-offset-2"
                        placeholder={host.translate(
                          'todo.project_member_capability_placeholder',
                          '例如：前端开发、产品验收'
                        )}
                        aria-label={host.translate(
                          'todo.project_member_capability_label',
                          '{{name}} 的职责与能力',
                          { name: member.user_name }
                        )}
                      />
                    </label>
                  </div>
                  <div role="cell" className="min-w-0">
                    {member.inherited_role && (
                      <Tooltip
                        label={inheritedSource(member, project, host) ?? ''}
                        onlyWhenTruncated="not-full"
                      >
                        <p
                          className="break-words text-xs text-text-muted"
                          data-testid={`cloud-project-member-source-${member.user_id}`}
                        >
                          {inheritedSource(member, project, host)}
                          {' · '}
                          {roleLabel(member.inherited_role, host)}
                        </p>
                      </Tooltip>
                    )}
                    {!member.inherited_role && (
                      <p
                        className="text-xs text-text-muted"
                        data-testid={`cloud-project-member-source-${member.user_id}`}
                      >
                        {member.role === 'Owner'
                          ? project.project_store === 'local'
                            ? host.translate('todo.project_member_owner', '本地项目所有者')
                            : host.translate('todo.project_creator', '项目创建者')
                          : host.translate('todo.project_member_direct', '直接邀请')}
                      </p>
                    )}
                  </div>
                  <div role="cell" className="min-w-0 space-y-1">
                    {roleReadOnly || member.inherited_role ? (
                      <span
                        className="inline-flex items-center gap-1.5 rounded-md bg-muted px-2 py-1 text-xs font-medium text-text-secondary"
                        data-testid={`cloud-project-member-effective-role-${member.user_id}`}
                      >
                        {inheritedAdminOnly && <LockKeyhole className="h-3 w-3" />}
                        {roleLabel(member.role, host)}
                      </span>
                    ) : null}
                    {!roleReadOnly && (
                      <label className="flex flex-col items-start gap-1">
                        {member.inherited_role && (
                          <span className="shrink-0 text-xs text-text-muted">
                            {host.translate('todo.project_member_project_role', '项目角色')}
                          </span>
                        )}
                        <SelectRoot
                          value={normalizeSelectValue(member.direct_role ?? member.role)}
                          disabled={busy}
                          onValueChange={selectedValue => {
                            if (selectedValue !== null)
                              return void updateMember(
                                member,
                                selectedValue as Exclude<ProjectManageRole, 'Owner'>
                              )
                          }}
                        >
                          <SelectTrigger
                            density="compact"
                            data-testid={`cloud-project-member-role-${member.user_id}`}
                            className="w-full min-w-0 disabled:opacity-40 keyboard:focus-visible:ring-offset-2"
                            aria-label={host.translate(
                              'todo.project_member_role_label',
                              '{{name}} 的项目角色',
                              { name: member.user_name }
                            )}
                          />
                          <SelectContent>
                            {roles.map(role => (
                              <SelectItem key={role} value={String(role)}>
                                {roleLabel(role, host)}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </SelectRoot>
                      </label>
                    )}
                  </div>
                  <div role="cell" className="flex justify-end">
                    {delegate ? (
                      <ActionMenu
                        ariaLabel={
                          host.translate('todo.project_member_actions', '成员操作') +
                          ' · ' +
                          member.user_name
                        }
                        testId={'cloud-project-member-actions-' + member.user_id}
                        disabled={busy}
                        placement="bottom-end"
                        density="compact"
                        items={actions}
                      />
                    ) : (
                      !roleReadOnly &&
                      !inheritedOnly &&
                      host.renderTooltip({
                        label: removeLabel,
                        align: 'end',
                        children: (
                          <IconButton
                            type="button"
                            data-testid={`cloud-project-member-remove-${member.user_id}`}
                            disabled={busy}
                            onClick={() => void removeMember(member)}
                            aria-label={removeLabel}
                            tone={member.inherited_role ? 'neutral' : 'danger'}
                          >
                            {member.inherited_role ? (
                              <RotateCcw className="h-4 w-4" />
                            ) : (
                              <Trash2 className="h-4 w-4" />
                            )}
                          </IconButton>
                        ),
                      })
                    )}
                  </div>
                </div>
              )
            })}
          </div>
        </div>
        <ListPagination
          page={page}
          pages={pages}
          testId="cloud-project-members"
          navigation={{
            previous: host.translate('todo.invite_previous', '上一页'),
            next: host.translate('todo.invite_next', '下一页'),
          }}
          openPage={setPage}
        />
        {loadError && (
          <div
            role="alert"
            className="my-4 flex items-center gap-3 text-sm text-destructive"
            data-testid="cloud-project-members-error"
          >
            <span>{loadError}</span>
            <ControlButton
              variant="unstyled"
              type="button"
              className="min-h-11 rounded-md px-3 text-text-primary hover:bg-hover md:min-h-8"
              data-testid="cloud-project-members-retry"
              onClick={retryLoad}
            >
              {host.translate('common.retry', '重试')}
            </ControlButton>
          </div>
        )}
        {loading && (
          <p
            role="status"
            className="py-8 text-center text-sm text-text-muted"
            data-testid="cloud-project-members-loading"
          >
            {host.translate('todo.project_members_loading', '正在加载成员…')}
          </p>
        )}
        {!loading && !loadError && !members.length && (
          <p
            className="py-8 text-center text-sm text-text-muted"
            data-testid="cloud-project-members-empty"
          >
            {host.translate('todo.project_members_empty', '暂无项目成员')}
          </p>
        )}
        {members.length > 0 && (
          <footer className="mt-4 flex flex-col gap-1 text-xs leading-relaxed text-text-muted">
            {inherited && (
              <p data-testid="cloud-project-members-inheritance-note">
                {host.translate(
                  'todo.project_member_inherited_hint',
                  '项目角色可覆盖分组成员或只读成员的继承角色，移除项目角色后恢复继承。分组管理员始终可管理项目。'
                )}
              </p>
            )}
            {canManage && (
              <p>
                {host.translate(
                  'todo.project_member_capability_hint',
                  '职责与能力在离开输入框后自动保存，帮助 AI 选择合适的负责人。'
                )}
              </p>
            )}
          </footer>
        )}
      </div>
    </section>
  )
}
