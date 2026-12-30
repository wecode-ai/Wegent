import { useMemo, useState, useSyncExternalStore } from 'react'
import {
  createAsyncResource,
  getIdleResourceSnapshot,
  subscribeIdleResource,
} from '@wegent/chat-core/async-resource'
import { createAgentResourceSaveOperation } from './agentResourceSaveOperation'
import { AgentCapabilitiesSelector } from './AgentCapabilitiesSelector'
import { AgentCapabilityModeSelector } from './AgentCapabilityModeSelector'
import { AgentFormDialog } from './AgentFormDialog'
import { AgentPromptEditor } from './AgentPromptEditor'
import { agentEditorMessages } from './agentEditorMessages'
import { createAgentResourceName } from './resourceName'
import { resolveAgentPromptCapabilityReferences } from './agentPromptReferences'
import {
  agentPluginBinding,
  parseAgentMcpServers,
  type AgentMcpDraft,
  type UnifiedAgentCapabilityMode,
  type UnifiedAgentPluginRef,
  type UnifiedAgentRuntime,
  type UnifiedAgentDefinition,
} from './types'
import type { ProjectAgentOwnerOption } from '../project-agent-config/types'
import type { AgentResourceSkill, CreatedAgentResource } from './agentResourceApi'
import { creatorMessages } from './creatorMessages'

import { agentDefinitionRouting } from './runnerRouting'
const EMPTY_SKILLS: AgentResourceSkill[] = []
const EMPTY_PLUGIN_REFS: UnifiedAgentPluginRef[] = []
const skillId = (skill: { id: number }) => String(skill.id)

interface CreatorProps {
  projectId?: string
  namespace: string
  workspaceName: string
  ownerOptions?: ProjectAgentOwnerOption[]
  onClose(): void
  onCreated(agent: { name: string; teamId: number }): Promise<void>
  api: {
    listSkills(): Promise<AgentResourceSkill[]>
    createAgent(spec: UnifiedAgentDefinition): Promise<CreatedAgentResource>
  }
  pluginApi?: {
    listPlugins(projectId: string): Promise<UnifiedAgentPluginRef[]>
  }
  language: string
  prefix: string
  formatError(error: unknown, fallback: string): string
  translate: import('../i18n').CollaborationTranslate
}

const runtimes = [
  { value: 'Codex', label: 'Codex' },
  { value: 'ClaudeCode', label: 'Claude Code' },
  { value: 'ACP', label: 'ACP' },
] as const

export function AgentResourceCreator(props: CreatorProps) {
  const [owner, setOwner] = useState({ api: props.api, revision: 0 })
  if (owner.api !== props.api) setOwner({ api: props.api, revision: owner.revision + 1 })
  return (
    <CreatorContent
      key={JSON.stringify([owner.revision, props.projectId, props.namespace])}
      {...props}
    />
  )
}

