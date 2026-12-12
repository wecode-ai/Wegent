import {
  getDefaultRuntimeProvider,
  getRuntimeProviderByShell,
  listRuntimeProviders,
  resolveRuntimeProvider,
} from '@/providers'
import { formatOperationError } from '@/lib/operation-error'
import { useAgentRouting } from '@/features/collaboration/useAgentRouting'
import { AgentEnvironmentFields, AgentModelFields } from './AgentRoutingFields'
import { useAgentRuntimeSettings } from './useAgentRuntimeSettings'
import { useMemo, useState, useSyncExternalStore } from 'react'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { createAgentResourceSaveOperation } from './agentResourceSaveOperation'
import {
  AgentCapabilitiesSelector,
  AgentCapabilityModeSelector,
  AgentFormDialog,
  AgentPromptEditor,
  agentPluginBinding,
  createAgentResourceName,
  resolveAgentPromptCapabilityReferences,
  type ProjectAgentOwnerOption,
  type UnifiedAgentCapabilityMode,
} from '@wegent/collaboration'

import {
  type AgentResourceDetail,
  type createAgentResourceApi,
  type UnifiedAgentRuntime,
  type UnifiedAgentSpec,
} from '@/api/agentResources'
import type {
  ProjectPluginCatalogApi,
  WorkbenchServices,
} from '@/features/workbench/workbenchServices'
import { useTranslation } from '@/hooks/useTranslation'
import type { UnifiedSkill } from '@/types/api'
import { parseAgentMcpServers } from './agentFormModel'
import { useCurrentAgentDevice } from './useCurrentAgentDevice'

type AgentResourceApi = ReturnType<typeof createAgentResourceApi>
const EMPTY_SKILLS: UnifiedSkill[] = []
const EMPTY_PLUGIN_REFS: AgentResourceDetail['plugins'] = []
const EMPTY_SKILL_IDS: number[] = []

interface WeworkAgentResourceFormProps {
  projectId?: string
  api: AgentResourceApi
  /** Team id of the Agent resource to edit. Omit to create a new resource. */
  editingTeamId?: number
  deviceApi?: Pick<WorkbenchServices['deviceApi'], 'listDevices' | 'listSkills'>
  namespace: string
  onClose(): void
  onSaved(agent: { name: string; teamId: number }): Promise<void>
  ownerOptions?: ProjectAgentOwnerOption[]
  pluginApi?: ProjectPluginCatalogApi
  workspaceName: string
}

/** Resolve bound Skill names to catalog ids; refs written by older clients may lack ids. */
function boundSkillIds(detail: AgentResourceDetail, catalog: UnifiedSkill[]): number[] {
  return detail.skills
    .map(skill => skill.skillId || catalog.find(entry => entry.name === skill.name)?.id || 0)
    .filter(skillId => skillId > 0)
}

export function WeworkAgentResourceForm(props: WeworkAgentResourceFormProps) {
  const [owner, setOwner] = useState({ api: props.api, revision: 0 })
  if (owner.api !== props.api) setOwner({ api: props.api, revision: owner.revision + 1 })
  return (
    <AgentResourceFormContent
      key={JSON.stringify([owner.revision, props.projectId, props.editingTeamId, props.namespace])}
      {...props}
    />
  )
}

