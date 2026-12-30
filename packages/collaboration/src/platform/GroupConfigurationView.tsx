import { useRef, useState, type SyntheticEvent } from 'react'
import { observeChildLayout } from '../dom-events'
import { DialogSurface } from '../controls/DialogSurface'
import { Textarea as ControlTextarea } from '../controls/Textarea'
import { TextField as ControlInput } from '../controls/TextField'
import { Button as ControlButton } from '../markdown/Button'
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { ConfirmationDialog } from '../controls/ConfirmationDialog'
import { DialogForm } from '../controls/DialogForm'
import { GroupTemplateActions } from '../templates/GroupTemplateActions'
import { templateMessages } from '../templates/messages'
import { GroupConfigurationError as ErrorMessage } from './GroupConfigurationFeedback'
import { ProjectLeaderRoster } from './ProjectLeaderRoster'
import { GroupCreationDialog } from './GroupCreationDialog'
import { GroupParticipantsEditor } from './GroupParticipantsEditor'
import { GroupRulesSection } from './GroupRulesSection'
import { GroupSettingsSection } from './GroupSettingsSection'
import { participantKey, stageAssignee } from './agentTeamRoles'
import { PanelFeedback } from './usePanelData'
import type { GroupConfigurationModel } from './WorkspaceResourceConfiguration'

function measureActions(actions: HTMLDivElement | null) {
  if (!actions) return
  const disconnect = observeChildLayout(actions, container => {
    container.style.setProperty('--group-actions-height', `${actions.offsetHeight}px`)
  })
  const container = actions.parentElement
  return () => {
    disconnect?.()
    container?.style.removeProperty('--group-actions-height')
  }
}