function CreatorContent({
  api,
  pluginApi,
  namespace,
  workspaceName,
  ownerOptions,
  onClose,
  onCreated,
  language,
  prefix,
  formatError,
  translate,
}: CreatorProps) {
  const locale = language.startsWith('zh') ? 'zh-CN' : 'en'
  const copy = agentEditorMessages[locale]
  const labels = creatorMessages[locale]
  const [selectedNamespace, setSelectedNamespace] = useState(namespace)
  const [name] = useState(createAgentResourceName)
  const [displayName, setDisplayName] = useState('')
  const [description, setDescription] = useState('')
  const [category, setCategory] = useState('other')
  const [runtime, setRuntime] = useState<UnifiedAgentRuntime>('Codex')
  const supportsPlugins = runtime === 'Codex'
  const [selectedCapabilityMode, setCapabilityMode] =
    useState<UnifiedAgentCapabilityMode>('follow_device')
  const [systemPrompt, setSystemPrompt] = useState('')
  const [mcpConfig, setMcpConfig] = useState<AgentMcpDraft>('{}')
  const [selectedSkillIds, setSkillSelection] = useState<number[]>([])
  const [selectedPluginIds, setSelectedPluginIds] = useState<string[]>([])
  const [capabilitiesActive, setCapabilitiesActive] = useState(false)
  const skillsResource = useMemo(
    () => createAsyncResource('agent-skills', () => api.listSkills()),
    [api]
  )
  const pluginsResource = useMemo(
    () =>
      pluginApi ? createAsyncResource('agent-plugins', () => pluginApi.listPlugins('')) : null,
    [pluginApi]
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
  const skills = skillSnapshot.data ?? EMPTY_SKILLS
  const availablePlugins = pluginSnapshot.data ?? EMPTY_PLUGIN_REFS
  const loadingSkills = !skillSnapshot.settled || skillSnapshot.status === 'loading'
  const loadingPlugins = Boolean(
    pluginsResource && (!pluginSnapshot.settled || pluginSnapshot.status === 'loading')
  )
  const skillLoadError =
    skillSnapshot.status === 'error'
      ? formatError(skillSnapshot.error, labels.skills_load_failed)
      : null
  const pluginLoadError =
    pluginSnapshot.status === 'error'
      ? formatError(pluginSnapshot.error, labels.plugins_load_failed)
      : null
  const [saveOperation] = useState(createAgentResourceSaveOperation)
  const { saving, error } = useSyncExternalStore(
    saveOperation.subscribe,
    saveOperation.getSnapshot,
    saveOperation.getSnapshot
  )
  const setError = saveOperation.setError

  const availableSkills = useMemo(() => skills.filter(skill => skill.visible !== false), [skills])

  const promptCapabilities = useMemo(
    () => resolveAgentPromptCapabilityReferences(systemPrompt, availablePlugins, availableSkills),
    [availablePlugins, availableSkills, systemPrompt]
  )
  const hasReferences = Boolean(
    promptCapabilities.pluginIds.size || promptCapabilities.skillIds.size
  )
  const capabilityMode = hasReferences ? 'manual' : selectedCapabilityMode
  const effectiveSelectedPluginSet = useMemo(
    () => new Set([...selectedPluginIds, ...promptCapabilities.pluginIds]),
    [promptCapabilities.pluginIds, selectedPluginIds]
  )
  const effectiveSelectedSkillIds = useMemo(
    () => new Set([...selectedSkillIds, ...promptCapabilities.skillIds].map(String)),
    [promptCapabilities.skillIds, selectedSkillIds]
  )

  const saveAgent = async () => {
    let mcpServers: Record<string, unknown> = {}
    try {
      if (capabilityMode === 'manual') {
        mcpServers = parseAgentMcpServers(mcpConfig)
      }
    } catch {
      setError(labels.mcp_invalid)
      return
    }

    const spec: UnifiedAgentDefinition = {
      name,
      displayName,
      description,
      category,
      namespace: selectedNamespace,
      capabilityMode,
      runtime,
      ...agentDefinitionRouting(),
      model: { name: '' },
      systemPrompt,
      skills:
        capabilityMode === 'manual'
          ? availableSkills
              .filter(skill => effectiveSelectedSkillIds.has(skillId(skill)))
              .map(skill => ({
                skillId: skill.id,
                name: skill.name,
                namespace: skill.namespace || 'default',
                isPublic: skill.is_public,
              }))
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
      const saved = await api.createAgent(spec)
      if (!saveOperation.owns(token)) return
      await onCreated({
        name: saved.displayName || saved.name,
        teamId: saved.id,
      })
    } catch (cause) {
      if (!saveOperation.owns(token)) return
      setError(formatError(cause, labels.create_failed))
    } finally {
      saveOperation.finish(token)
    }
  }

  const busy = saving
  const pluginConflict = !supportsPlugins && promptCapabilities.pluginIds.size > 0
  const pluginRemoval = !supportsPlugins && selectedPluginIds.length > 0
  const prompt = {
    label: copy.instructions,
    onChange: setSystemPrompt,
    placeholder: copy.instructionsPlaceholder,
    testId: `${prefix}-system-prompt`,
    value: systemPrompt,
  }
  const followDevice = capabilityMode === 'follow_device'
  const skillCount = effectiveSelectedSkillIds.size
  const pluginCount = supportsPlugins ? effectiveSelectedPluginSet.size : 0

  return (
    <AgentFormDialog
      onAdvancedOpen={() => {
        setCapabilitiesActive(true)
      }}
      advanced={
        pluginConflict || pluginRemoval ? (
          <p
            className="text-sm text-destructive"
            role="alert"
            data-testid={`${prefix}-plugin-warning`}
          >
            {pluginConflict ? copy.pluginConflict : copy.pluginsRemoved}
          </p>
        ) : null
      }
      advancedSummary={{
        description: followDevice ? copy.followHint : copy.manualHint,
        title: followDevice
          ? copy.follow
          : `${copy.manual} · ${labels.skills_tab} ${skillCount} · ${labels.plugins} ${pluginCount}`,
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
              setSkillSelection(ids =>
                selected ? [...ids, skill.id] : ids.filter(id => id !== skill.id)
              )
            }}
            retry={{
              label: labels.retry,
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
            skillKey={skillId}
            skills={availableSkills}
            testIdPrefix={prefix}
            labels={{
              add: labels.add,
              loadingPlugins: labels.plugins_loading,
              loadingSkills: labels.skills_loading,
              noneSelected: labels.none_selected,
              noPlugins: labels.no_plugins,
              noSkills: labels.no_skills,
              plugins: labels.plugins,
              pluginsUnavailable: labels.plugins_codex_only,
              remove: labels.remove,
              fromPrompt: labels.from_prompt,
              sourceCloud: labels.source_cloud,
              sourceLocal: labels.source_local,
              sourceLocalCloud: labels.source_local_cloud,
              searchPlugins: labels.search_plugins,
              searchSkills: labels.search_skills,
              skills: labels.skills_tab,
            }}
          />
        ) : null
      }
      description={labels.description}
      introduction={{
        label: copy.introduction,
        value: description,
        placeholder: copy.introHint,
        onChange: setDescription,
        testId: `${prefix}-description`,
      }}
      category={{
        label: copy.category,
        value: category,
        options: Object.entries(copy.categories).map(([value, label]) => ({
          value,
          label,
        })),
        onChange: setCategory,
        testId: `${prefix}-category`,
      }}
      displayName={{
        label: labels.display_name,
        onChange: setDisplayName,
        placeholder: labels.display_name_placeholder,
        testId: `${prefix}-display-name`,
        value: displayName,
      }}
      error={error}
      capabilityMode={
        <AgentCapabilityModeSelector
          busy={busy}
          followDisabledHint={hasReferences ? copy.referenceRequired : undefined}
          labels={{
            devicePreviewHint: labels.device_preview_hint,
            devicePreviewTitle: labels.device_preview_title,
            devicePreviewUnavailable: labels.device_preview_unavailable,
            followDescription: copy.followHint,
            followTitle: copy.follow,
            loadingCapabilities: labels.loading_device_capabilities,
            manualDescription: copy.manualHint,
            manualReady: copy.manualHint,
            manualTitle: copy.manual,
            title: labels.capability_source,
          }}
          onChange={setCapabilityMode}
          testIdPrefix={prefix}
          value={capabilityMode}
        />
      }
      labels={{
        profile: copy.profile,
        advanced: copy.tools,
        advancedDescription: labels.advanced_description,
        cancel: labels.cancel,
        close: labels.close,
        owner: labels.owner,
      }}
      mcp={
        capabilityMode === 'manual'
          ? {
              label: 'MCP',
              onChange: setMcpConfig,
              placeholder: '{"server":{"command":"node","args":["server.mjs"]}}',
              testId: `${prefix}-mcp`,
              value: mcpConfig,
            }
          : undefined
      }
      executionControl={<p className="text-sm text-text-secondary">{copy.runtimeChoice}</p>}
      runtime={{
        label: labels.runtime,
        value: runtime,
        testId: `${prefix}-runtime`,
        options: [...runtimes],
        onChange: value => {
          const next = runtimes.find(item => item.value === value)
          if (next) setRuntime(next.value)
        },
      }}
      namespace={selectedNamespace}
      onClose={onClose}
      onSave={() => void saveAgent()}
      owner={
        ownerOptions?.length
          ? {
              label: labels.owner,
              onChange: setSelectedNamespace,
              options: ownerOptions,
              testId: `${prefix}-owner`,
              value: selectedNamespace,
            }
          : undefined
      }
      ownerLabel={workspaceName}
      prompt={prompt}
      promptEditor={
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
          translate={translate}
        />
      }
      saveDisabled={
        pluginConflict ||
        (capabilityMode === 'manual' &&
          capabilitiesActive &&
          (loadingSkills || (supportsPlugins && loadingPlugins)))
      }
      saveLabel={labels.create}
      savingLabel={labels.creating}
      testIds={{
        backdrop: `${prefix}-resource-creator-backdrop`,
        close: `${prefix}-resource-creator-close`,
        dialog: `${prefix}-resource-creator`,
        error: `${prefix}-resource-creator-error`,
        save: `${prefix}-resource-create`,
      }}
      title={labels.title}
    />
  )
}