function AgentResourceFormContent({
  api,
  projectId,
  deviceApi,
  editingTeamId,
  namespace,
  onClose,
  onSaved,
  ownerOptions,
  pluginApi,
  workspaceName,
}: WeworkAgentResourceFormProps) {
  const { t } = useTranslation()
  const editing = editingTeamId != null
  const [selectedNamespace, setSelectedNamespace] = useState(namespace)
  const [name, setName] = useState(createAgentResourceName)
  const [displayName, setDisplayName] = useState('')
  const [runtime, setRuntime] = useState<UnifiedAgentRuntime>(
    () => getDefaultRuntimeProvider().shellType
  )
  const runtimeProvider = getRuntimeProviderByShell(runtime) ?? resolveRuntimeProvider(undefined)
  const instanceBound = runtimeProvider.capabilities.isInstanceBound
  const routing = useAgentRouting(api, runtimeProvider.id, projectId, {
    defer: true,
    creation: !editing,
  })
  const runtimeSettings = useAgentRuntimeSettings(routing)
  const loadRouting = routing.load
  const routingReady =
    routing.valid &&
    runtimeProvider.routingPolicy.validateAgentRouting({
      executionPolicy: routing.executionPolicy,
      modelPolicy: routing.modelPolicy,
    })
  const [selectedCapabilityMode, setCapabilityMode] =
    useState<UnifiedAgentCapabilityMode>('follow_device')
  const [systemPrompt, setSystemPrompt] = useState('')
  const [mcpConfig, setMcpConfig] = useState('{}')
  const [skillSelection, setSkillSelection] = useState<number[] | null>(null)
  const selectedSkillIds = skillSelection ?? EMPTY_SKILL_IDS
  const setSelectedSkillIds = (update: (current: number[]) => number[]) =>
    setSkillSelection(current => update(current ?? []))
  const [selectedPluginIds, setSelectedPluginIds] = useState<string[]>([])
  const [capabilitiesActive, setCapabilitiesActive] = useState(false)
  const deviceState = useCurrentAgentDevice(deviceApi, pluginApi, capabilitiesActive)
  const skillsResource = useMemo(
    () => createAsyncResource('agent-skills', () => api.listSkills()),
    [api]
  )
  const pluginsResource = useMemo(
    () =>
      pluginApi ? createAsyncResource('agent-plugins', () => pluginApi.listPlugins('')) : null,
    [pluginApi]
  )
  const detailResource = useMemo(
    () =>
      editingTeamId != null
        ? createAsyncResource(JSON.stringify(['agent', editingTeamId]), () =>
            api.getAgent(editingTeamId)
          )
        : null,
    [api, editingTeamId]
  )
  const skillSnapshot = useSyncExternalStore(
    capabilitiesActive ? skillsResource.subscribe : subscribeIdleResource,
    skillsResource.getSnapshot,
    skillsResource.getSnapshot
  )
  const pluginSnapshot = useSyncExternalStore(
    capabilitiesActive && pluginsResource ? pluginsResource.subscribe : subscribeIdleResource,
    pluginsResource?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  const detailSnapshot = useSyncExternalStore(
    detailResource?.subscribe ?? subscribeIdleResource,
    detailResource?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  const skills = skillSnapshot.data ?? EMPTY_SKILLS
  const plugins = pluginSnapshot.data ?? EMPTY_PLUGIN_REFS
  const detail = detailSnapshot.data ?? null
  const loadingDetail = Boolean(editing && !detailSnapshot.settled)
  const loadingSkills = !skillSnapshot.settled
  const loadingPlugins = Boolean(pluginsResource && !pluginSnapshot.settled)
  const detailLoadError =
    detailSnapshot.status === 'error'
      ? formatOperationError(detailSnapshot.error, t('workbench.agent_editor_load_failed'))
      : null
  const skillLoadError =
    skillSnapshot.status === 'error'
      ? formatOperationError(skillSnapshot.error, t('workbench.agent_creator_skills_load_failed'))
      : null
  const pluginLoadError =
    pluginSnapshot.status === 'error'
      ? formatOperationError(pluginSnapshot.error, t('workbench.agent_creator_plugins_load_failed'))
      : null
  const [initializedDetail, setInitializedDetail] = useState<AgentResourceDetail | null>(null)
  if (detail && initializedDetail !== detail) {
    setInitializedDetail(detail)
    setName(detail.name)
    setDisplayName(detail.displayName)
    if (detail.runtime) setRuntime(detail.runtime)
    setSystemPrompt(detail.systemPrompt)
    setMcpConfig(JSON.stringify(detail.mcpServers ?? {}, null, 2))
    setCapabilityMode(detail.capabilityMode)
    loadRouting(detail.executionPolicy, detail.modelPolicy)
    setSelectedPluginIds(detail.plugins.map(plugin => plugin.id))
  }
  if (detail && skillSelection === null && skillSnapshot.status === 'ready')
    setSkillSelection(boundSkillIds(detail, skills))
  const [saveOperation] = useState(createAgentResourceSaveOperation)
  const { saving, error } = useSyncExternalStore(
    saveOperation.subscribe,
    saveOperation.getSnapshot,
    saveOperation.getSnapshot
  )
  const setError = saveOperation.setError

  const availableSkills = useMemo(() => skills.filter(skill => skill.visible !== false), [skills])
  const selectedSkillSet = useMemo(() => new Set(selectedSkillIds), [selectedSkillIds])
  const availablePlugins = useMemo(() => {
    const merged = new Map(plugins.map(plugin => [plugin.id, plugin]))
    detail?.plugins.forEach(plugin => merged.set(plugin.id, merged.get(plugin.id) ?? plugin))
    return [...merged.values()]
  }, [detail, plugins])
  const selectedPluginSet = useMemo(() => new Set(selectedPluginIds), [selectedPluginIds])
  const promptCapabilities = useMemo(
    () => resolveAgentPromptCapabilityReferences(systemPrompt, availablePlugins, availableSkills),
    [availablePlugins, availableSkills, systemPrompt]
  )
  const capabilityMode =
    promptCapabilities.pluginIds.size || promptCapabilities.skillIds.size
      ? 'manual'
      : selectedCapabilityMode
  const effectiveSelectedPluginSet = useMemo(
    () => new Set([...selectedPluginSet, ...promptCapabilities.pluginIds]),
    [promptCapabilities.pluginIds, selectedPluginSet]
  )
  const effectiveSelectedSkillIds = useMemo(
    () => new Set([...selectedSkillSet, ...promptCapabilities.skillIds]),
    [promptCapabilities.skillIds, selectedSkillSet]
  )

  const saveAgent = async () => {
    const technicalName = name
    if (!routingReady || !routing.executionPolicy || !routing.modelPolicy) {
      setError(t('workbench.agent_creator_model_required', '请选择模型'))
      return
    }

    let mcpServers: Record<string, unknown> = {}
    try {
      if (capabilityMode === 'manual') {
        mcpServers = parseAgentMcpServers(mcpConfig)
      }
    } catch {
      setError(t('workbench.agent_creator_mcp_invalid', 'MCP 配置必须是有效的 JSON 对象'))
      return
    }

    const spec: UnifiedAgentSpec = {
      name: technicalName,
      displayName,
      namespace: detail?.namespace ?? selectedNamespace,
      capabilityMode,
      runtime,
      executionPolicy: routing.executionPolicy,
      modelPolicy: routing.modelPolicy,
      model: {
        name: routing.model?.cloud_model?.name ?? routing.model?.model_id ?? '',
        type: routing.model?.cloud_model?.type ?? 'runtime',
        namespace: routing.model?.cloud_model?.namespace,
      },
      systemPrompt,
      skills:
        capabilityMode === 'manual'
          ? !capabilitiesActive && detail
            ? detail.skills
            : availableSkills
                .filter(skill => effectiveSelectedSkillIds.has(skill.id))
                .map(skill => ({
                  skillId: skill.id,
                  name: skill.name,
                  namespace: skill.namespace || 'default',
                  isPublic: skill.is_public,
                }))
          : [],
      plugins:
        capabilityMode === 'manual' && runtimeProvider.capabilities.supportsAgentPlugins
          ? availablePlugins
              .filter(plugin => effectiveSelectedPluginSet.has(plugin.id))
              .map(agentPluginBinding)
          : [],
      mcpServers,
    }

    const token = saveOperation.begin()
    if (!token) return
    try {
      const saved = detail
        ? await api.updateAgent({ teamId: detail.teamId, botId: detail.botId }, spec)
        : await api.createAgent(spec)
      if (!saveOperation.owns(token)) return
      await onSaved({
        name: saved.displayName || saved.name,
        teamId: saved.id,
      })
    } catch (cause) {
      if (!saveOperation.owns(token)) return
      setError(
        cause instanceof Error
          ? cause.message
          : editing
            ? t('workbench.agent_editor_save_failed', '保存智能体失败')
            : t('workbench.agent_creator_create_failed', '创建智能体失败')
      )
    } finally {
      saveOperation.finish(token)
    }
  }

  const busy = saving || loadingDetail
  // A Shell this form cannot represent must not be silently rewritten on save.
  const unsupportedRuntime = Boolean(detail && !detail.runtime)

  const formError = error || detailLoadError

  return (
    <AgentFormDialog
      onAdvancedOpen={() => setCapabilitiesActive(true)}
      runtimeSettings={runtimeSettings}
      advanced={
        <>
          {unsupportedRuntime ? (
            <p
              className="rounded-lg bg-destructive/10 px-3 py-2 text-sm text-destructive wework:bg-red-500/10 wework:text-red-500"
              data-testid="wework-agent-resource-form-unsupported"
              role="alert"
            >
              {t(
                'workbench.agent_editor_unsupported_runtime',
                '这个智能体使用此表单不支持的执行器，请在 Wegent 资源库中修改。'
              )}
              {` (${detail?.shellName || 'unknown'})`}
            </p>
          ) : null}
        </>
      }
      advancedSummary={{
        description:
          capabilityMode === 'follow_device'
            ? t(
                'workbench.agent_creator_follow_device_description',
                '运行时自动使用执行设备上当前用户已有的插件、Skill、MCP 和本地操作能力。'
              )
            : t(
                'workbench.agent_creator_manual_description',
                '将所选插件、Skill 和 MCP 保存到智能体，运行前自动同步到执行设备。'
              ),
        title:
          capabilityMode === 'follow_device'
            ? t('workbench.agent_creator_follow_device_summary', '使用环境能力')
            : t('workbench.agent_creator_manual_summary', '自定义能力'),
      }}
      busy={busy}
      capabilities={
        capabilityMode === 'manual' ? (
          <AgentCapabilitiesSelector
            busy={busy}
            collapsible={false}
            loadingPlugins={loadingPlugins}
            loadingSkills={loadingSkills}
            onPluginChange={(pluginId, selected) =>
              setSelectedPluginIds(current =>
                selected ? [...current, pluginId] : current.filter(id => id !== pluginId)
              )
            }
            onSkillChange={(skill, selected) =>
              setSelectedSkillIds(current =>
                selected ? [...current, skill.id] : current.filter(skillId => skillId !== skill.id)
              )
            }
            pluginError={pluginLoadError}
            pluginsEnabled={runtimeProvider.capabilities.supportsAgentPlugins}
            plugins={availablePlugins}
            selectedPluginIds={effectiveSelectedPluginSet}
            selectedSkillKeys={new Set([...effectiveSelectedSkillIds].map(String))}
            requiredPluginIds={promptCapabilities.pluginIds}
            requiredSkillKeys={new Set([...promptCapabilities.skillIds].map(String))}
            skillError={skillLoadError}
            skillKey={skill => String(skill.id)}
            skills={availableSkills}
            testIdPrefix="wework-agent"
            title={t('workbench.agent_creator_configured_capabilities', '随智能体配置')}
            labels={{
              add: t('workbench.agent_creator_add', '添加'),
              loadingPlugins: t('workbench.agent_creator_plugins_loading', '正在加载插件…'),
              loadingSkills: t('workbench.agent_creator_skills_loading', '正在加载 Skill…'),
              noneSelected: t('workbench.agent_creator_none_selected', '暂未添加'),
              noPlugins: t('workbench.agent_creator_no_plugins', '当前没有可用插件'),
              noSkills: t('workbench.agent_creator_no_skills', '当前执行器没有可用 Skill'),
              plugins: t('workbench.agent_creator_plugins', '插件'),
              pluginsUnavailable: t(
                'workbench.agent_creator_plugins_codex_only',
                '插件目前仅支持 Codex 执行器'
              ),
              remove: t('workbench.agent_creator_remove', '移除'),
              fromPrompt: t('workbench.agent_creator_from_prompt', '来自提示词'),
              sourceCloud: t('workbench.agent_creator_source_cloud', '云端'),
              sourceLocal: t('workbench.agent_creator_source_local', '本机'),
              sourceLocalCloud: t('workbench.agent_creator_source_local_cloud', '本机与云端'),
              searchPlugins: t('workbench.agent_creator_search_plugins', '搜索插件'),
              searchSkills: t('workbench.agent_creator_search_skills', '搜索 Skill'),
              skills: 'Skill',
            }}
          />
        ) : null
      }
      description={
        editing
          ? t('workbench.agent_editor_description', '修改执行环境、模型和提示词。')
          : t('workbench.agent_creator_description', '定义智能体的职责，按需调整运行设置。')
      }
      displayName={{
        label: t('workbench.agent_creator_display_name', '智能体名称'),
        onChange: setDisplayName,
        placeholder: t('workbench.agent_creator_display_name_placeholder', '代码评审'),
        testId: 'wework-agent-display-name',
        value: displayName,
      }}
      error={formError}
      capabilityMode={
        <AgentCapabilityModeSelector
          busy={busy}
          capabilityItems={deviceState.capabilityItems}
          capabilitySummary={deviceState.capabilitySummary}
          currentDevice={deviceState.currentDevice}
          labels={{
            devicePreviewHint: t(
              'workbench.agent_creator_device_preview_hint',
              '实际能力以任务运行设备为准，换设备后可能不同。'
            ),
            devicePreviewTitle: t('workbench.agent_creator_device_preview_title', '当前设备预览'),
            devicePreviewUnavailable: t(
              'workbench.agent_creator_device_preview_unavailable',
              '将在任务运行时读取设备能力'
            ),
            followDescription: t(
              'workbench.agent_creator_follow_device_description',
              '运行时自动使用执行设备上当前用户已有的插件、Skill、MCP 和本地操作能力。'
            ),
            followTitle: t('workbench.agent_creator_follow_device_title', '跟随运行设备（推荐）'),
            loadingCapabilities: t(
              'workbench.agent_creator_loading_device_capabilities',
              '正在读取设备能力…'
            ),
            manualDescription: t(
              'workbench.agent_creator_manual_description',
              '将所选插件、Skill 和 MCP 保存到智能体，运行前自动同步到执行设备。'
            ),
            manualReady: t(
              'workbench.agent_creator_manual_ready',
              '系统会确保执行设备具备以下能力后再开始任务。'
            ),
            manualTitle: t('workbench.agent_creator_manual_title', '固定智能体能力'),
            title: t('workbench.agent_creator_capability_source', '能力来源'),
          }}
          loadingCapabilities={deviceState.loading}
          onChange={setCapabilityMode}
          testIdPrefix="wework-agent"
          value={capabilityMode}
        />
      }
      labels={{
        advanced: t('workbench.agent_creator_advanced', '高级设置'),
        advancedDescription: t(
          'workbench.agent_creator_advanced_description',
          'MCP 与其他运行参数'
        ),
        cancel: t('workbench.cancel', '取消'),
        close: t('workbench.close', '关闭'),
        owner: t('workbench.agent_creator_owner', '保存位置'),
      }}
      loading={loadingDetail}
      loadingLabel={t('workbench.agent_editor_loading', '正在加载智能体配置…')}
      mcp={
        capabilityMode === 'manual'
          ? {
              label: 'MCP',
              onChange: setMcpConfig,
              placeholder: '{"server":{"command":"node","args":["server.mjs"]}}',
              testId: 'wework-agent-mcp',
              value: mcpConfig,
            }
          : undefined
      }
      executionControl={
        <AgentEnvironmentFields
          routing={routing}
          disabled={saving || loadingDetail}
          prefix="wework-agent"
          fixedOnly={instanceBound}
        />
      }
      runtime={{
        label: t('workbench.agent_creator_runtime'),
        value: runtime,
        testId: 'wework-agent-runtime',
        options: listRuntimeProviders().map(provider => ({
          value: provider.shellType,
          label: provider.label,
        })),
        onChange: value => {
          const nextProvider = getRuntimeProviderByShell(value)
          if (!nextProvider) return
          if (nextProvider.shellType === runtime) return
          setRuntime(nextProvider.shellType)
          if (
            nextProvider.capabilities.isInstanceBound &&
            routing.executionPolicy?.mode !== 'fixed'
          ) {
            routing.setExecutionPolicy(null)
          } else if (!nextProvider.capabilities.isInstanceBound && !routing.executionPolicy) {
            routing.setExecutionPolicy({ mode: 'project_pool' })
          }
          routing.setModelMode('fixed')
          routing.setModel(null)
        },
      }}
      modelControl={
        <AgentModelFields
          routing={routing}
          selectionOnly={instanceBound}
          disabled={saving || loadingDetail}
          prefix="wework-agent"
        />
      }
      namespace={detail?.namespace ?? selectedNamespace}
      onClose={onClose}
      onSave={() => void saveAgent()}
      owner={
        !editing && ownerOptions?.length
          ? {
              label: t('workbench.agent_creator_owner', '保存位置'),
              onChange: setSelectedNamespace,
              options: ownerOptions.map(option => ({
                label: option.label,
                value: option.namespace,
              })),
              testId: 'wework-agent-owner',
              value: selectedNamespace,
            }
          : undefined
      }
      ownerLabel={
        ownerOptions?.find(option => option.namespace === selectedNamespace)?.label ?? workspaceName
      }
      prompt={{
        label: t('workbench.agent_creator_prompt', '提示词'),
        onChange: value => {
          setSystemPrompt(value)
          const references = resolveAgentPromptCapabilityReferences(
            value,
            availablePlugins,
            availableSkills
          )
          if (references.pluginIds.size || references.skillIds.size) setCapabilityMode('manual')
        },
        placeholder: t(
          'workbench.agent_creator_prompt_placeholder',
          '定义智能体职责、约束和输出要求'
        ),
        testId: 'wework-agent-system-prompt',
        value: systemPrompt,
      }}
      promptEditor={
        <AgentPromptEditor
          onFocus={() => setCapabilitiesActive(true)}
          busy={busy}
          field={{
            label: t('workbench.agent_creator_prompt', '提示词'),
            onChange: value => {
              setSystemPrompt(value)
              const references = resolveAgentPromptCapabilityReferences(
                value,
                availablePlugins,
                availableSkills
              )
              if (references.pluginIds.size || references.skillIds.size) setCapabilityMode('manual')
            },
            placeholder: t(
              'workbench.agent_creator_prompt_placeholder',
              '定义智能体职责、约束和输出要求'
            ),
            testId: 'wework-agent-system-prompt',
            value: systemPrompt,
          }}
          plugins={availablePlugins}
          skills={availableSkills}
          translate={(key, fallback, options) =>
            String(t(key, { ...options, defaultValue: fallback ?? key }))
          }
        />
      }
      saveDisabled={
        !routingReady ||
        unsupportedRuntime ||
        (editing && !detail) ||
        (capabilityMode === 'manual' &&
          capabilitiesActive &&
          (loadingSkills ||
            loadingPlugins ||
            (editing && Boolean(skillLoadError || pluginLoadError))))
      }
      saveLabel={
        editing
          ? t('workbench.agent_editor_save', '保存')
          : t('workbench.agent_creator_create', '创建智能体')
      }
      savingLabel={
        editing
          ? t('workbench.agent_editor_saving', '保存中…')
          : t('workbench.agent_creator_creating', '创建中…')
      }
      testIds={{
        backdrop: 'wework-agent-resource-creator-backdrop',
        close: 'wework-agent-resource-creator-close',
        dialog: 'wework-agent-resource-creator',
        error: 'wework-agent-resource-creator-error',
        save: 'wework-agent-resource-create',
      }}
      title={
        editing
          ? t('workbench.agent_editor_title', '编辑智能体')
          : t('workbench.agent_creator_title', '新建智能体')
      }
    />
  )
}
