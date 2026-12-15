// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

'use client'

import { useEffect, useMemo, useState } from 'react'
import type { InstalledPlugin } from '@wegent/chat-core/installed-plugin-types'
import { getClientRequestCache } from '@wegent/chat-core/request-cache'
import {
  AgentCapabilitiesSelector,
  AgentCapabilityModeSelector,
  AgentFormDialog,
  type AgentMcpDraft,
  AgentPromptEditor,
  agentEditorMessages,
  agentPluginBinding,
  buildInstalledPluginProjectCatalog,
  createAgentResourceName,
  parseAgentMcpServers,
  resolveAgentPromptCapabilityReferences,
  type ProjectAgentOwnerOption,
  type UnifiedAgentCapabilityMode,
} from '@wegent/collaboration'

import { apiClient } from '@/apis/client'
import { botApis } from '@/apis/bots'
import { modelApis, type UnifiedModel } from '@/apis/models'
import { fetchUnifiedSkillsList, type UnifiedSkill } from '@/apis/skills'
import { teamApis } from '@/apis/team'
import { useTranslation } from '@/hooks/useTranslation'
import { createPredefinedModelConfig } from '@/features/settings/services/bots'

function skillKey(skill: Pick<UnifiedSkill, 'name' | 'namespace'>): string {
  return `${skill.namespace || 'default'}:${skill.name}`
}

