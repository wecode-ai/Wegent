// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { useCallback, useMemo, useRef, useState, type ReactNode } from 'react'

import { createCollaborationTranslator } from '../i18n'

import { useCollaborationTemplateStore } from '../templates/context'

import { usePanelData } from './usePanelData'
import {
  canManageWorkspaceTeams,
  collaborationGroupAgentId as workspaceAgentId,
  groupStageDrafts,
  participantKey,
  projectGroupBindings,
  updateMemberStages,
  type GroupStageDraft,
} from './agentTeamRoles'
import { type GroupAgentAction, type GroupCandidate } from './GroupParticipantsEditor'
import { groupCandidateIndex } from './groupCandidateIndex'

import type {
  CollaborationAgent,
  CollaborationGroup,
  CollaborationMember,
  CollaborationWorkspaceMember,
  CollaborationWorkspaceRole,
  CollaborationUser,
  CollaborationWorkspace,
} from '../types'

type MemberRole = Exclude<CollaborationWorkspaceRole, 'Owner'>

const emptyGroups: CollaborationGroup[] = []

function stageValues(stages: GroupStageDraft[]) {
  return stages.map(({ linkedRole: _role, independentDuty: _duty, ...stage }) => stage)
}

export function isCurrentDeviceCollaborationAgent(agent: CollaborationAgent): boolean {
  return [
    'current-device-agent',
    'current-device-assistant',
    '当前设备智能体',
    '当前设备助手',
    'Current device Agent',
    'Current device assistant',
  ].includes(agent.agent_id ?? agent.name)
}

export interface WorkspaceResourceCommands {
  listTemplateEnvironments?(): Promise<import('../types').CollaborationExecutionEnvironment[]>
  loadTemplateAgents?(
    group: CollaborationGroup
  ): Promise<import('../ports/SharedWorkspaceApi').WorkspaceProjectAgent[]>

  createTemplateGroups?(
    document: import('../templates/types').CollaborationTemplate,
    drafts: import('../project-create/types').ProjectCreateCollaborationGroupDraft[],
    resolveRouting?: import('../templates/types').TemplateRoutingResolver
  ): Promise<CollaborationGroup[]>
  searchUsers(query: string): Promise<CollaborationUser[]>
  addMember(userId: number, role: MemberRole): Promise<CollaborationWorkspaceMember>
  updateMember(userId: number, role: MemberRole): Promise<CollaborationWorkspaceMember>
  removeMember(userId: number): Promise<void>
  transferOwnership?(userId: number, version: number): Promise<void>
  createCollaborationGroup(input: {
    name: string
    description?: string
    instructions?: string
    leader: {
      kind: 'human' | 'agent'
      id: string
      name?: string
      responsibility?: string
    }
    members: Array<{
      kind: 'human' | 'agent'
      id: string
      name?: string
      responsibility?: string
    }>
    coordinationMode: 'manager'
    stages?: Array<{
      id: string
      name: string
      description?: string
      assignee?: {
        kind: 'human' | 'agent'
        id: string
        name?: string
        responsibility?: string
      } | null
    }>
    executionRequirements?: {
      requiredTags: string[]
    }
  }): Promise<CollaborationGroup>
  updateCollaborationGroup?(
    groupId: string,
    input: {
      version: number
      name?: string
      description?: string
      instructions?: string
      leader?: {
        kind: 'human' | 'agent'
        id: string
        name?: string
        responsibility?: string
      }
      members?: Array<{
        kind: 'human' | 'agent'
        id: string
        name?: string
        responsibility?: string
      }>
      coordinationMode?: 'manager'
      stages?: Array<{
        id: string
        name: string
        description?: string
        assignee?: {
          kind: 'human' | 'agent'
          id: string
          responsibility?: string
        } | null
      }>
      executionRequirements?: {
        requiredTags: string[]
      }
    }
  ): Promise<CollaborationGroup>
  removeCollaborationGroup(groupId: string): Promise<void>
  addCollaborationGroup?(groupId: string): Promise<CollaborationGroup>
}

