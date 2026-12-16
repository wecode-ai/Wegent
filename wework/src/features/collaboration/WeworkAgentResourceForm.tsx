import {
  getDefaultRuntimeProvider,
  getRuntimeProviderByShell,
  listRuntimeProviders,
  resolveRuntimeProvider,
} from '@/providers'
import { Button } from '@/components/ui/button'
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
  type AgentMcpDraft,
  agentMcpDraft,
  AgentPromptEditor,
  agentEditorMessages,
  agentPluginBinding,
  createAgentResourceName,
  resolveAgentPromptCapabilityReferences,
  resolveAgentSkillBindings,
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
const SELECT_AT_RUNTIME = { mode: 'user_select' } as const
const EMPTY_SKILLS: UnifiedSkill[] = []
const EMPTY_PLUGIN_REFS: AgentResourceDetail['plugins'] = []
const skillId = (skill: { id: number }) => String(skill.id)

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
  const { t, i18n } = useTranslation('common')
  const copy = agentEditorMessages[i18n.language.startsWith('zh') ? 'zh-CN' : 'en']
  const editing = editingTeamId != null
  const [selectedNamespace, setSelectedNamespace] = useState(namespace)
  const [name, setName] = useState(createAgentResourceName)
  const [displayName, setDisplayName] = useState('')
  const [description, setDescription] = useState('')
  const [category, setCategory] = useState('other')
  const [runtime, setRuntime] = useState<UnifiedAgentRuntime>(
    () => getDefaultRuntimeProvider().shellType
  )
  const runtimeProvider = getRuntimeProviderByShell(runtime) ?? resolveRuntimeProvider(undefined)
  const instanceBound = runtimeProvider.capabilities.isInstanceBound
  const supportsPlugins = runtimeProvider.capabilities.supportsAgentPlugins
  const routing = useAgentRouting(api, runtimeProvider.id, projectId, { defer: true })
  const runtimeSettings = useAgentRuntimeSettings(routing)
  const loadRouting = routing.load
  // Reusable definitions have no provider instance until delegation. Preserve
  // both policies when editing a resource that already has a binding.
  const executionPolicy = editing ? routing.executionPolicy : SELECT_AT_RUNTIME
  const modelPolicy = editing ? routing.modelPolicy : SELECT_AT_RUNTIME
  const runtimeChoice =
    executionPolicy?.mode === 'user_select' && modelPolicy?.mode === 'user_select'
  const routingReady =
    runtimeChoice ||
    (routing.valid &&
      runtimeProvider.routingPolicy.validateAgentRouting({ executionPolicy, modelPolicy }))
  const [selectedCapabilityMode, setCapabilityMode] =
    useState<UnifiedAgentCapabilityMode>('follow_device')
  const [systemPrompt, setSystemPrompt] = useState('')
  const [mcpConfig, setMcpConfig] = useState<AgentMcpDraft>('{}')
  const [skillSelection, setSkillSelection] = useState<number[] | null>(null)
  const [selectedPluginIds, setSelectedPluginIds] = useState<string[]>([])
  const [capabilitiesActive, setCapabilitiesActive] = useState(false)
  const [previewActive, setPreviewActive] = useState(false)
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
  const loadingDetail = Boolean(
    editing && (!detailSnapshot.settled || detailSnapshot.status === 'loading')
  )
  const loadingSkills = !skillSnapshot.settled || skillSnapshot.status === 'loading'
  const loadingPlugins = Boolean(
    pluginsResource && (!pluginSnapshot.settled || pluginSnapshot.status === 'loading')
  )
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
    setDisplayName(detail.displayName.trim() || detail.name)
    setDescription(detail.description ?? '')
    setCategory(detail.category || 'other')
    if (detail.runtime) setRuntime(detail.runtime)
    setSystemPrompt(detail.systemPrompt)
    setMcpConfig(agentMcpDraft(detail.mcpServers ?? {}))
    setCapabilityMode(detail.capabilityMode)
    loadRouting(detail.executionPolicy, detail.modelPolicy)
    setSelectedPluginIds(detail.plugins.map(plugin => plugin.id))
  }
  const [saveOperation] = useState(createAgentResourceSaveOperation)
  const { saving, error } = useSyncExternalStore(
    saveOperation.subscribe,
    saveOperation.getSnapshot,
    saveOperation.getSnapshot
  )
  const setError = saveOperation.setError

  const catalogSkills = useMemo(() => skills.filter(skill => skill.visible !== false), [skills])
  const savedSkills = useMemo(
    () => resolveAgentSkillBindings(detail?.skills ?? [], catalogSkills),
    [detail, catalogSkills]
  )
  const [removedSkills, setRemovedSkills] = useState<Set<string>>(() => new Set())
  const retainedSkills = useMemo(
    () => savedSkills.retained.filter(skill => !removedSkills.has(skill.name)),
    [savedSkills, removedSkills]
  )
  // Bot skill references are keyed by name, including references inferred from the prompt.
  const retainedByName = useMemo(
    () => new Map(retainedSkills.map(skill => [skill.name, skill])),
    [retainedSkills]
  )
  const availableSkills = useMemo(
    () =>
      retainedByName.size
        ? catalogSkills.filter(skill => !retainedByName.has(skill.name))
        : catalogSkills,
    [catalogSkills, retainedByName]
  )
  const selectedSkillIds = skillSelection ?? savedSkills.selected
  const availablePlugins = useMemo(() => {
    const merged = new Map(plugins.map(plugin => [plugin.id, plugin]))
    detail?.plugins.forEach(plugin => merged.set(plugin.id, merged.get(plugin.id) ?? plugin))
    return [...merged.values()]
  }, [detail, plugins])
  const promptCapabilities = useMemo(
    () =>
      resolveAgentPromptCapabilityReferences(
        systemPrompt,
        availablePlugins,
        availableSkills,
        retainedByName
      ),
    [availablePlugins, availableSkills, retainedByName, systemPrompt]
  )
  const hasReferences = Boolean(
    promptCapabilities.pluginIds.size ||
    promptCapabilities.skillIds.size ||
    promptCapabilities.retainedSkillNames.size
  )
  const capabilityMode = hasReferences ? 'manual' : selectedCapabilityMode
  const deviceState = useCurrentAgentDevice(
    deviceApi,
    pluginApi,
    editing && previewActive && capabilityMode === 'follow_device'
  )
  const effectiveSelectedPluginSet = useMemo(
    () => new Set([...selectedPluginIds, ...promptCapabilities.pluginIds]),
    [promptCapabilities.pluginIds, selectedPluginIds]
  )
  const effectiveSelectedSkillIds = useMemo(
    () => new Set([...selectedSkillIds, ...promptCapabilities.skillIds].map(String)),
    [promptCapabilities.skillIds, selectedSkillIds]
  )

  const saveAgent = async () => {
    const technicalName = name
    if (!routingReady || !executionPolicy || !modelPolicy) {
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
      description,
      category,
      namespace: detail?.namespace ?? selectedNamespace,
      capabilityMode,
      runtime,
      executionPolicy,
      modelPolicy,
      model: {
        name: routing.model?.cloud_model?.name ?? routing.model?.model_id ?? '',
        type: routing.model?.cloud_model?.type ?? 'runtime',
        namespace: routing.model?.cloud_model?.namespace,
      },
      systemPrompt,
      skills:
        capabilityMode === 'manual'
          ? [
              ...retainedSkills,
              ...availableSkills
                .filter(skill => effectiveSelectedSkillIds.has(skillId(skill)))
                .map(skill => ({
                  skillId: skill.id,
                  name: skill.name,
                  namespace: skill.namespace || 'default',
                  isPublic: skill.is_public,
                })),
            ]
          : [],
      plugins:
        capabilityMode === 'manual' && supportsPlugins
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
        formatOperationError(
          cause,
          editing
            ? t('workbench.agent_editor_save_failed')
            : t('workbench.agent_creator_create_failed')
        )
      )
    } finally {
      saveOperation.finish(token)
    }
  }

  const busy = saving || loadingDetail
  // A Shell this form cannot represent must not be silently rewritten on save.
  const unsupportedRuntime = Boolean(detail && !detail.runtime)
  // Older definitions can name a model without an explicit routing policy.
  // Describe the stored binding without rewriting it as a new policy on save.
  const savedRouting = detail && !routing.changed
  const deviceSummary =
    executionPolicy?.mode === 'user_select' || (savedRouting && !executionPolicy)
      ? copy.delegateChoice
      : runtimeSettings.environment.value
  const modelSummary =
    modelPolicy?.mode === 'user_select'
      ? copy.delegateChoice
      : savedRouting && !modelPolicy
        ? detail.model.name || copy.delegateChoice
        : runtimeSettings.model.value
  const fixedDevice = routing.executionPolicy?.mode === 'fixed'
  const fixedModel = routing.modelPolicy?.mode === 'fixed'
  const routingHint = fixedDevice
    ? fixedModel
      ? copy.fixedBoth
      : copy.fixedDevice
    : fixedModel
      ? copy.fixedModel
      : runtimeChoice
        ? copy.runtimeChoice
        : savedRouting
          ? copy.savedBinding
          : undefined
  const pluginConflict = !supportsPlugins && promptCapabilities.pluginIds.size > 0
  const pluginRemoval = !supportsPlugins && selectedPluginIds.length > 0
  const prompt = {
    label: copy.instructions,
    onChange: setSystemPrompt,
    placeholder: copy.instructionsPlaceholder,
    testId: 'wework-agent-system-prompt',
    value: systemPrompt,
  }
  const followDevice = capabilityMode === 'follow_device'
  const skillCount = effectiveSelectedSkillIds.size + retainedSkills.length
  const pluginCount = supportsPlugins ? effectiveSelectedPluginSet.size : 0

  return (
    <AgentFormDialog
      onAdvancedOpen={() => {
        setCapabilitiesActive(true)
        setPreviewActive(true)
      }}
      runtimeSettings={
        editing
          ? {
              ...runtimeSettings,
              label: `${copy.runtime} · ${runtimeProvider.label}`,
              environment: {
                ...runtimeSettings.environment,
                label: t('workbench.project_automation_device'),
                value: deviceSummary,
              },
              model: { ...runtimeSettings.model, value: modelSummary },
              hint: routingHint,
              error: routing.valid ? routing.error : runtimeSettings.error,
            }
          : undefined
      }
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
          {pluginConflict || pluginRemoval ? (
            <p
              className="text-sm text-destructive"
              role="alert"
              data-testid="wework-agent-plugin-warning"
            >
              {pluginConflict ? copy.pluginConflict : copy.pluginsRemoved}
            </p>
          ) : null}
        </>
      }
      advancedSummary={{
        description: followDevice ? copy.followHint : copy.manualHint,
        title: followDevice
          ? copy.follow
          : `${copy.manual} · ${t('workbench.skills_tab')} ${skillCount} · ${t('workbench.agent_creator_plugins')} ${pluginCount}`,
      }}
      busy={busy}
      capabilities={
        capabilityMode === 'manual' ? (
          <AgentCapabilitiesSelector
            busy={busy}
            loadingPlugins={loadingPlugins}
            loadingSkills={loadingSkills}
            onPluginChange={(pluginId, selected) => {
              setCapabilityMode('manual')
              setSelectedPluginIds(current =>
                selected ? [...current, pluginId] : current.filter(id => id !== pluginId)
              )
            }}
            onSkillChange={(skill, selected) => {
              setCapabilityMode('manual')
              setSkillSelection(current => {
                const ids = current ?? savedSkills.selected
                return selected ? [...ids, skill.id] : ids.filter(id => id !== skill.id)
              })
            }}
            retry={{
              label: t('workbench.retry'),
              skills: skillsResource.reload,
              plugins: pluginsResource?.reload,
            }}
            pluginError={pluginLoadError}
            pluginsEnabled={supportsPlugins}
            plugins={availablePlugins}
            selectedPluginIds={effectiveSelectedPluginSet}
            selectedSkillKeys={effectiveSelectedSkillIds}
            requiredPluginIds={promptCapabilities.pluginIds}
            requiredSkillKeys={new Set([...promptCapabilities.skillIds].map(String))}
            skillError={skillLoadError}
            skillHint={
              skillSnapshot.status === 'ready' && retainedSkills.length ? (
                <>
                  <p>{copy.retainedSkills}</p>
                  {retainedSkills.map(skill => (
                    <div key={skill.name} className="flex min-w-0 items-center gap-2">
                      <span className="flex-1 truncate">{skill.name}</span>
                      <Button
                        type="button"
                        variant="ghost"
                        size="sm"
                        data-testid={`wework-agent-retained-skill-remove-${skill.name}`}
                        disabled={saving || promptCapabilities.retainedSkillNames.has(skill.name)}
                        title={
                          promptCapabilities.retainedSkillNames.has(skill.name)
                            ? copy.referenceRequired
                            : undefined
                        }
                        onClick={() =>
                          setRemovedSkills(previous => new Set(previous).add(skill.name))
                        }
                      >
                        {t('workbench.agent_creator_remove')}
                      </Button>
                    </div>
                  ))}
                </>
              ) : undefined
            }
            skillKey={skillId}
            skills={availableSkills}
            testIdPrefix="wework-agent"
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
              skills: t('workbench.skills_tab'),
            }}
          />
        ) : null
      }
      description={
        detail?.botCount && detail.botCount > 1
          ? copy.leadOnly
          : editing
            ? t('workbench.agent_editor_description', '修改执行环境、模型和提示词。')
            : t('workbench.agent_creator_description', '定义智能体的职责，按需调整运行设置。')
      }
      introduction={{
        label: copy.introduction,
        value: description,
        placeholder: copy.introHint,
        onChange: setDescription,
        testId: 'wework-agent-description',
      }}
      category={{
        label: copy.category,
        value: category,
        options: Object.entries(copy.categories).map(([value, label]) => ({ value, label })),
        onChange: setCategory,
        testId: 'wework-agent-category',
      }}
      displayName={{
        label: t('workbench.agent_creator_display_name', '智能体名称'),
        onChange: setDisplayName,
        placeholder: t('workbench.agent_creator_display_name_placeholder', '代码评审'),
        testId: 'wework-agent-display-name',
        value: displayName,
      }}
      error={error || detailLoadError}
      retry={
        detailLoadError && detailResource
          ? { label: t('workbench.retry'), onClick: detailResource.reload }
          : undefined
      }
      capabilityMode={
        <AgentCapabilityModeSelector
          busy={busy}
          capabilityItems={deviceState.capabilityItems}
          capabilitySummary={deviceState.capabilitySummary}
          currentDevice={deviceState.currentDevice}
          followDisabledHint={hasReferences ? copy.referenceRequired : undefined}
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
            followDescription: copy.followHint,
            followTitle: copy.follow,
            loadingCapabilities: t(
              'workbench.agent_creator_loading_device_capabilities',
              '正在读取设备能力…'
            ),
            manualDescription: copy.manualHint,
            manualReady: copy.manualHint,
            manualTitle: copy.manual,
            title: t('workbench.agent_creator_capability_source', '能力来源'),
          }}
          loadingCapabilities={deviceState.loading}
          onChange={setCapabilityMode}
          testIdPrefix="wework-agent"
          value={capabilityMode}
        />
      }
      labels={{
        profile: copy.profile,
        advanced: copy.tools,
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
        editing ? (
          <AgentEnvironmentFields
            routing={routing}
            disabled={busy}
            label={t('workbench.project_automation_device')}
            prefix="wework-agent"
            fixedOnly={instanceBound}
          />
        ) : (
          <p className="text-sm text-text-secondary">{copy.runtimeChoice}</p>
        )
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
          if (!editing) return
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
        editing && (
          <AgentModelFields
            routing={routing}
            selectionOnly={instanceBound}
            disabled={busy}
            prefix="wework-agent"
          />
        )
      }
      namespace={detail?.namespace ?? selectedNamespace}
      onClose={onClose}
      onSave={() => void saveAgent()}
      owner={
        !editing && ownerOptions?.length
          ? {
              label: t('workbench.agent_creator_owner', '保存位置'),
              onChange: setSelectedNamespace,
              options: ownerOptions,
              testId: 'wework-agent-owner',
              value: selectedNamespace,
            }
          : undefined
      }
      ownerLabel={workspaceName}
      prompt={prompt}
      promptEditor={
        <>
          <AgentPromptEditor
            onFocus={() => setCapabilitiesActive(true)}
            busy={busy}
            field={prompt}
            reference={{
              label: supportsPlugins ? copy.reference : copy.referenceSkill,
              hint: copy.referenceHint,
            }}
            plugins={supportsPlugins ? availablePlugins : EMPTY_PLUGIN_REFS}
            skills={availableSkills}
            translate={(key, fallback, options) =>
              String(t(key, { ...options, defaultValue: fallback ?? key }))
            }
          />
          {detail?.supplementalInstructions && (
            <div className="mt-3 text-sm">
              <p className="font-medium">{t('workbench.agent_editor_supplemental_instructions')}</p>
              <p className="mt-1 whitespace-pre-wrap break-words text-text-secondary">
                {detail.supplementalInstructions}
              </p>
            </div>
          )}
        </>
      }
      saveDisabled={
        !routingReady ||
        unsupportedRuntime ||
        pluginConflict ||
        (editing && !detail) ||
        (capabilityMode === 'manual' &&
          capabilitiesActive &&
          (loadingSkills ||
            (supportsPlugins && loadingPlugins) ||
            (editing && Boolean(skillLoadError || (supportsPlugins && pluginLoadError)))))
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
