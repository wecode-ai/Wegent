import { useMemo, useRef } from 'react'
import { DialogSurface } from '../controls/DialogSurface'
import { TextField as ControlInput } from '../controls/TextField'
import { Button as ControlButton } from '../markdown/Button'
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0
import { X } from 'lucide-react'
import { DialogForm } from '../controls/DialogForm'
import { applyTemplateGroups } from '../templates/apply'
import { GroupTemplateCreator } from '../templates/GroupTemplateCreator'
import { templateMessages } from '../templates/messages'
import { GroupConfigurationError as ErrorMessage } from './GroupConfigurationFeedback'
import { GroupParticipantsEditor } from './GroupParticipantsEditor'
import type { GroupConfigurationModel } from './WorkspaceResourceConfiguration'

export function GroupCreationDialog({ model }: { model: GroupConfigurationModel }) {
  const {
    agentActionBusy,
    agentConfiguration,
    candidates,
    candidatesByKey,
    commands,
    createMembers,
    currentUserId,
    description,
    error,
    groupAgentActions,
    groups,
    leader,
    locale,
    messages,
    name,
    participantsPending,
    saving,
    setCreateMembers,
    setDescription,
    setError,
    setFormOpen,
    setLeader,
    setName,
    setSaving,
    setSelectedGroupId,
    updateCreateMemberResponsibility,
    updateCreateMemberSelection,
    withCandidateName,
    workspace,
  } = model
  const dialogRef = useRef<HTMLFormElement>(null)
  const leadCandidate = candidatesByKey.get(leader)?.candidate
  const selectedLeader =
    !model.projectRoles || leadCandidate?.kind === 'agent' ? leadCandidate : null
  const templateCandidates = useMemo(
    () =>
      model.fixedLeader
        ? []
        : Array.from(candidatesByKey.values(), ({ candidate, label }) => ({
            ...candidate,
            label,
            responsibility: '',
          })),
    [candidatesByKey, model.fixedLeader]
  )
  const existingNames = useMemo(
    () => (model.fixedLeader ? [] : groups.map(group => group.name)),
    [groups, model.fixedLeader]
  )
  return (
    <div
      className="collaboration-dialog-backdrop"
      role="presentation"
      onMouseDown={event => {
        if (event.target === event.currentTarget && !saving) {
          setFormOpen(false)
        }
      }}
    >
      <DialogSurface
        onClose={() => {
          if (saving) return
          setFormOpen(false)
          setError(null)
        }}
        render={
          <DialogForm
            ref={dialogRef}
            aria-labelledby="collaboration-group-create-heading"
            tabIndex={-1}
            className="collaboration-dialog collaboration-resource-dialog collaboration-group-create-dialog"
            data-testid="collaboration-group-form"
            onSubmit={event => {
              event.preventDefault()
              if (!name.trim() || !selectedLeader) return
              const lead = withCandidateName({
                kind: selectedLeader.kind,
                id: selectedLeader.id,
                responsibility: '',
              })
              setSaving(true)
              setError(null)
              void commands
                .createCollaborationGroup({
                  name: name.trim(),
                  description: description.trim(),
                  leader: lead,
                  members: [
                    lead,
                    ...createMembers
                      .filter(member => `${member.kind}:${member.id}` !== leader)
                      .map(withCandidateName),
                  ],
                  coordinationMode: 'manager',
                  instructions: '',
                  stages: [],
                  executionRequirements: { requiredTags: [] },
                })
                .then(created => {
                  if (!dialogRef.current?.isConnected) return
                  setName('')
                  setDescription('')
                  setLeader('')
                  setCreateMembers([])
                  setFormOpen(false)
                  setSelectedGroupId(created.id)
                })
                .catch(() => setError(messages.operationFailed))
                .finally(() => setSaving(false))
            }}
          />
        }
      >
        <div className="collaboration-group-create-heading">
          <div>
            <h3 id="collaboration-group-create-heading">{messages.createGroup}</h3>
            <p>
              {leader
                ? locale === 'zh-CN'
                  ? '添加协作成员，并填写各自的职责。'
                  : 'Add assistants and describe their responsibilities.'
                : locale === 'zh-CN'
                  ? '选择负责人，再添加协作成员。'
                  : 'Choose a lead and add assistants.'}
            </p>
          </div>
          <ControlButton
            variant="unstyled"
            type="button"
            className="collaboration-group-create-close"
            data-testid="collaboration-group-create-close"
            aria-label={locale === 'zh-CN' ? '关闭' : 'Close'}
            showTooltip={false}
            disabled={saving}
            onClick={() => {
              setFormOpen(false)
              setError(null)
              setCreateMembers([])
              setLeader('')
            }}
          >
            <X size={18} aria-hidden="true" />
          </ControlButton>
        </div>
        <div className="collaboration-group-create-layout">
          <div className="collaboration-group-create-main">
            <div className="collaboration-group-create-content">
              <section className="collaboration-group-create-panel">
                {!model.fixedLeader && <GroupTemplateCreator
                  modelConfiguration={
                    agentConfiguration && workspace
                      ? {
                          host: agentConfiguration,
                          location: workspace.location,
                        }
                      : undefined
                  }
                  listEnvironments={commands.listTemplateEnvironments}
                  locale={locale}
                  candidates={templateCandidates}
                  currentUserId={currentUserId}
                  existingNames={existingNames}
                  disabled={saving || participantsPending}
                  onApply={async (drafts, document, resolveRouting) => {
                    const created = commands.createTemplateGroups
                      ? await commands.createTemplateGroups(document, drafts, resolveRouting)
                      : await applyTemplateGroups(
                          drafts,
                          draft =>
                            commands.createCollaborationGroup({
                              ...draft,
                              coordinationMode: 'manager',
                            }),
                          templateMessages[locale].partial
                        )
                    if (!dialogRef.current?.isConnected) return
                    setFormOpen(false)
                    setSelectedGroupId(created.at(-1)?.id ?? null)
                  }}
                />}
                <div className="collaboration-group-field-grid collaboration-group-create-fields">
                  <label>
                    <span>{messages.groupName}</span>
                    <ControlInput
                      data-testid="collaboration-group-name"
                      value={name}
                      autoFocus
                      onChange={event => setName(event.target.value)}
                    />
                  </label>
                  <label>
                    <span>{messages.groupDescription}</span>
                    <ControlInput
                      data-testid="collaboration-group-description"
                      value={description}
                      placeholder={
                        locale === 'zh-CN'
                          ? '描述工作目标与协助范围'
                          : 'Describe the goal and responsibilities'
                      }
                      onChange={event => setDescription(event.target.value)}
                    />
                  </label>
                </div>
                <GroupParticipantsEditor
                  fixedLeader={model.fixedLeader}
                  agentLeadOnly={model.projectRoles}
                  candidates={candidates}
                  leader={leader}
                  members={createMembers}
                  locale={locale}
                  compact
                  agentActions={agentActionBusy ? [] : groupAgentActions}
                  onLeaderChange={candidate => {
                    if (candidate.value === leader) return
                    setCreateMembers(current => {
                      const next = [...current]
                      for (const participant of [selectedLeader, candidate]) {
                        if (
                          participant &&
                          !next.some(member => `${member.kind}:${member.id}` === participant.value)
                        ) {
                          next.push({
                            kind: participant.kind,
                            id: participant.id,
                            responsibility: '',
                          })
                        }
                      }
                      return next
                    })
                    setLeader(candidate.value)
                  }}
                  onMemberChange={updateCreateMemberSelection}
                  onResponsibilityChange={updateCreateMemberResponsibility}
                />
              </section>
            </div>

            <div className="collaboration-resource-form-actions collaboration-group-create-actions">
              <ControlButton
                variant="unstyled"
                type="button"
                className="collaboration-link-button"
                data-testid="collaboration-group-create-cancel"
                disabled={saving}
                onClick={() => {
                  setFormOpen(false)
                  setError(null)
                  setCreateMembers([])
                  setLeader('')
                }}
              >
                {messages.cancel}
              </ControlButton>
              <span />
              <ControlButton
                variant="unstyled"
                type="submit"
                className="collaboration-primary-button"
                data-testid="collaboration-group-create"
                disabled={saving || participantsPending || !name.trim() || !selectedLeader}
              >
                {messages.createGroup}
              </ControlButton>
            </div>
            <ErrorMessage message={error} />
          </div>
        </div>
      </DialogSurface>
    </div>
  )
}