export interface CollaborationGroupAgentActions {
  renderCreator?(props: {
    onClose(): void
    onCreated(agent: CollaborationAgent): Promise<void>
  }): ReactNode
  copy?(agent: CollaborationAgent): Promise<CollaborationAgent>
}

const copy = {
  'zh-CN': {
    remove: '移除',
    cancel: '取消',
    collaborationGroups: '团队与分工',
    collaborationGroupHint: '指定负责人，安排参与的智能体和成员各自负责的工作。',
    groupName: '团队名称',
    groupDescription: '协作目标与边界',
    groupRule: '协作规则',
    leader: '负责人',
    membersLabel: '成员',
    stages: '参考阶段',
    stagesHint: '可选',
    addStage: '添加阶段',
    leaderAssignment: '未指定执行者',
    environmentRequirements: '执行环境要求',
    requiredEnvironmentTags: '环境标签',
    environmentTagPlaceholder: '输入标签后按回车',
    manageGroup: '管理',
    saveGroup: '保存',
    backToGroups: '返回团队与分工',
    createGroup: '创建团队',
    noGroups: '分组中还没有团队',
    noProjectGroups: '当前项目还没有使用团队',
    availableWorkspaceGroups: '可从协作分组添加',
    workspaceOwned: '分组资源',
    projectOwned: '项目资源',
    removeFromProject: '移出项目',
    deleteProjectGroup: '删除',
    deleteGroup: '删除团队',
    deleteGroupConfirm: '删除后无法恢复。确认删除这个团队吗？',
    removeGroupConfirm: '确定将团队移出项目吗？原团队会保留。',
    deleting: '删除中…',
    operationFailed: '操作失败，请稍后重试',
    createAgent: '新建智能体',
    createAgentHint: '配置一个智能体并加入当前团队',
    copyAgent: '复制其他团队的智能体',
    copyAgentHint: '复制配置并加入当前团队',
    copyAgentTitle: '复制智能体配置',
    noCopyableAgents: '没有可复制的智能体',
  },
  en: {
    remove: 'Remove',
    cancel: 'Cancel',
    collaborationGroups: 'Team and roles',
    collaborationGroupHint: 'Choose a lead and assign responsibilities to agents and people.',
    groupName: 'Team name',
    groupDescription: 'Goal and boundaries',
    groupRule: 'Collaboration rules',
    leader: 'Leader',
    membersLabel: 'Members',
    stages: 'Reference stages',
    stagesHint: 'Optional',
    addStage: 'Add stage',
    leaderAssignment: 'No assigned executor',
    environmentRequirements: 'Execution requirements',
    requiredEnvironmentTags: 'Environment tags',
    environmentTagPlaceholder: 'Enter a tag and press Enter',
    manageGroup: 'Manage',
    saveGroup: 'Save',
    backToGroups: 'Back to team and roles',
    createGroup: 'Create team',
    noGroups: 'No teams in this workspace',
    noProjectGroups: 'No teams in this project',
    availableWorkspaceGroups: 'Available from workspace',
    workspaceOwned: 'Workspace resource',
    projectOwned: 'Project resource',
    removeFromProject: 'Remove from project',
    deleteProjectGroup: 'Delete',
    deleteGroup: 'Delete team',
    removeGroupConfirm: 'Remove this team from the project? The original team will be retained.',
    deleteGroupConfirm: 'This cannot be undone. Delete this team?',
    deleting: 'Deleting…',
    operationFailed: 'Operation failed. Please try again.',
    createAgent: 'Create agent',
    createAgentHint: 'Configure an agent and add it to this team',
    copyAgent: 'Copy an agent from another team',
    copyAgentHint: 'Copy its configuration into this team',
    copyAgentTitle: 'Copy agent configuration',
    noCopyableAgents: 'No agents are available to copy',
  },
} as const