export function WebAgentResourceForm({
  namespace,
  onClose,
  onCreated,
  ownerOptions,
  workspaceName,
}: {
  namespace: string
  onClose(): void
  onCreated(agent: { name: string; teamId: number }): Promise<void>
  ownerOptions?: ProjectAgentOwnerOption[]
  workspaceName: string
}) {
  const { t, getCurrentLanguage } = useTranslation('common')
  const profile = agentEditorMessages[getCurrentLanguage().startsWith('zh') ? 'zh-CN' : 'en']
  const [selectedNamespace, setSelectedNamespace] = useState(namespace)
  const scope = selectedNamespace === 'default' ? 'personal' : 'group'
  const groupName = selectedNamespace === 'default' ? undefined : selectedNamespace
  const [name] = useState(createAgentResourceName)
  const [displayName, setDisplayName] = useState('')
  const [description, setDescription] = useState('')
  const [category, setCategory] = useState('other')
  const runtime = 'Codex'
  const [selectedCapabilityMode, setCapabilityMode] =
    useState<UnifiedAgentCapabilityMode>('follow_device')
  const [models, setModels] = useState<UnifiedModel[]>([])
  const [selectedModelKey, setSelectedModelKey] = useState('')
  const [systemPrompt, setSystemPrompt] = useState('')
  const [mcpConfig, setMcpConfig] = useState<AgentMcpDraft>('{}')
  const [skills, setSkills] = useState<UnifiedSkill[]>([])
  const [selectedSkillKeys, setSelectedSkillKeys] = useState<string[]>([])
  const [plugins, setPlugins] = useState(
    [] as ReturnType<typeof buildInstalledPluginProjectCatalog>
  )
  const [selectedPluginIds, setSelectedPluginIds] = useState<string[]>([])
  const [loadingModels, setLoadingModels] = useState(true)
  const [loadingSkills, setLoadingSkills] = useState(true)
  const [loadingPlugins, setLoadingPlugins] = useState(true)
  const [skillError, setSkillError] = useState<string | null>(null)
  const [pluginError, setPluginError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [capabilitiesActive, setCapabilitiesActive] = useState(false)

  useEffect(() => {
    let active = true
    setLoadingModels(true)
    void modelApis
      .getUnifiedModels(runtime, false, scope, groupName, 'llm')
      .then(response => {
        if (!active) return
        setModels(response.data.filter(model => model.isActive !== false))
        setSelectedModelKey('')
      })
      .catch(cause => {
        if (active) {
          setModels([])
          setError(cause instanceof Error ? cause.message : t('agent_form.model_load_failed'))
        }
      })
      .finally(() => {
        if (active) setLoadingModels(false)
      })

    return () => {
      active = false
    }
  }, [groupName, runtime, scope, t])

  useEffect(() => {
    if (!capabilitiesActive) return
    let active = true
    setLoadingSkills(true)
    setLoadingPlugins(true)
    setSkillError(null)
    setPluginError(null)
    const cache = getClientRequestCache(apiClient)
    void cache
      .get(`agent-skills:${scope}:${groupName ?? ''}`, () =>
        fetchUnifiedSkillsList({ limit: 100, scope, groupName })
      )
      .then(items => {
        if (active) setSkills(items.filter(skill => skill.visible !== false))
      })
      .catch(cause => {
        if (active) {
          setSkillError(cause instanceof Error ? cause.message : t('agent_form.skills_load_failed'))
        }
      })
      .finally(() => {
        if (active) setLoadingSkills(false)
      })

    void cache
      .get('/plugins/installed', () =>
        apiClient.get<{ items: InstalledPlugin[] }>('/plugins/installed')
      )
      .then(response => {
        if (!active) return
        setPlugins(
          buildInstalledPluginProjectCatalog(response.items).map(plugin => ({
            ...plugin,
            catalogSource: 'cloud',
          }))
        )
      })
      .catch(cause => {
        if (active) {
          setPluginError(
            cause instanceof Error ? cause.message : t('agent_form.plugins_load_failed')
          )
        }
      })
      .finally(() => {
        if (active) setLoadingPlugins(false)
      })

    return () => {
      active = false
    }
  }, [capabilitiesActive, groupName, scope, t])

  const selectedSkills = useMemo(() => new Set(selectedSkillKeys), [selectedSkillKeys])
  const selectedPlugins = useMemo(() => new Set(selectedPluginIds), [selectedPluginIds])
  const promptCapabilities = useMemo(
    () => resolveAgentPromptCapabilityReferences(systemPrompt, plugins, skills),
    [plugins, skills, systemPrompt]
  )
  const capabilityMode =
    promptCapabilities.pluginIds.size || promptCapabilities.skillKeys.size
      ? 'manual'
      : selectedCapabilityMode
  const effectiveSelectedPlugins = useMemo(
    () => new Set([...selectedPlugins, ...promptCapabilities.pluginIds]),
    [promptCapabilities.pluginIds, selectedPlugins]
  )
  const effectiveSelectedSkills = useMemo(
    () => new Set([...selectedSkills, ...promptCapabilities.skillKeys]),
    [promptCapabilities.skillKeys, selectedSkills]
  )
  const selectedModel = useMemo(
    () =>
      models.find(
        model => `${model.type}:${model.namespace || 'default'}:${model.name}` === selectedModelKey
      ) ?? null,
    [models, selectedModelKey]
  )

  const save = async () => {
    if (!selectedModel) {
      setError(t('agent_form.model_required'))
      return
    }

    let mcpServers: Record<string, unknown> = {}
    try {
      if (capabilityMode === 'manual') {
        mcpServers = parseAgentMcpServers(mcpConfig)
      }
    } catch {
      setError(t('agent_form.mcp_invalid'))
      return
    }

    setSaving(true)
    setError(null)
    try {
      const selectedSkillItems = skills.filter(skill =>
        effectiveSelectedSkills.has(skillKey(skill))
      )
      const savedBot = await botApis.createBot({
        name: `${name.trim()}-bot`,
        namespace: selectedNamespace,
        shell_name: runtime,
        capability_mode: capabilityMode,
        agent_config: {
          ...(createPredefinedModelConfig(
            selectedModel.name,
            selectedModel.type,
            selectedModel.namespace
          ) || {}),
        },
        system_prompt: systemPrompt.trim(),
        mcp_servers: mcpServers,
        plugins:
          capabilityMode === 'manual' && runtime === 'Codex'
            ? plugins
                .filter(plugin => effectiveSelectedPlugins.has(plugin.id))
                .map(agentPluginBinding)
            : [],
        skills: capabilityMode === 'manual' ? selectedSkillItems.map(skill => skill.name) : [],
        skill_refs: Object.fromEntries(
          (capabilityMode === 'manual' ? selectedSkillItems : []).map(skill => [
            skill.name,
            {
              skill_id: skill.id,
              namespace: skill.namespace || 'default',
              is_public: skill.is_public,
            },
          ])
        ),
        target_group_names: groupName ? [groupName] : [],
      })
      const savedTeam = await teamApis.createTeam({
        name: name.trim(),
        displayName: displayName.trim() || undefined,
        description: description.trim(),
        collaboration_category: category,
        namespace: selectedNamespace,
        workflow: { mode: 'solo', leader_bot_id: savedBot.id },
        bind_mode: ['chat', 'code', 'task'],
        bots: [{ bot_id: savedBot.id, bot_prompt: '', role: 'leader' }],
        requires_workspace: true,
      })
      const cache = getClientRequestCache(apiClient)
      cache.invalidate('/v1/resources')
      cache.invalidate('/v1/workspaces/')
      await onCreated({
        name: savedTeam.displayName || savedTeam.name,
        teamId: savedTeam.id,
      })
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : t('agent_form.create_failed'))
    } finally {
      setSaving(false)
    }
  }

  return (
    <AgentFormDialog
      onAdvancedOpen={() => setCapabilitiesActive(true)}
      advancedSummary={{
        description:
          capabilityMode === 'follow_device'
            ? t('agent_form.follow_device_description')
            : t('agent_form.manual_description'),
        title:
          capabilityMode === 'follow_device'
            ? t('agent_form.follow_device_summary')
            : t('agent_form.manual_summary'),
      }}
      busy={saving}
      capabilities={
        capabilityMode === 'manual' ? (
          <AgentCapabilitiesSelector
            busy={saving}
            labels={{
              add: t('agent_form.add'),
              loadingPlugins: t('agent_form.plugins_loading'),
              loadingSkills: t('agent_form.skills_loading'),
              noneSelected: t('agent_form.none_selected'),
              noPlugins: t('agent_form.plugins_empty'),
              noSkills: t('agent_form.skills_empty'),
              plugins: t('agent_form.plugins'),
              pluginsUnavailable: t('agent_form.plugins_codex_only'),
              remove: t('agent_form.remove'),
              fromPrompt: t('agent_form.from_prompt'),
              sourceCloud: t('agent_form.source_cloud'),
              sourceLocal: t('agent_form.source_local'),
              sourceLocalCloud: t('agent_form.source_local_cloud'),
              searchPlugins: t('agent_form.search_plugins'),
              searchSkills: t('agent_form.search_skills'),
              skills: t('agent_form.skills'),
            }}
            loadingPlugins={loadingPlugins}
            loadingSkills={loadingSkills}
            onPluginChange={(pluginId, selected) =>
              setSelectedPluginIds(current =>
                selected ? [...current, pluginId] : current.filter(id => id !== pluginId)
              )
            }
            onSkillChange={(skill, selected) => {
              const key = skillKey(skill as UnifiedSkill)
              setSelectedSkillKeys(current =>
                selected ? [...current, key] : current.filter(item => item !== key)
              )
            }}
            pluginError={pluginError}
            plugins={plugins}
            pluginsEnabled={runtime === 'Codex'}
            selectedPluginIds={effectiveSelectedPlugins}
            selectedSkillKeys={effectiveSelectedSkills}
            requiredPluginIds={promptCapabilities.pluginIds}
            requiredSkillKeys={promptCapabilities.skillKeys}
            skillError={skillError}
            skillKey={skill => skillKey(skill as UnifiedSkill)}
            skills={skills}
            testIdPrefix="web-agent"
            collapsible={false}
            title={t('agent_form.configured_capabilities')}
          />
        ) : null
      }
      description={t('agent_form.description')}
      displayName={{
        label: t('agent_form.display_name'),
        onChange: setDisplayName,
        placeholder: t('agent_form.display_name_placeholder'),
        testId: 'web-agent-display-name',
        value: displayName,
      }}
      introduction={{
        label: profile.introduction,
        onChange: setDescription,
        placeholder: profile.introHint,
        testId: 'web-agent-description',
        value: description,
      }}
      category={{
        label: profile.category,
        onChange: setCategory,
        options: Object.entries(profile.categories).map(([value, label]) => ({ value, label })),
        testId: 'web-agent-category',
        value: category,
      }}
      error={error}
      capabilityMode={
        <AgentCapabilityModeSelector
          busy={saving}
          currentDevice={null}
          labels={{
            devicePreviewHint: t('agent_form.device_preview_hint'),
            devicePreviewTitle: t('agent_form.device_preview_title'),
            devicePreviewUnavailable: t('agent_form.device_preview_unavailable'),
            followDescription: t('agent_form.follow_device_description'),
            followTitle: t('agent_form.follow_device_title'),
            loadingCapabilities: t('agent_form.loading_device_capabilities'),
            manualDescription: t('agent_form.manual_description'),
            manualReady: t('agent_form.manual_ready'),
            manualTitle: t('agent_form.manual_title'),
            title: t('agent_form.capability_source'),
          }}
          onChange={setCapabilityMode}
          testIdPrefix="web-agent"
          value={capabilityMode}
        />
      }
      footerHint={
        capabilityMode === 'follow_device'
          ? t('agent_form.follow_device_footer')
          : t('agent_form.manual_footer')
      }
      labels={{
        advanced: t('agent_form.advanced'),
        advancedDescription: t('agent_form.advanced_description'),
        cancel: t('actions.cancel'),
        close: t('actions.close'),
        owner: t('agent_form.owner'),
      }}
      owner={
        ownerOptions?.length
          ? {
              label: t('agent_form.owner'),
              onChange: setSelectedNamespace,
              options: ownerOptions.map(option => ({
                label: option.label,
                value: option.namespace,
              })),
              testId: 'web-agent-owner',
              value: selectedNamespace,
            }
          : undefined
      }
      mcp={
        capabilityMode === 'manual'
          ? {
              label: 'MCP',
              onChange: setMcpConfig,
              placeholder: '{"server":{"command":"node","args":["server.mjs"]}}',
              testId: 'web-agent-mcp',
              value: mcpConfig,
            }
          : undefined
      }
      model={{
        disabled: loadingModels,
        label: t('agent_form.model'),
        onChange: setSelectedModelKey,
        options: models.map(model => ({
          label: model.displayName || model.name,
          value: `${model.type}:${model.namespace || 'default'}:${model.name}`,
        })),
        placeholder: t('agent_form.model_placeholder'),
        testId: 'web-agent-model',
        value: selectedModelKey,
      }}
      namespace={selectedNamespace}
      onClose={onClose}
      onSave={() => void save()}
      ownerLabel={
        ownerOptions?.find(option => option.namespace === selectedNamespace)?.label ?? workspaceName
      }
      prompt={{
        label: t('agent_form.prompt'),
        onChange: value => {
          setSystemPrompt(value)
          const references = resolveAgentPromptCapabilityReferences(value, plugins, skills)
          if (references.pluginIds.size || references.skillKeys.size) setCapabilityMode('manual')
        },
        placeholder: t('agent_form.prompt_placeholder'),
        testId: 'web-agent-system-prompt',
        value: systemPrompt,
      }}
      promptEditor={
        <AgentPromptEditor
          onFocus={() => setCapabilitiesActive(true)}
          busy={saving}
          field={{
            label: t('agent_form.prompt'),
            onChange: value => {
              setSystemPrompt(value)
              const references = resolveAgentPromptCapabilityReferences(value, plugins, skills)
              if (references.pluginIds.size || references.skillKeys.size)
                setCapabilityMode('manual')
            },
            placeholder: t('agent_form.prompt_placeholder'),
            testId: 'web-agent-system-prompt',
            value: systemPrompt,
          }}
          plugins={plugins}
          skills={skills}
          translate={(key, fallback, options) =>
            String(t(key, { ...options, defaultValue: fallback ?? key }))
          }
        />
      }
      saveDisabled={
        loadingModels ||
        !selectedModel ||
        (capabilityMode === 'manual' &&
          (loadingSkills || loadingPlugins || Boolean(skillError || pluginError)))
      }
      saveLabel={t('agent_form.title')}
      savingLabel={t('actions.creating')}
      testIds={{
        backdrop: 'web-agent-resource-creator-backdrop',
        close: 'web-agent-resource-creator-close',
        dialog: 'web-agent-resource-creator',
        error: 'web-agent-resource-creator-error',
        save: 'web-agent-resource-create',
      }}
      title={t('agent_form.title')}
    />
  )
}
