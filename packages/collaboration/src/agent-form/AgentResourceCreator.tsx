import { useAssistantImport, type AssistantLoader } from './AgentTemplatePicker'
import { templateCapabilityNeeds, type AgentTemplate } from './agentTemplate'
import {
  createAgentSkillCatalog,
  createAgentPluginCatalog,
  type AgentPluginCatalogApi,
  validateTemplateBindings,
  type AgentSkillCatalogApi,
} from './agentTemplateBindings'
import type { ReactNode } from 'react'
import { useMemo, useState, useSyncExternalStore } from 'react'
import { getIdleResourceSnapshot, subscribeIdleResource } from '@wegent/chat-core/async-resource'
import { createAgentResourceSaveOperation } from './agentResourceSaveOperation'
import { AgentCapabilitiesSelector } from './AgentCapabilitiesSelector'
import { AgentCapabilityModeSelector } from './AgentCapabilityModeSelector'
import { AgentFormDialog } from './AgentFormDialog'
import { AgentPromptEditor } from './AgentPromptEditor'
import { agentEditorMessages } from './agentEditorMessages'
import { createAgentResourceName } from './resourceName'
import { createAgentPromptResolver } from './agentPromptReferences'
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
  loadAssistants?: AssistantLoader
  publish?: {
    template: AgentTemplate
    namespace: string
    destination(busy: boolean): ReactNode
    disabled: boolean
    saveLabel: string
    validate(): Promise<boolean>
    setBusy(busy: boolean): void
    managePlugins?(): void
  }
  projectId?: string
  namespace: string
  workspaceName: string
  ownerOptions?: ProjectAgentOwnerOption[]
  onClose(): void
  onCreated(agent: { name: string; teamId: number }): Promise<void>
  api: AgentSkillCatalogApi & {
    createAgent(spec: UnifiedAgentDefinition): Promise<CreatedAgentResource>
  }
  pluginApi?: AgentPluginCatalogApi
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
  loadAssistants,
  publish,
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
  const [ownerNamespace, setSelectedNamespace] = useState(namespace)
  const selectedNamespace = publish?.namespace ?? ownerNamespace
  const [name] = useState(createAgentResourceName)
  const [template, setTemplate] = useState(publish?.template)
  const [description, setDescription] = useState('')
  const [category, setCategory] = useState('other')
  const [runtime, setRuntime] = useState<UnifiedAgentRuntime>('Codex')
  const supportsPlugins = runtime === 'Codex'
  const [selectedCapabilityMode, setCapabilityMode] = useState<UnifiedAgentCapabilityMode>(
    publish ? 'manual' : 'follow_device'
  )
  const [mcpConfig, setMcpConfig] = useState<AgentMcpDraft>('{}')
  const [selectedSkillIds, setSkillSelection] = useState<number[]>([])
  const [selectedPluginIds, setSelectedPluginIds] = useState<string[]>([])
  const [capabilitiesActive, setCapabilitiesActive] = useState(false)
  const needs = useMemo(() => templateCapabilityNeeds(template), [template])
  const readSkills = capabilitiesActive || needs.skills
  const readPlugins = supportsPlugins && (capabilitiesActive || needs.plugins)
  const importing = Boolean(template)
  const bindingNamespace = importing ? selectedNamespace : undefined
  const skillsResource = useMemo(
    () => createAgentSkillCatalog(api, bindingNamespace),
    [api, bindingNamespace]
  )
  const pluginsResource = useMemo(
    () => createAgentPluginCatalog(pluginApi, importing ? 'cloud' : undefined),
    [pluginApi, importing]
  )
  const skillSnapshot = useSyncExternalStore(
    readSkills ? skillsResource.subscribe : subscribeIdleResource,
    skillsResource.getSnapshot,
    skillsResource.getSnapshot
  )
  const pluginSnapshot = useSyncExternalStore(
    readPlugins && pluginsResource ? pluginsResource.subscribe : subscribeIdleResource,
    pluginsResource?.getSnapshot ?? getIdleResourceSnapshot,
    getIdleResourceSnapshot
  )
  const availableSkills = skillSnapshot.data ?? EMPTY_SKILLS
  const availablePlugins = pluginSnapshot.data ?? EMPTY_PLUGIN_REFS
  const loadingSkills = readSkills && (!skillSnapshot.settled || skillSnapshot.status === 'loading')
  const loadingPlugins = Boolean(
    readPlugins &&
    pluginsResource &&
    (!pluginSnapshot.settled || pluginSnapshot.status === 'loading')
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

  const refreshCapabilities = () => {
    if (readSkills) void skillsResource.reload()
    if (readPlugins) void pluginsResource?.reload()
  }
  const assistant = useAssistantImport({
    language,
    template,
    load: loadAssistants,
    disabled: saving,
    skills: availableSkills,
    plugins: supportsPlugins ? availablePlugins : EMPTY_PLUGIN_REFS,
    pending: (needs.skills && loadingSkills) || (needs.plugins && loadingPlugins),
    failed:
      (needs.skills && !!skillLoadError) || (needs.plugins && supportsPlugins && !!pluginLoadError),
    apply: setTemplate,
    managePlugins: publish?.managePlugins,
    reload: refreshCapabilities,
  })
  const { displayName, setDisplayName, systemPrompt, setSystemPrompt } = assistant
  const resolvePrompt = useMemo(
    () => createAgentPromptResolver(availablePlugins, availableSkills),
    [availablePlugins, availableSkills]
  )
  const promptCapabilities = useMemo(
    () => resolvePrompt(assistant.savedPrompt),
    [resolvePrompt, assistant.savedPrompt]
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
      systemPrompt: assistant.savedPrompt,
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
      publish?.setBusy(true)
      if (template) {
        const [valid, allowed] = await Promise.all([
          validateTemplateBindings(spec, skillsResource, pluginsResource),
          publish ? publish.validate() : assistant.validateSource(),
        ])
        if (!saveOperation.owns(token) || allowed === false) return
        if (!valid) {
          setError(translate('workbench.agent_creator_capabilities_changed'))
          return
        }
      }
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
      publish?.setBusy(false)
      saveOperation.finish(token)
    }
  }

  const busy = saving || assistant.reading
  const renderDestination = publish?.destination
  const destination = useMemo(() => renderDestination?.(busy), [renderDestination, busy])
  const pluginConflict = !supportsPlugins && promptCapabilities.pluginIds.size > 0
  const pluginRemoval = !supportsPlugins && selectedPluginIds.length > 0
  const prompt = {
    label: copy.instructions,
    onChange: setSystemPrompt,
    placeholder: copy.instructionsPlaceholder,
    testId: publish ? 'publish-prompt' : `${prefix}-system-prompt`,
    disabled: (needs.skills && loadingSkills) || (needs.plugins && loadingPlugins),
    value: systemPrompt,
  }
  const followDevice = capabilityMode === 'follow_device'
  const skillCount = effectiveSelectedSkillIds.size
  const pluginCount = supportsPlugins ? effectiveSelectedPluginSet.size : 0

  return (
    <AgentFormDialog
      headerAction={assistant.headerAction}
      beforeFields={assistant.beforeFields}
      capabilityFeedback={assistant.feedback}
      destination={destination}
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
              if (!selected) assistant.removePlugin(pluginId)
              setCapabilityMode('manual')
              setSelectedPluginIds(current =>
                selected ? [...current, pluginId] : current.filter(id => id !== pluginId)
              )
            }}
            onSkillChange={(skill, selected) => {
              if (!selected) assistant.removeSkill(skill)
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
            requiredPluginIds={template ? undefined : promptCapabilities.pluginIds}
            requiredSkillKeys={
              template ? undefined : new Set([...promptCapabilities.skillIds].map(String))
            }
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
        testId: publish ? 'publish-name' : `${prefix}-display-name`,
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
        assistant.blocked ||
        (!!publish && (publish.disabled || !displayName.trim())) ||
        pluginConflict ||
        (capabilityMode === 'manual' &&
          capabilitiesActive &&
          (loadingSkills || (supportsPlugins && loadingPlugins)))
      }
      saveLabel={publish?.saveLabel ?? labels.create}
      savingLabel={labels.creating}
      testIds={{
        backdrop: `${prefix}-resource-creator-backdrop`,
        close: publish ? 'publish-back' : `${prefix}-resource-creator-close`,
        dialog: `${prefix}-resource-creator`,
        error: `${prefix}-resource-creator-error`,
        save: publish ? 'publish-save' : `${prefix}-resource-create`,
      }}
      title={labels.title}
    />
  )
}