export function useGroupConfiguration({
  workspace,
  groups,
  collectionState = 'ready',
  availableGroups = emptyGroups,
  members: suppliedMembers,
  agents: suppliedAgents,
  loadParticipants,
  locale,
  currentUserId,
  includeCurrentUserByDefault = true,
  initialLeaderAgentId,
  commands,
  canManage: canManageOverride,
  initialCreateOpen = false,
  onCreateOpenChange,
  initialSelectedGroupId = null,
  onDetailClose,
  detailPresentation = 'page',
  agentActions,
  showGroupCollection = true,
  projectRoles = false,
  agentConfiguration,
}: {
  workspace?: CollaborationWorkspace
  groups: CollaborationGroup[]
  collectionState?: 'loading' | 'ready' | 'error'
  availableGroups?: CollaborationGroup[]
  members: Array<Pick<CollaborationMember, 'user_id' | 'user_name'>>
  agents: CollaborationAgent[]
  loadParticipants?(): Promise<{
    members: CollaborationWorkspaceMember[]
    agents: CollaborationAgent[]
  }>
  locale: 'zh-CN' | 'en'
  currentUserId?: number
  includeCurrentUserByDefault?: boolean
  initialLeaderAgentId?: string
  commands: WorkspaceResourceCommands
  canManage?: boolean
  initialCreateOpen?: boolean
  onCreateOpenChange?(open: boolean): void
  initialSelectedGroupId?: string | null
  onDetailClose?(): void
  detailPresentation?: 'page' | 'dialog'
  agentActions?: CollaborationGroupAgentActions
  showGroupCollection?: boolean
  projectRoles?: boolean
  agentConfiguration?: import('../project-agent-config/types').ProjectAgentConfigurationHost
}) {
  const messages = !projectRoles && !initialLeaderAgentId ? copy[locale] : {
    ...copy[locale],
    ...(locale === 'zh-CN' ? {
      collaborationGroups: workspace ? '协作成员' : '项目智能体',
      collaborationGroupHint: '选择负责事项的智能体，为它安排协作成员。',
      groupName: '分工名称',
      manageGroup: '编辑分工',
      backToGroups: '返回智能体',
      createGroup: '设置协作分工',
      noProjectGroups: workspace ? '请先在分组中添加智能体。' : '项目中暂无智能体',
      deleteGroup: '删除分工',
      deleteGroupConfirm: '确认删除这项分工吗？此操作无法撤销。',
      removeGroupConfirm: '确定移除此分工吗？原分工会保留。',
      createAgentHint: '配置智能体并添加为协作成员',
      copyAgent: '复制智能体',
      copyAgentHint: '复制配置并添加为协作成员',
    } : {
      collaborationGroups: workspace ? 'Collaborators' : 'Project agents',
      collaborationGroupHint: 'Choose a lead agent and assign its assistants.',
      groupName: 'Assignment name',
      manageGroup: 'Edit roles',
      backToGroups: 'Back to agents',
      createGroup: 'Set up roles',
      noProjectGroups: workspace ? 'Add an agent to the group first.' : 'No agents in this project',
      deleteGroup: 'Delete assignment',
      deleteGroupConfirm: 'Delete this assignment? This cannot be undone.',
      removeGroupConfirm: 'Remove this assignment from the project? The original will be retained.',
      createAgentHint: 'Configure an agent and add it as an assistant',
      copyAgent: 'Copy agent',
      copyAgentHint: 'Copy its configuration and add it as an assistant',
    }),
  }
  const templateStore = useCollaborationTemplateStore()
  const [name, setName] = useState('')
  const [description, setDescription] = useState('')
  const [leader, setLeader] = useState(initialLeaderAgentId ? `agent:${initialLeaderAgentId}` : '')
  const [createMembers, setCreateMembers] = useState<CollaborationGroup['members']>([])
  const [formOpen, setFormOpenState] = useState(initialCreateOpen)
  const setFormOpen = (open: boolean) => {
    if (open === formOpen) return
    setFormOpenState(open)
    onCreateOpenChange?.(open)
  }
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [selectedGroupId, setSelectedGroupId] = useState<string | null>(initialSelectedGroupId)
  const [pendingRemoval, setPendingRemoval] = useState<{
    group: CollaborationGroup
    prefix: string
  } | null>(null)
  const participants = usePanelData(loadParticipants, Boolean(projectRoles || formOpen || selectedGroupId))
  const members = participants.data?.members ?? suppliedMembers
  const agents = participants.data?.agents ?? suppliedAgents
  const participantsPending = Boolean(
    loadParticipants && (!participants.data || participants.loading)
  )
  const translate = useMemo(() => createCollaborationTranslator(locale), [locale])

  const [mentionOpen, setMentionOpen] = useState(false)
  const [draftName, setDraftName] = useState('')
  const [initializedGroup, setInitializedGroup] = useState<string | null>(null)
  const [savedDraft, setSavedDraft] = useState('')
  const [draftDescription, setDraftDescription] = useState('')
  const [draftInstructions, setDraftInstructions] = useState('')
  const [draftLeader, setDraftLeader] = useState('')
  const [draftMembers, setDraftMembers] = useState<CollaborationGroup['members']>([])
  const [stageDrafts, setDraftStages] = useState<GroupStageDraft[]>([])
  const draftStages = useMemo(() => stageValues(stageDrafts), [stageDrafts])
  const [draftRequiredEnvironmentTags, setDraftRequiredEnvironmentTags] = useState<string[]>([])
  const [environmentTagInput, setEnvironmentTagInput] = useState('')
  const [createdAgents, setCreatedAgents] = useState<CollaborationAgent[]>([])
  const [agentCreatorOpen, setAgentCreatorOpen] = useState(false)
  const [copyAgentOpen, setCopyAgentOpen] = useState(false)
  const [agentActionBusy, setAgentActionBusy] = useState(false)
  const ruleEditorRef = useRef<HTMLTextAreaElement>(null)
  const canManage = canManageOverride ?? canManageWorkspaceTeams(workspace)
  const groupsById = useMemo(() => {
    const byId = new Map<string, CollaborationGroup>()
    for (const group of groups) {
      const { id } = group
      if (!byId.has(id)) byId.set(id, group)
    }
    return byId
  }, [groups])
  const selectedGroup = selectedGroupId === null ? null : groupsById.get(selectedGroupId) ?? null
  const useProjectIds =
    !workspace && (selectedGroup ? selectedGroup.owner_type === 'project' : projectRoles)
  const allAgents = useMemo(() => {
    const byId = new Map<string, CollaborationAgent>()
    ;[...agents, ...createdAgents].forEach(agent => {
      byId.set(useProjectIds ? agent.id : workspaceAgentId(agent), agent)
    })
    // Templates without an embedded lead use the first candidate of the required kind.
    if (initialLeaderAgentId) {
      const initial = byId.get(initialLeaderAgentId)
      if (initial) {
        byId.delete(initialLeaderAgentId)
        return [initial, ...byId.values()]
      }
    }
    return [...byId.values()]
  }, [agents, createdAgents, initialLeaderAgentId, useProjectIds])
  const bindings = useMemo(
    () => (useProjectIds ? projectGroupBindings(allAgents) : undefined),
    [allAgents, useProjectIds]
  )
  const collaborationGroupAgentId = useMemo(
    () => bindings?.candidateId(selectedGroup) ?? workspaceAgentId,
    [bindings, selectedGroup]
  )
  const directory = useMemo(
    () =>
      bindings && !selectedGroup
        ? {
            groups: groups.map(bindings.directoryGroup),
            availableGroups: availableGroups.map(bindings.directoryGroup),
          }
        : { groups, availableGroups },
    [bindings, selectedGroup, groups, availableGroups]
  )
  const candidates = useMemo(() => [
    ...allAgents.map(agent => ({
      value: `agent:${collaborationGroupAgentId(agent)}`,
      kind: 'agent' as const,
      id: collaborationGroupAgentId(agent),
      name: agent.name,
    })),
    ...members.map(member => ({
      value: `human:${member.user_id}`,
      kind: 'human' as const,
      id: String(member.user_id),
      name:
        member.user_id === currentUserId ? (locale === 'zh-CN' ? '我' : 'Me') : member.user_name,
    })),
  ], [allAgents, members, locale, currentUserId, collaborationGroupAgentId])
  const candidatesByKey = groupCandidateIndex(candidates, locale)
  // Persist display names with the roster so a manager can resolve "@name"
  // references in the group rules instead of seeing bare member ids. People
  // keep their real user name; the picker label ("我") is presentation only.
  const persistedMemberName = (kind: 'human' | 'agent', id: string, storedName = ''): string => {
    if (storedName) return storedName
    if (kind === 'human') {
      return members.find(member => String(member.user_id) === id)?.user_name || ''
    }
    return candidatesByKey.get(`${kind}:${id}`)?.candidate.name || storedName
  }
  const withCandidateName = <T extends { kind: 'human' | 'agent'; id: string; name?: string }>(
    member: T
  ): T & { name: string } => ({
    ...member,
    name: persistedMemberName(member.kind, member.id, member.name),
  })
  const otherGroupAgentIds = useMemo(() => {
    if (!copyAgentOpen) return null
    const ids = new Set<string>()
    for (const group of groups) {
      if (group.id === selectedGroupId) continue
      if (group.leader.kind === 'agent') ids.add(group.leader.id)
      for (const member of group.members) {
        if (member.kind === 'agent') ids.add(member.id)
      }
    }
    return ids
  }, [copyAgentOpen, groups, selectedGroupId])
  const copyableAgents = useMemo(
    () =>
      otherGroupAgentIds?.size
        ? allAgents.filter(agent => otherGroupAgentIds.has(collaborationGroupAgentId(agent)))
        : [],
    [allAgents, collaborationGroupAgentId, otherGroupAgentIds]
  )

  const addCreatedAgent = (agent: CollaborationAgent) => {
    const agentId = collaborationGroupAgentId(agent)
    const candidate: GroupCandidate = {
      value: `agent:${agentId}`,
      kind: 'agent',
      id: agentId,
      name: agent.name,
    }
    setCreatedAgents(current => [
      ...current.filter(item => collaborationGroupAgentId(item) !== agentId),
      agent,
    ])
    if (selectedGroup) {
      setDraftMembers(current =>
        current.some(member => member.kind === 'agent' && member.id === agentId)
          ? current
          : [...current, { kind: 'agent', id: agentId, responsibility: '' }]
      )
      if (!draftLeader) setDraftLeader(candidate.value)
      return
    }
    setCreateMembers(current =>
      current.some(member => member.kind === 'agent' && member.id === agentId)
        ? current
        : [...current, { kind: 'agent', id: agentId, responsibility: '' }]
    )
    if (!leader) setLeader(candidate.value)
  }

  const groupAgentActions: GroupAgentAction[] = [
    ...(agentActions?.renderCreator
      ? [
          {
            id: 'create' as const,
            label: messages.createAgent,
            description: messages.createAgentHint,
            onSelect: () => setAgentCreatorOpen(true),
          },
        ]
      : []),
    ...(agentActions?.copy
      ? [
          {
            id: 'copy' as const,
            label: messages.copyAgent,
            description: messages.copyAgentHint,
            onSelect: () => setCopyAgentOpen(true),
          },
        ]
      : []),
  ]

  const [removalSelection, setRemovalSelection] = useState(selectedGroupId)
  if (removalSelection !== selectedGroupId) {
    setRemovalSelection(selectedGroupId)
    setPendingRemoval(null)
  }
  const [initializedCreateUser, setInitializedCreateUser] = useState<number>()
  if (!formOpen && initializedCreateUser !== undefined) setInitializedCreateUser(undefined)
  if (
    formOpen &&
    includeCurrentUserByDefault &&
    currentUserId != null &&
    initializedCreateUser !== currentUserId
  ) {
    const currentMember = members.find(member => member.user_id === currentUserId)
    if (currentMember) {
      setInitializedCreateUser(currentUserId)
      if (
        !createMembers.some(
          member => member.kind === 'human' && member.id === String(currentMember.user_id)
        )
      ) {
        setCreateMembers([
          {
            kind: 'human',
            id: String(currentMember.user_id),
            responsibility: '',
          },
          ...createMembers,
        ])
      }
      if (!leader) setLeader(`human:${currentMember.user_id}`)
    }
  }

  const restoreGroupDraft = useCallback((group: CollaborationGroup) => {
    const leaderIdentity = participantKey(group.leader)
    const members = group.members
    const stages = groupStageDrafts(group)
    const tags = group.execution_requirements?.required_tags ?? []
    setDraftName(group.name)
    setDraftDescription(group.description)
    setDraftInstructions(group.instructions ?? '')
    setDraftLeader(leaderIdentity)
    setDraftMembers(members)
    setDraftStages(stages)
    setDraftRequiredEnvironmentTags(tags)
    setSavedDraft(
      JSON.stringify([
        group.name,
        group.description,
        group.instructions ?? '',
        leaderIdentity,
        members,
        stageValues(stages),
        tags,
      ])
    )
    setMentionOpen(false)
    setEnvironmentTagInput('')
    setError(null)
  }, [])

  const selectedRevision = selectedGroup ? selectedGroup.id + ':' + selectedGroup.version : null
  if (initializedGroup !== selectedRevision) {
    setInitializedGroup(selectedRevision)
    if (selectedGroup) restoreGroupDraft(selectedGroup)
  }

  const dirty =
    savedDraft !==
    JSON.stringify([
      draftName,
      draftDescription,
      draftInstructions,
      draftLeader,
      draftMembers,
      draftStages,
      draftRequiredEnvironmentTags,
    ])

  const displayName = (kind: 'human' | 'agent', id: string) =>
    candidatesByKey.get(`${kind}:${id}`)?.label ?? ''
  const draftMembersByKey = useMemo(
    () => new Map(draftMembers.map(member => [participantKey(member), member])),
    [draftMembers]
  )
  const executableDraftMembers = useMemo(() => {
    const choices = []
    for (const member of draftMembers) {
      const key = participantKey(member)
      const entry = candidatesByKey.get(key)
      if (key !== draftLeader && entry?.label) choices.push(entry)
    }
    return choices
  }, [candidatesByKey, draftLeader, draftMembers])

  const updateMemberResponsibility = (candidate: GroupCandidate, responsibility: string) => {
    const member = draftMembersByKey.get(candidate.value)
    if (!member) return
    setDraftMembers(current =>
      current.map(row =>
        participantKey(row) === candidate.value ? { ...row, responsibility } : row
      )
    )
    setDraftStages(current => updateMemberStages(current, member, responsibility))
  }

  const updateMemberSelection = (candidate: (typeof candidates)[number], selected: boolean) => {
    const identity = `${candidate.kind}:${candidate.id}`
    setDraftMembers(current => {
      if (selected) {
        return current.some(member => member.kind === candidate.kind && member.id === candidate.id)
          ? current
          : [
              ...current,
              {
                kind: candidate.kind,
                id: candidate.id,
                responsibility: '',
              },
            ]
      }
      return current.filter(member => member.kind !== candidate.kind || member.id !== candidate.id)
    })
    if (!selected && draftLeader === identity) {
      const replacement = draftMembers.find(member => `${member.kind}:${member.id}` !== identity)
      setDraftLeader(replacement ? `${replacement.kind}:${replacement.id}` : '')
    }
    if (!selected) {
      setDraftStages(current =>
        current.map(stage =>
          stage.assignee?.kind === candidate.kind && stage.assignee.id === candidate.id
            ? { ...stage, assignee: null }
            : stage
        )
      )
    }
  }

  const updateCreateMemberSelection = (
    candidate: (typeof candidates)[number],
    selected: boolean
  ) => {
    setCreateMembers(current => {
      if (selected) {
        return current.some(member => member.kind === candidate.kind && member.id === candidate.id)
          ? current
          : [
              ...current,
              {
                kind: candidate.kind,
                id: candidate.id,
                responsibility: '',
              },
            ]
      }
      return current.filter(member => member.kind !== candidate.kind || member.id !== candidate.id)
    })
    if (selected && !leader && (!projectRoles || candidate.kind === 'agent')) {
      setLeader(candidate.value)
    }
  }

  const updateCreateMemberResponsibility = (
    candidate: (typeof candidates)[number],
    responsibility: string
  ) => {
    setCreateMembers(current =>
      current.map(member =>
        member.kind === candidate.kind && member.id === candidate.id
          ? { ...member, responsibility }
          : member
      )
    )
  }

  const insertRuleMention = (candidate: (typeof candidates)[number]) => {
    const textarea = ruleEditorRef.current
    const start = textarea?.selectionStart ?? draftInstructions.length
    const end = textarea?.selectionEnd ?? start
    const rawPrefix = draftInstructions.slice(0, start)
    const prefix = rawPrefix.endsWith('@') ? rawPrefix.slice(0, -1) : rawPrefix
    const suffix = draftInstructions.slice(end)
    const leadingSpace = prefix && !/\s$/.test(prefix) ? ' ' : ''
    const trailingSpace = suffix && /^\s/.test(suffix) ? '' : ' '
    const mention = `@${candidate.name}`
    const nextValue = `${prefix}${leadingSpace}${mention}${trailingSpace}${suffix}`
    const nextCaret = prefix.length + leadingSpace.length + mention.length + trailingSpace.length
    setDraftInstructions(nextValue)
    setMentionOpen(false)
    requestAnimationFrame(() => {
      textarea?.focus()
      textarea?.setSelectionRange(nextCaret, nextCaret)
    })
  }

  const addRequiredEnvironmentTag = () => {
    const nextTag = environmentTagInput.trim()
    if (!nextTag) return
    setDraftRequiredEnvironmentTags(current =>
      current.includes(nextTag) ? current : [...current, nextTag]
    )
    setEnvironmentTagInput('')
  }
  return {
    addCreatedAgent,
    addRequiredEnvironmentTag,
    agentActionBusy,
    agentActions,
    agentConfiguration,
    agentCreatorOpen,
    availableGroups: directory.availableGroups,
    canManage,
    candidates,
    candidatesByKey,
    collaborationGroupAgentId,
    commands,
    copyAgentOpen,
    copyableAgents,
    createMembers,
    currentUserId,
    description,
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
    executableDraftMembers,
    formOpen,
    groupAgentActions,
    groups: directory.groups,
    collectionState,
    insertRuleMention,
    leader,
    loadParticipants,
    locale,
    mentionOpen,
    messages,
    name,
    onDetailClose,
    participants,
    participantsPending,
    pendingRemoval,
    persistedMemberName,
    restoreGroupDraft,
    ruleEditorRef,
    saving,
    selectedGroup,
    selectedGroupId,
    setAgentActionBusy,
    setAgentCreatorOpen,
    setCopyAgentOpen,
    setCreateMembers,
    setDescription,
    setDraftDescription,
    setDraftInstructions,
    setDraftLeader,
    setDraftMembers,
    setDraftName,
    setDraftRequiredEnvironmentTags,
    setDraftStages,
    setEnvironmentTagInput,
    setError,
    setFormOpen,
    setLeader,
    setMentionOpen,
    setName,
    setPendingRemoval,
    setSaving,
    setSelectedGroupId,
    showGroupCollection,
    projectRoles,
    fixedLeader: Boolean(initialLeaderAgentId || (workspace && projectRoles && leader && formOpen)),
    templateStore,
    translate,
    updateCreateMemberResponsibility,
    updateCreateMemberSelection,
    updateMemberResponsibility,
    updateMemberSelection,
    withCandidateName,
    workspace,
  }
}

export type GroupConfigurationModel = ReturnType<typeof useGroupConfiguration>