export function GroupConfigurationView({ model }: { model: GroupConfigurationModel }) {
  const {
    addCreatedAgent,
    addRequiredEnvironmentTag,
    agentActionBusy,
    agentActions,
    agentCreatorOpen,
    availableGroups,
    canManage,
    candidates,
    collaborationGroupAgentId,
    commands,
    copyAgentOpen,
    copyableAgents,
    detailPresentation,
    dirty,
    displayName,
    draftDescription,
    draftInstructions,
    draftLeader,
    draftMembers,
    draftMembersByKey,
    draftName,
    draftRequiredEnvironmentTags,
    draftStages,
    environmentTagInput,
    error,
    formOpen,
    groupAgentActions,
    groups,
    collectionState,
    loadParticipants,
    locale,
    messages,
    onDetailClose,
    participants,
    participantsPending,
    pendingRemoval,
    persistedMemberName,
    restoreGroupDraft,
    saving,
    selectedGroup,
    selectedGroupId,
    setAgentActionBusy,
    setAgentCreatorOpen,
    setCopyAgentOpen,
    setDraftDescription,
    setDraftLeader,
    setDraftName,
    setDraftRequiredEnvironmentTags,
    setEnvironmentTagInput,
    setError,
    setFormOpen,
    setPendingRemoval,
    setSaving,
    setSelectedGroupId,
    showGroupCollection,
    templateStore,
    translate,
    updateMemberResponsibility,
    updateMemberSelection,
    withCandidateName,
    workspace,
  } = model

  const sourceManaged = Boolean(selectedGroup?.personal_team_managed || selectedGroup?.binding_required)
  const [pendingDraftExit, setPendingDraftExit] = useState(false)
  const closeGroup = () => (onDetailClose ? onDetailClose() : setSelectedGroupId(null))
  const copyDialogRef = useRef<HTMLElement>(null)
  const revealedEditor = useRef<EventTarget | null>(null)

  // Native focus may reveal only the caret. Input can also arrive without focus.
  function revealEditor({ target, type }: SyntheticEvent) {
    if (type === 'input' && target === revealedEditor.current) return
    if (
      target instanceof HTMLTextAreaElement ||
      (target instanceof HTMLInputElement && target.type === 'text')
    ) {
      revealedEditor.current = target
      target.scrollIntoView?.({ block: 'nearest', inline: 'nearest' })
    }
  }

  const content = (
    <>
      {pendingDraftExit && selectedGroup ? (
        <ConfirmationDialog
          title={locale === 'zh-CN' ? '放弃未保存的更改？' : 'Discard unsaved changes?'}
          subject={selectedGroup.name}
          description={
            locale === 'zh-CN'
              ? '返回列表会放弃未保存的分工更改。继续编辑可以保留它们。'
              : "Returning to the list discards unsaved role changes. Continue editing to keep them."
          }
          labels={{
            cancel: locale === 'zh-CN' ? '继续编辑' : 'Continue editing',
            confirm: locale === 'zh-CN' ? '放弃并返回' : 'Discard and return',
            pending: messages.cancel,
            failed: messages.operationFailed,
          }}
          testIdPrefix="collaboration-group-unsaved"
          onClose={() => setPendingDraftExit(false)}
          onConfirm={async () => {
            setPendingDraftExit(false)
            closeGroup()
          }}
        />
      ) : null}
      {pendingRemoval && (
        <ConfirmationDialog
          key={`${pendingRemoval.prefix}:${pendingRemoval.group.id}`}
          title={
            workspace || pendingRemoval.group.owner_type === 'project'
              ? messages.deleteGroup
              : messages.removeFromProject
          }
          subject={pendingRemoval.group.name}
          description={
            workspace || pendingRemoval.group.owner_type === 'project'
              ? messages.deleteGroupConfirm
              : messages.removeGroupConfirm
          }
          labels={{
            cancel: messages.cancel,
            confirm:
              workspace || pendingRemoval.group.owner_type === 'project'
                ? messages.deleteProjectGroup
                : messages.remove,
            pending: messages.deleting,
            failed: messages.operationFailed,
          }}
          testIdPrefix={pendingRemoval.prefix}
          onClose={() => setPendingRemoval(null)}
          onConfirm={async () => {
            await commands.removeCollaborationGroup(pendingRemoval.group.id)
            if (selectedGroupId === pendingRemoval.group.id) {
              setSelectedGroupId(null)
              onDetailClose?.()
            }
          }}
        />
      )}
      {selectedGroup ? (
        <div
          className={`collaboration-group-detail${
            detailPresentation === 'dialog' ? ' collaboration-group-detail-dialog' : ''
          }`}
          key={selectedGroup.id}
          data-testid={`collaboration-group-detail-${selectedGroup.id}`}
        >
          {detailPresentation === 'page' ? (
            <div className="collaboration-resource-heading flex-wrap gap-y-3">
              <div>
                <ControlButton
                  variant="unstyled"
                  type="button"
                  className="collaboration-link-button collaboration-group-back"
                  data-testid="collaboration-group-detail-back"
                  onClick={() => (dirty && !saving ? setPendingDraftExit(true) : closeGroup())}
                >
                  ← {messages.backToGroups}
                </ControlButton>
                <h2>
                  {model.projectRoles
                    ? displayName(selectedGroup.leader.kind, selectedGroup.leader.id) ||
                      selectedGroup.leader.name || selectedGroup.name
                    : selectedGroup.name}
                </h2>
                {model.projectRoles && <p>{selectedGroup.name}</p>}
                {selectedGroup.owner_type === 'workspace' ? <p>{messages.workspaceOwned}</p> : null}
              </div>
            </div>
          ) : null}
          <DialogForm
            className="collaboration-group-detail-form"
            onSubmit={event => {
              event.preventDefault()
              const leader = draftMembersByKey.get(draftLeader)
              if (
                !commands.updateCollaborationGroup ||
                !draftName.trim() ||
                !leader
              ) {
                return
              }
              const previousLeader =
                selectedGroup.leader.kind === leader.kind && selectedGroup.leader.id === leader.id
                  ? selectedGroup.leader
                  : undefined
              setSaving(true)
              setError(null)
              void commands
                .updateCollaborationGroup(selectedGroup.id, {
                  version: selectedGroup.version,
                  description: draftDescription.trim(),
                  instructions: draftInstructions.trim(),
                  ...(!sourceManaged && {
                    name: draftName.trim(),
                    leader: {
                      kind: leader.kind,
                      id: leader.id,
                      name: persistedMemberName(leader.kind, leader.id, previousLeader?.name),
                      responsibility: previousLeader?.responsibility ?? '',
                    },
                    // Only commit a promotion after the user finishes selecting the leader.
                    members: draftMembers.map(member => {
                      if (participantKey(member) !== draftLeader) return withCandidateName(member)
                      return withCandidateName({
                        ...stageAssignee(member),
                        responsibility: previousLeader ? member.responsibility : '',
                      })
                    }),
                  }),
                  coordinationMode: 'manager',
                  // A partial directory cannot invalidate an existing roster member.
                  stages: draftStages.map(stage => {
                    if (!stage.assignee) return stage
                    const key = participantKey(stage.assignee)
                    return key !== draftLeader && draftMembersByKey.has(key)
                      ? stage
                      : { ...stage, assignee: null }
                  }),
                  executionRequirements: {
                    requiredTags: draftRequiredEnvironmentTags,
                  },
                })
                .catch(() => setError(messages.operationFailed))
                .finally(() => setSaving(false))
            }}
          >
            <aside className="collaboration-group-detail-section collaboration-group-detail-profile">
              {detailPresentation === 'dialog' ? (
                <div className="collaboration-group-dialog-section-title">
                  <h3>{locale === 'zh-CN' ? '基本信息' : 'Basics'}</h3>
                  <span>
                    {selectedGroup.owner_type === 'project'
                      ? messages.projectOwned
                      : messages.workspaceOwned}
                  </span>
                </div>
              ) : null}
              <div className="collaboration-group-profile-fields">
                <label>
                  <span>{messages.groupName}</span>
                  <ControlInput
                    data-testid="collaboration-group-detail-name"
                    value={draftName}
                    disabled={!canManage || sourceManaged}
                    onChange={event => setDraftName(event.target.value)}
                  />
                </label>
                <label>
                  <span>{messages.groupDescription}</span>
                  <ControlTextarea
                    data-testid="collaboration-group-detail-description"
                    value={draftDescription}
                    disabled={!canManage}
                    onChange={event => setDraftDescription(event.target.value)}
                  />
                </label>
              </div>
            </aside>

            <div
              className="collaboration-group-detail-main"
              onFocusCapture={revealEditor}
              onInputCapture={revealEditor}
            >
              <GroupSettingsSection
                name="members"
                label={messages.membersLabel}
                summary={draftMembers.length + (locale === 'zh-CN' ? ' 位参与者' : ' participants')}
                defaultOpen
              >
                {sourceManaged && <p data-testid="collaboration-group-source-roster">
                  {locale === 'zh-CN'
                    ? '名称、负责人、成员和职责由来源智能体维护。更换项目智能体时，请联系所有者重新绑定。'
                    : 'Edit the name, lead, members and duties on the source agent. Its owner can rebind project agents.'}
                </p>}
                <GroupParticipantsEditor
                  fixedLeader={model.fixedLeader}
                  agentLeadOnly={model.projectRoles}
                  inline
                  readOnly={!canManage || sourceManaged}
                  candidates={candidates}
                  leader={draftLeader}
                  members={draftMembers}
                  locale={locale}
                  agentActions={canManage && !sourceManaged && !agentActionBusy ? groupAgentActions : []}
                  onLeaderChange={candidate => {
                    updateMemberSelection(candidate, true)
                    setDraftLeader(candidate.value)
                  }}
                  onMemberChange={updateMemberSelection}
                  onResponsibilityChange={updateMemberResponsibility}
                />
              </GroupSettingsSection>

              <GroupRulesSection model={model} />

              <GroupSettingsSection
                name="environment"
                label={messages.environmentRequirements}
                summary={
                  draftRequiredEnvironmentTags.length
                    ? draftRequiredEnvironmentTags.join(' · ')
                    : locale === 'zh-CN'
                      ? '不限环境'
                      : 'Any environment'
                }
              >
                <div className="collaboration-group-section-heading">
                  <h3>{messages.environmentRequirements}</h3>
                </div>
                <label>
                  <span>{messages.requiredEnvironmentTags}</span>
                  <div className="collaboration-group-environment-tag-input">
                    <ControlInput
                      data-testid="collaboration-group-environment-tag-input"
                      value={environmentTagInput}
                      disabled={!canManage}
                      placeholder={messages.environmentTagPlaceholder}
                      onChange={event => setEnvironmentTagInput(event.target.value)}
                      onKeyDown={event => {
                        if (event.key !== 'Enter') return
                        event.preventDefault()
                        addRequiredEnvironmentTag()
                      }}
                    />
                    <ControlButton
                      variant="unstyled"
                      type="button"
                      className="collaboration-secondary-button"
                      data-testid="collaboration-group-environment-tag-add"
                      disabled={!canManage || !environmentTagInput.trim()}
                      onClick={addRequiredEnvironmentTag}
                    >
                      {locale === 'zh-CN' ? '添加' : 'Add'}
                    </ControlButton>
                  </div>
                </label>
                {draftRequiredEnvironmentTags.length ? (
                  <div className="collaboration-group-environment-tags">
                    {draftRequiredEnvironmentTags.map(tag => (
                      <span key={tag}>
                        {tag}
                        {canManage ? (
                          <ControlButton
                            variant="unstyled"
                            type="button"
                            aria-label={`${messages.remove} ${tag}`}
                            data-testid={`collaboration-group-environment-tag-remove-${tag}`}
                            onClick={() =>
                              setDraftRequiredEnvironmentTags(current =>
                                current.filter(candidate => candidate !== tag)
                              )
                            }
                          >
                            {messages.remove}
                          </ControlButton>
                        ) : null}
                      </span>
                    ))}
                  </div>
                ) : (
                  <div className="collaboration-group-inline-empty">
                    {locale === 'zh-CN' ? '不限环境' : 'Any environment'}
                  </div>
                )}
              </GroupSettingsSection>
              {templateStore && commands.loadTemplateAgents ? (
                <GroupSettingsSection
                  name="sharing"
                  label={templateMessages[locale].configuration}
                  summary={
                    locale === 'zh-CN' ? '保存或导出协作分工' : 'Save or export assignments'
                  }
                >
                  <GroupTemplateActions
                    group={selectedGroup}
                    hasUnsavedChanges={dirty}
                    locale={locale}
                    loadAgents={commands.loadTemplateAgents}
                  />
                </GroupSettingsSection>
              ) : null}
              <ErrorMessage message={error} />
              {canManage && commands.updateCollaborationGroup ? (
                <div
                  ref={measureActions}
                  className="collaboration-resource-form-actions collaboration-group-save-actions"
                >
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    className="collaboration-link-button collaboration-resource-remove"
                    data-testid="collaboration-group-detail-delete"
                    disabled={saving}
                    onClick={() =>
                      setPendingRemoval({
                        group: selectedGroup,
                        prefix: 'collaboration-group-detail-delete',
                      })
                    }
                  >
                    {messages.deleteGroup}
                  </ControlButton>
                  <span
                    className="collaboration-group-save-status"
                    role="status"
                    data-testid="collaboration-group-save-status"
                  >
                    {saving
                      ? locale === 'zh-CN'
                        ? '正在保存配置…'
                        : 'Saving configuration…'
                      : dirty
                        ? locale === 'zh-CN'
                          ? '有未保存的更改'
                          : 'Unsaved changes'
                        : locale === 'zh-CN'
                          ? '配置已保存'
                          : 'Configuration saved'}
                  </span>
                  <ControlButton
                    variant="unstyled"
                    type="button"
                    className="collaboration-secondary-button"
                    data-testid="collaboration-group-detail-discard"
                    disabled={saving || !dirty}
                    onClick={() => restoreGroupDraft(selectedGroup)}
                  >
                    {locale === 'zh-CN' ? '放弃修改' : 'Discard changes'}
                  </ControlButton>
                  <ControlButton
                    variant="unstyled"
                    type="submit"
                    className="collaboration-primary-button"
                    data-testid="collaboration-group-detail-save"
                    disabled={
                      saving ||
                      participantsPending ||
                      !draftName.trim() ||
                      !draftLeader ||
                      draftMembers.length === 0
                    }
                  >
                    {saving ? (locale === 'zh-CN' ? '保存中…' : 'Saving…') : messages.saveGroup}
                  </ControlButton>
                </div>
              ) : null}
            </div>
          </DialogForm>
        </div>
      ) : (
        <>
          {showGroupCollection && !(workspace && model.projectRoles) ? (
            <div className="collaboration-resource-heading">
              <div>
                <h2>{messages.collaborationGroups}</h2>
                <p>{messages.collaborationGroupHint}</p>
              </div>
              {canManage ? (
                <ControlButton
                  variant="unstyled"
                  type="button"
                  className={
                    workspace
                      ? 'collaboration-primary-button shrink-0 whitespace-nowrap'
                      : 'collaboration-secondary-button shrink-0 whitespace-nowrap'
                  }
                  data-testid="collaboration-group-open-create"
                  onClick={() => setFormOpen(true)}
                >
                  {messages.createGroup}
                </ControlButton>
              ) : null}
            </div>
          ) : null}
          {canManage && formOpen ? <GroupCreationDialog model={model} /> : null}
          {showGroupCollection && model.projectRoles ? (
            <>
              {(!loadParticipants || participants.data) && <ProjectLeaderRoster model={model} />}
              <ErrorMessage message={error} />
            </>
          ) : showGroupCollection ? (
            <>
              <div className={workspace ? undefined : 'collaboration-resource-section'}>
                {groups.length ? (
                  <div className="collaboration-group-card-grid">
                    {groups.map(group => (
                      <article
                        key={group.id}
                        className="collaboration-group-card"
                        data-testid={`collaboration-group-${group.id}`}
                      >
                        <div className="collaboration-group-card-header">
                          <span className="collaboration-resource-avatar">
                            {group.name.slice(0, 1).toUpperCase()}
                          </span>
                          <span>
                            <strong>{group.name}</strong>
                            <small>
                              {group.owner_type === 'project'
                                ? messages.projectOwned
                                : messages.workspaceOwned}
                            </small>
                          </span>
                        </div>
                        <div className="collaboration-group-card-summary">
                          {group.binding_required && (
                            <p role="status" data-testid={`collaboration-group-binding-needed-${group.id}`}>
                            {locale === 'zh-CN'
                              ? '此团队需要重新绑定。请由来源团队所有者在桌面的「采用我的助理团队」中检查名称冲突或补齐项目智能体后重新保存。'
                              : 'This team needs rebinding. The source team owner can use Adopt my assistant team on desktop to resolve a name conflict or map missing project Agents, then save again.'}
                            </p>
                          )}
                          <p>
                            {group.description ||
                              (locale === 'zh-CN'
                                ? '暂未填写协作目标'
                                : 'No collaboration goal yet')}
                          </p>
                          <div className="collaboration-group-card-meta">
                            <span>
                              {messages.leader}：{displayName(group.leader.kind, group.leader.id)}
                            </span>
                            <span>
                              {group.members.length} {messages.membersLabel}
                            </span>
                            {group.stages.length > 0 && (
                              <span>
                                {group.stages.length} {messages.stages}
                              </span>
                            )}
                          </div>
                        </div>
                        <div className="collaboration-resource-actions">
                          <ControlButton
                            variant="unstyled"
                            type="button"
                            className="collaboration-secondary-button"
                            data-testid={`collaboration-group-manage-${group.id}`}
                            onClick={() => setSelectedGroupId(group.id)}
                          >
                            {messages.manageGroup}
                          </ControlButton>
                          {canManage ? (
                            <ControlButton
                              variant="unstyled"
                              type="button"
                              className="collaboration-link-button collaboration-resource-remove"
                              data-testid={`collaboration-group-remove-${group.id}`}
                              onClick={() =>
                                setPendingRemoval({
                                  group,
                                  prefix: 'collaboration-group-delete',
                                })
                              }
                            >
                              {workspace
                                ? messages.remove
                                : group.owner_type === 'project'
                                  ? messages.deleteProjectGroup
                                  : messages.removeFromProject}
                            </ControlButton>
                          ) : null}
                        </div>
                      </article>
                    ))}
                  </div>
                ) : collectionState === 'ready' ? (
                  <div className="collaboration-resource-empty">
                    {workspace ? messages.noGroups : messages.noProjectGroups}
                  </div>
                ) : collectionState === 'loading' ? (
                  <p className="py-5 text-sm text-text-secondary" role="status">
                    {locale === 'zh-CN' ? '正在加载团队…' : 'Loading teams…'}
                  </p>
                ) : null}
              </div>
              {availableGroups.length > 0 && commands.addCollaborationGroup ? (
                <div className="collaboration-resource-section">
                  <h3>{messages.availableWorkspaceGroups}</h3>
                  <div className="collaboration-group-card-grid">
                    {availableGroups.map(group => (
                      <article
                        key={group.id}
                        className="collaboration-group-card compact"
                        data-testid={`collaboration-group-available-${group.id}`}
                      >
                        <div className="collaboration-group-card-header">
                          <span className="collaboration-resource-avatar">
                            {group.name.slice(0, 1).toUpperCase()}
                          </span>
                          <span>
                            <strong>{group.name}</strong>
                            <small>{messages.workspaceOwned}</small>
                          </span>
                        </div>
                        {canManage ? (
                          <ControlButton
                            variant="unstyled"
                            type="button"
                            className="collaboration-secondary-button"
                            data-testid={`collaboration-group-add-${group.id}`}
                            onClick={() => {
                              setError(null)
                              void commands
                                .addCollaborationGroup?.(group.id)
                                .catch(() => setError(messages.operationFailed))
                            }}
                          >
                            {locale === 'zh-CN' ? '添加到项目' : 'Add to project'}
                          </ControlButton>
                        ) : null}
                      </article>
                    ))}
                  </div>
                </div>
              ) : null}
              <ErrorMessage message={error} />
            </>
          ) : null}
        </>
      )}
      {agentCreatorOpen && agentActions?.renderCreator
        ? agentActions.renderCreator({
            onClose: () => setAgentCreatorOpen(false),
            onCreated: async agent => {
              addCreatedAgent(agent)
              setAgentCreatorOpen(false)
            },
          })
        : null}
      {copyAgentOpen ? (
        <div
          className="collaboration-dialog-backdrop"
          role="presentation"
          onMouseDown={event => {
            if (event.target === event.currentTarget && !agentActionBusy) {
              setCopyAgentOpen(false)
            }
          }}
        >
          <DialogSurface
            onClose={() => {
              if (!agentActionBusy) setCopyAgentOpen(false)
            }}
            active={copyAgentOpen}
            render={
              <section
                className="collaboration-dialog collaboration-resource-dialog collaboration-group-copy-agent-dialog"
                aria-label={messages.copyAgentTitle}
                ref={copyDialogRef}
                tabIndex={-1}
                data-testid="collaboration-group-copy-agent-dialog"
              />
            }
          >
            <h2>{messages.copyAgentTitle}</h2>
            {copyableAgents.length ? (
              <div className="collaboration-resource-candidates">
                {copyableAgents.map(agent => {
                  const agentId = collaborationGroupAgentId(agent)
                  return (
                    <ControlButton
                      variant="unstyled"
                      type="button"
                      key={agentId}
                      disabled={agentActionBusy}
                      data-testid={`collaboration-group-copy-agent-${agentId}`}
                      onClick={() => {
                        setAgentActionBusy(true)
                        setError(null)
                        void agentActions
                          ?.copy?.(agent)
                          .then(created => {
                            addCreatedAgent(created)
                            setCopyAgentOpen(false)
                          })
                          .catch(() => setError(messages.operationFailed))
                          .finally(() => setAgentActionBusy(false))
                      }}
                    >
                      <span className="collaboration-resource-avatar">
                        {agent.name.slice(0, 1).toUpperCase()}
                      </span>
                      <span>
                        <strong>{agent.name}</strong>
                        <small>{messages.copyAgentHint}</small>
                      </span>
                    </ControlButton>
                  )
                })}
              </div>
            ) : (
              <div className="collaboration-resource-empty">{messages.noCopyableAgents}</div>
            )}
            <footer>
              <ControlButton
                variant="unstyled"
                type="button"
                className="collaboration-secondary-button"
                disabled={agentActionBusy}
                onClick={() => setCopyAgentOpen(false)}
              >
                {messages.cancel}
              </ControlButton>
            </footer>
          </DialogSurface>
        </div>
      ) : null}
    </>
  )

  if (!showGroupCollection && !selectedGroup) {
    return content
  }

  return (
    <section
      className={
        detailPresentation === 'dialog'
          ? 'collaboration-group-dialog-content'
          : 'collaboration-group-settings'
      }
    >
      {loadParticipants && (model.projectRoles || formOpen || selectedGroupId) ? (
        <PanelFeedback
          state={participants}
          translate={translate}
          testId="workspace-group-participants"
        />
      ) : null}
      {content}
    </section>
  )
}
