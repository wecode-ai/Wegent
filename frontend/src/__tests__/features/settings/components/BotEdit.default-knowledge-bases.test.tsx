// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import '@testing-library/jest-dom'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { cloneElement, type ReactNode } from 'react'

import BotEdit from '@/features/settings/components/BotEdit'
import { botApis } from '@/apis/bots'
import { knowledgeBaseApi } from '@/apis/knowledge-base'
import {
  getKnowledgeCatalogPage,
  type KnowledgeCatalogFilters,
  type KnowledgeCatalogPage,
  type KnowledgeCatalogRow,
} from '@/apis/knowledge'
import { modelApis } from '@/apis/models'
import { publicResourceApis } from '@/apis/publicResources'
import { shellApis } from '@/apis/shells'
import { fetchPublicSkillsList, fetchUnifiedSkillsList } from '@/apis/skills'
import type { Bot } from '@/types/api'
import type { AllGroupedKnowledgeResponse } from '@/types/knowledge'

type GroupedLibrary = AllGroupedKnowledgeResponse['personal']['created_by_me'][number]

/** Mirror the catalog contract so editors with a loaded user validate against the same libraries. */
function toCatalogRows(grouped: AllGroupedKnowledgeResponse): KnowledgeCatalogRow[] {
  const toRow = (
    row: GroupedLibrary,
    level: KnowledgeCatalogRow['namespace_level'],
    label: string | null
  ) => ({
    id: row.id,
    name: row.name,
    description: row.description ?? null,
    user_id: row.user_id,
    namespace: row.namespace,
    document_count: row.document_count,
    created_at: row.created_at,
    updated_at: row.updated_at,
    kb_type: row.kb_type ?? 'notebook',
    namespace_level: level,
    namespace_display_name: label,
  })
  return [
    ...grouped.personal.created_by_me.map(row => toRow(row, 'personal', null)),
    ...grouped.personal.shared_with_me.map(row => toRow(row, 'personal', null)),
    ...grouped.groups.flatMap(group =>
      group.knowledge_bases.map(row =>
        toRow(row, 'group', group.group_display_name || group.group_name)
      )
    ),
    ...grouped.organization.knowledge_bases.map(row =>
      toRow(
        row,
        'organization',
        grouped.organization.display_name || grouped.organization.namespace
      )
    ),
  ]
}

function catalogPage(
  all: KnowledgeCatalogRow[],
  filters: KnowledgeCatalogFilters
): KnowledgeCatalogPage {
  const query = filters.query.trim().toLowerCase()
  const rows = all.filter(
    row =>
      (!filters.candidate_ids || filters.candidate_ids.includes(row.id)) &&
      (!filters.binding_group ||
        row.namespace === filters.binding_group ||
        row.namespace_level === 'organization') &&
      (!filters.space_namespace || row.namespace === filters.space_namespace) &&
      (!filters.space_level || row.namespace_level === filters.space_level) &&
      row.name.toLowerCase().includes(query)
  )
  const space_counts: Record<string, number> = {}
  for (const row of rows) space_counts[row.namespace] = (space_counts[row.namespace] ?? 0) + 1
  return {
    items: rows,
    total: rows.length,
    returned_count: rows.length,
    limit: 50,
    offset: 0,
    has_more: false,
    space_counts,
    organization_count: rows.filter(row => row.namespace_level === 'organization').length,
  }
}

let mockCatalogUserId: number | undefined
jest.mock('@/features/common/UserContext', () => ({
  useUser: () => ({ user: mockCatalogUserId === undefined ? null : { id: mockCatalogUserId } }),
}))
jest.mock('@/apis/knowledge', () => ({ getKnowledgeCatalogPage: jest.fn() }))

const mockTranslate = (key: string, options?: { count?: number }) => {
  const translations: Record<string, string> = {
    'bot.default_knowledge_bases_search_placeholder': 'Search knowledge bases',
    'bot.default_knowledge_bases_used_for_new_chats':
      'Used to initialize knowledge bases for new chats.',
    'bot.default_knowledge_bases_append_hint':
      'Manual chat-time selection appends additional knowledge bases later.',
    'bot.default_knowledge_bases_selected_section': 'Selected default knowledge bases',
    'bot.default_knowledge_bases_available_section': 'Available knowledge bases',
    'bot.default_knowledge_bases_empty_selection': 'No default knowledge bases selected',
    'bot.default_knowledge_bases_no_options': 'No available knowledge bases',
    'bot.default_knowledge_bases_no_match': 'No matching knowledge bases',
    'bot.default_knowledge_bases_loading': 'Loading knowledge bases...',
    'bot.default_knowledge_bases_load_failed': 'Failed to load knowledge bases',
    'bot.default_knowledge_bases_updated_at': 'Updated',
    'bot.default_knowledge_bases_selected_badge': 'Selected',
    'bot.default_knowledge_bases_selected_count': `${options?.count ?? 0} selected`,
    'bot.default_knowledge_bases_group_personal': 'Personal knowledge bases',
    'bot.default_knowledge_bases_group_group': 'Group knowledge bases',
    'bot.default_knowledge_bases_group_organization': 'Organization knowledge bases',
    'bot.default_knowledge_bases_source_personal': 'Personal',
    'bot.default_knowledge_bases_source_group': 'Group',
    'bot.default_knowledge_bases_source_organization': 'Organization',
    'bot.default_knowledge_bases_source_shared': 'Shared',
    'knowledge:document_count': `${options?.count ?? 0} document`,
    'knowledge:documents_count': `${options?.count ?? 0} documents`,
    'skills.preload_hint': 'Check skills to preload them.',
    'skills.preload_skills_section': 'Preload Skills',
    'settings:team.simple.core.video_model_label': 'Video model',
    'settings:team.simple.core.secondary_llm_model_label': 'LLM model',
  }

  const normalizedKey = key.startsWith('common:') ? key.replace(/^common:/, '') : key

  return translations[key] ?? translations[normalizedKey] ?? key
}

const mockI18n = { language: 'en' }

jest.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({
    t: mockTranslate,
    i18n: mockI18n,
  }),
}))

jest.mock('@/apis/knowledge-base', () => ({
  knowledgeBaseApi: {
    getAllGrouped: jest.fn(),
  },
}))

jest.mock('@/apis/bots', () => {
  const actual = jest.requireActual('@/apis/bots')
  return {
    ...actual,
    botApis: {
      ...actual.botApis,
      updateBot: jest.fn(),
      createBot: jest.fn(),
    },
  }
})

jest.mock('@/apis/models', () => ({
  modelApis: {
    getUnifiedModels: jest.fn(),
  },
}))

jest.mock('@/apis/shells', () => {
  const actual = jest.requireActual('@/apis/shells')
  return {
    ...actual,
    shellApis: {
      ...actual.shellApis,
      getUnifiedShells: jest.fn(),
    },
  }
})

jest.mock('@/apis/skills', () => ({
  fetchUnifiedSkillsList: jest.fn(),
  fetchPublicSkillsList: jest.fn(),
}))

jest.mock('@/apis/publicResources', () => ({
  publicResourceApis: {
    getPublicShells: jest.fn(),
    getPublicModels: jest.fn(),
    updatePublicBot: jest.fn(),
    createPublicBot: jest.fn(),
    getPublicBots: jest.fn(),
  },
}))

jest.mock('@/features/settings/components/McpConfigSection', () => {
  function MockMcpConfigSection() {
    return <div data-testid="mcp-config-section" />
  }

  return MockMcpConfigSection
})
jest.mock('@/features/settings/components/skills/SkillManagementModal', () => {
  function MockSkillManagementModal({ onSkillsChange }: { onSkillsChange: () => void }) {
    return (
      <button data-testid="refresh-skills" onClick={onSkillsChange}>
        Refresh skills
      </button>
    )
  }

  return MockSkillManagementModal
})
jest.mock('@/features/settings/components/skills/RichSkillSelector', () => ({
  RichSkillSelector: function MockRichSkillSelector({
    skills,
  }: {
    skills: Array<{ name: string; displayName?: string }>
  }) {
    return (
      <div data-testid="rich-skill-selector">
        {skills.map(skill => (
          <span key={skill.name}>{skill.displayName || skill.name}</span>
        ))}
      </div>
    )
  },
}))
jest.mock('@/features/settings/components/DifyBotConfig', () => {
  function MockDifyBotConfig() {
    return null
  }

  return MockDifyBotConfig
})
jest.mock('@/features/prompt-tune/components/PromptFineTuneDialog', () => {
  function MockPromptFineTuneDialog() {
    return null
  }

  return MockPromptFineTuneDialog
})

jest.mock('@/components/ui/select', () => ({
  Select: ({
    children,
    disabled,
    onValueChange,
  }: {
    value?: string
    onValueChange?: (value: string) => void
    children: ReactNode
    disabled?: boolean
  }) => (
    <div
      data-testid="mock-select"
      data-disabled={disabled ? 'true' : 'false'}
      onClick={event => {
        const value = (event.target as HTMLElement).getAttribute('data-value')
        if (!disabled && value) onValueChange?.(value)
      }}
    >
      {children}
    </div>
  ),
  SelectTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  SelectValue: ({ placeholder }: { placeholder?: string }) => <span>{placeholder}</span>,
  SelectContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: ReactNode }) => (
    <div data-testid={`mock-select-item-${value}`} data-value={value}>
      {children}
    </div>
  ),
}))

jest.mock('@/components/ui/switch', () => ({
  Switch: ({
    checked,
    onCheckedChange,
    disabled,
  }: {
    checked?: boolean
    onCheckedChange?: (checked: boolean) => void
    disabled?: boolean
  }) => (
    <input
      data-testid="mock-switch"
      type="checkbox"
      checked={checked}
      onChange={event => onCheckedChange?.(event.target.checked)}
      disabled={disabled}
    />
  ),
}))

const mockedUpdateBot = botApis.updateBot as jest.Mock
const mockedCreateBot = botApis.createBot as jest.Mock
const mockedKnowledgeBaseGrouped = knowledgeBaseApi.getAllGrouped as jest.Mock
const mockedGetUnifiedModels = modelApis.getUnifiedModels as jest.Mock
const mockedGetUnifiedShells = shellApis.getUnifiedShells as jest.Mock
const mockedFetchUnifiedSkillsList = fetchUnifiedSkillsList as jest.Mock
const mockedFetchPublicSkillsList = fetchPublicSkillsList as jest.Mock
const mockedGetPublicShells = publicResourceApis.getPublicShells as jest.Mock
const mockedGetPublicModels = publicResourceApis.getPublicModels as jest.Mock
const mockedUpdatePublicBot = publicResourceApis.updatePublicBot as jest.Mock

async function renderBotEdit(
  botOverrides: Partial<Bot> = {},
  props: {
    scope?: 'personal' | 'group' | 'all' | 'public'
    groupName?: string
    teamId?: number
    targetGroupNames?: string[]
    crossNamespaceClone?: boolean
    targetGroupsLoading?: boolean
    targetGroupsError?: boolean
    onRetryTargetGroups?: () => void
    modelCategoryType?: 'llm' | 'image' | 'video'
    allowGenerationPrimaryModel?: boolean
    mode?: 'edit' | 'clone' | 'new'
  } = {}
) {
  const bot = {
    id: 7,
    name: 'Bot Alpha',
    namespace: 'default',
    shell_name: 'ClaudeCode',
    shell_type: 'ClaudeCode',
    agent_config: {
      bind_model: 'gpt-4.1',
      bind_model_type: 'public',
    },
    system_prompt: 'helpful',
    mcp_servers: {},
    skills: [],
    default_knowledge_base_refs: [{ id: 101, name: 'Product Docs' }],
    is_active: true,
    created_at: '2026-04-02T00:00:00Z',
    updated_at: '2026-04-02T00:00:00Z',
    ...botOverrides,
  }

  const setBots = jest.fn()
  const onClose = jest.fn()
  const toast = jest.fn()

  const form = (
    <BotEdit
      bots={[bot]}
      setBots={setBots}
      editingBotId={!props.mode || props.mode === 'edit' ? 7 : 0}
      cloningBot={props.mode === 'clone' ? bot : null}
      onClose={onClose}
      toast={toast}
      scope={props.scope || 'personal'}
      groupName={props.groupName}
      teamId={props.teamId}
      targetGroupNames={props.targetGroupNames}
      crossNamespaceClone={props.crossNamespaceClone}
      targetGroupsLoading={props.targetGroupsLoading}
      targetGroupsError={props.targetGroupsError}
      onRetryTargetGroups={props.onRetryTargetGroups}
      modelCategoryType={props.modelCategoryType}
      allowGenerationPrimaryModel={props.allowGenerationPrimaryModel}
    />
  )
  let view: ReturnType<typeof render>
  await act(async () => {
    view = render(form)
  })

  return {
    setBots,
    onClose,
    toast,
    rerender: () => view.rerender(cloneElement(form)),
    changeGroupName: async (groupName: string) => {
      await act(async () => view.rerender(cloneElement(form, { groupName })))
    },
  }
}

describe('BotEdit default knowledge bases', () => {
  beforeEach(() => {
    // Editors render with the current user loaded; the catalog is the candidate source.
    mockCatalogUserId = 7
    mockedUpdateBot.mockReset()
    mockedCreateBot.mockReset()
    mockedCreateBot.mockResolvedValue({ id: 8 })
    mockedKnowledgeBaseGrouped.mockReset()
    mockedGetUnifiedModels.mockReset()
    mockedGetUnifiedShells.mockReset()
    mockedFetchUnifiedSkillsList.mockReset()
    mockedFetchPublicSkillsList.mockReset()
    mockedGetPublicShells.mockReset()
    mockedGetPublicModels.mockReset()
    mockedUpdatePublicBot.mockReset()

    mockedGetUnifiedShells.mockResolvedValue({
      data: [{ name: 'ClaudeCode', type: 'public', shellType: 'ClaudeCode' }],
    })
    mockedGetPublicShells.mockResolvedValue([
      { name: 'ClaudeCode', type: 'public', shellType: 'ClaudeCode' },
      { name: 'Chat', type: 'public', shellType: 'Chat' },
      { name: 'Dify', type: 'public', shellType: 'Dify' },
    ])
    mockedGetUnifiedModels.mockResolvedValue({
      data: [
        {
          id: 77,
          name: 'gpt-4.1',
          type: 'public',
          namespace: 'default',
          modelCategoryType: 'llm',
        },
      ],
    })
    mockedGetPublicModels.mockResolvedValue([{ name: 'gpt-4.1', type: 'public' }])
    mockedFetchUnifiedSkillsList.mockResolvedValue([])
    mockedFetchPublicSkillsList.mockResolvedValue([])
    const grouped: AllGroupedKnowledgeResponse = {
      personal: {
        created_by_me: [
          {
            id: 101,
            name: 'Product Docs',
            description: 'Product references',
            kb_type: 'notebook',
            namespace: 'default',
            document_count: 3,
            updated_at: '2026-04-02T00:00:00Z',
            created_at: '2026-04-01T00:00:00Z',
            user_id: 7,
            group_id: 'default',
            group_name: 'Personal',
            group_type: 'personal',
          },
        ],
        shared_with_me: [
          {
            id: 404,
            name: 'Support FAQ',
            description: 'Shared support answers',
            kb_type: 'notebook',
            namespace: 'default',
            document_count: 2,
            updated_at: '2026-04-01T08:00:00Z',
            created_at: '2026-03-30T00:00:00Z',
            user_id: 9,
            group_id: 'default',
            group_name: 'Shared with me',
            group_type: 'personal-shared',
          },
        ],
      },
      groups: [
        {
          group_name: 'platform',
          group_display_name: 'Platform',
          kb_count: 1,
          knowledge_bases: [
            {
              id: 202,
              name: 'Runbooks',
              description: 'Ops guides',
              kb_type: 'notebook',
              namespace: 'platform',
              document_count: 4,
              updated_at: '2026-04-02T12:30:00Z',
              created_at: '2026-04-01T00:00:00Z',
              user_id: 8,
              group_id: 'platform',
              group_name: 'Platform',
              group_type: 'group',
            },
          ],
        },
        {
          group_name: 'growth',
          group_display_name: 'Growth',
          kb_count: 1,
          knowledge_bases: [
            {
              id: 505,
              name: 'Growth Playbooks',
              description: 'Growth experiments',
              kb_type: 'notebook',
              namespace: 'growth',
              document_count: 5,
              updated_at: '2026-04-02T13:30:00Z',
              created_at: '2026-04-01T00:00:00Z',
              user_id: 10,
              group_id: 'growth',
              group_name: 'Growth',
              group_type: 'group',
            },
          ],
        },
      ],
      organization: {
        namespace: 'org',
        display_name: 'Organization',
        kb_count: 1,
        knowledge_bases: [
          {
            id: 303,
            name: 'Security Policies',
            description: 'Company-wide security guidance',
            kb_type: 'classic',
            namespace: 'org',
            document_count: 6,
            updated_at: '2026-04-03T09:00:00Z',
            created_at: '2026-04-01T00:00:00Z',
            user_id: 1,
            group_id: 'org',
            group_name: 'Organization',
            group_type: 'organization',
          },
        ],
      },
      summary: {
        total_count: 3,
        personal_count: 1,
        group_count: 1,
        organization_count: 1,
      },
    }
    mockedKnowledgeBaseGrouped.mockResolvedValue(grouped)
    const catalogRows = toCatalogRows(grouped)
    jest
      .mocked(getKnowledgeCatalogPage)
      .mockReset()
      .mockImplementation(filters => Promise.resolve(catalogPage(catalogRows, filters)))
    mockedUpdateBot.mockResolvedValue({
      id: 7,
      name: 'Bot Alpha',
      namespace: 'default',
      shell_name: 'ClaudeCode',
      shell_type: 'ClaudeCode',
      agent_config: {
        bind_model: 'gpt-4.1',
        bind_model_type: 'public',
      },
      system_prompt: 'helpful',
      mcp_servers: {},
      skills: [],
      default_knowledge_base_refs: [{ id: 101, name: 'Product Docs' }],
      is_active: true,
      created_at: '2026-04-02T00:00:00Z',
      updated_at: '2026-04-02T00:00:00Z',
    })
  })

  test('loads existing bot default knowledge bases into the form', async () => {
    await renderBotEdit()

    expect(await screen.findByTestId('default-knowledge-base-chip-101')).toBeInTheDocument()
    expect(screen.getByText('Product Docs')).toBeInTheDocument()
  })

  test('keeps a create-mode bot draft when the publish scope changes', async () => {
    const shellData = {
      data: [{ name: 'ClaudeCode', type: 'public', shellType: 'ClaudeCode' }],
    }
    let resolveInitialShells!: (value: typeof shellData) => void
    let resolveRefreshShells!: (value: typeof shellData) => void
    mockedGetUnifiedShells.mockReset()
    mockedGetUnifiedShells
      .mockImplementationOnce(() => new Promise(resolve => (resolveInitialShells = resolve)))
      .mockImplementationOnce(() => new Promise(resolve => (resolveRefreshShells = resolve)))

    const agentSelect = () => screen.getAllByTestId('mock-select')[0]
    let view: ReturnType<typeof render>
    await act(async () => {
      view = render(
        <BotEdit
          bots={[]}
          setBots={jest.fn()}
          editingBotId={0}
          cloningBot={null}
          onClose={jest.fn()}
          toast={jest.fn()}
          scope="personal"
          embedded
          hideActions
        />
      )
    })
    await act(async () => {
      resolveInitialShells(shellData)
    })
    await waitFor(() => {
      expect(agentSelect()).not.toHaveAttribute('data-disabled', 'true')
    })

    const nameInput = await screen.findByPlaceholderText('common:bot.name_placeholder')
    fireEvent.change(nameInput, { target: { value: 'draft-bot' } })
    const promptTextarea = screen.getByPlaceholderText('common:bot.prompt_placeholder')
    fireEvent.change(promptTextarea, { target: { value: 'Draft prompt' } })
    expect(nameInput).toHaveValue('draft-bot')
    expect(promptTextarea).toHaveValue('Draft prompt')

    await act(async () => {
      view.rerender(
        <BotEdit
          bots={[]}
          setBots={jest.fn()}
          editingBotId={0}
          cloningBot={null}
          onClose={jest.fn()}
          toast={jest.fn()}
          scope="group"
          groupName="engineering"
          embedded
          hideActions
        />
      )
    })

    await waitFor(() => {
      expect(mockedGetUnifiedShells).toHaveBeenCalledTimes(2)
    })
    await act(async () => {
      resolveRefreshShells(shellData)
    })
    await waitFor(() => {
      expect(agentSelect()).not.toHaveAttribute('data-disabled', 'true')
    })

    const nameAfter = screen.getByPlaceholderText('common:bot.name_placeholder')
    expect(nameAfter).toHaveValue('draft-bot')
    expect(screen.getByPlaceholderText('common:bot.prompt_placeholder')).toHaveValue('Draft prompt')
  })

  test('renders selected hidden skill display name without exposing it as selectable', async () => {
    mockedFetchUnifiedSkillsList.mockResolvedValue([
      {
        id: 909,
        name: 'interactive-form-question',
        namespace: 'default',
        description: 'Hidden skill',
        displayName: '交互式表单提问',
        visible: false,
        is_active: true,
        is_public: true,
        user_id: 0,
      },
    ])

    await renderBotEdit({
      skills: ['interactive-form-question'],
      skill_refs: {
        'interactive-form-question': {
          skill_id: 909,
          namespace: 'default',
          is_public: true,
        },
      },
    })

    expect(await screen.findByText('交互式表单提问')).toBeInTheDocument()
    expect(screen.queryByTestId('rich-skill-selector')).not.toBeInTheDocument()
  })

  test('shows preload controls for selected Claude Code skills', async () => {
    mockedFetchUnifiedSkillsList.mockResolvedValue([
      {
        id: 5,
        name: 'repo-reader',
        namespace: 'default',
        description: 'Read repository context',
        displayName: 'Repo Reader',
        visible: true,
        is_active: true,
        is_public: false,
        user_id: 7,
      },
    ])

    await renderBotEdit({
      skills: ['repo-reader'],
      skill_refs: {
        'repo-reader': {
          skill_id: 5,
          namespace: 'default',
          is_public: false,
        },
      },
    })

    expect((await screen.findAllByText('Repo Reader')).length).toBeGreaterThan(0)
    expect(screen.getByTitle('Preload Skills')).toBeInTheDocument()
    expect(screen.getByText('Check skills to preload them.')).toBeInTheDocument()
  })

  test('keeps skill choices and selected bindings through pending and failed refreshes', async () => {
    const skill = {
      id: 5,
      name: 'repo-reader',
      namespace: 'default',
      description: 'Read repository',
      displayName: 'Repo Reader',
      visible: true,
      is_active: true,
      is_public: false,
      user_id: 7,
    }
    mockedFetchUnifiedSkillsList.mockResolvedValueOnce([skill])
    await renderBotEdit({
      skills: ['repo-reader'],
      skill_refs: {
        'repo-reader': { skill_id: 5, namespace: 'default', is_public: false },
      },
    })
    expect(await screen.findByTestId('rich-skill-selector')).toBeInTheDocument()
    let rejectRefresh!: (error: Error) => void
    mockedFetchUnifiedSkillsList.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectRefresh = reject
        })
    )
    fireEvent.click(screen.getByTestId('refresh-skills'))
    expect(screen.getByTestId('rich-skill-selector')).toBeInTheDocument()
    expect(screen.getByTitle('Preload Skills')).toBeInTheDocument()
    await act(async () => rejectRefresh(new Error('unavailable')))
    expect(await screen.findByTestId('bot-skills-retry')).toBeInTheDocument()
    expect(screen.getByTestId('rich-skill-selector')).toBeInTheDocument()
    expect(screen.getByTitle('Preload Skills')).toBeInTheDocument()
    mockedFetchUnifiedSkillsList.mockResolvedValueOnce([skill])
    fireEvent.click(screen.getByTestId('bot-skills-retry'))
    await waitFor(() => expect(screen.queryByTestId('bot-skills-retry')).not.toBeInTheDocument())
  })

  test('shows hidden public skills as selectable when editing public bots', async () => {
    mockedFetchPublicSkillsList.mockResolvedValue([
      {
        id: 910,
        name: 'hidden-public-skill',
        namespace: 'default',
        description: 'Hidden public skill',
        displayName: '隐藏公共技能',
        visible: false,
        is_active: true,
        is_public: true,
        user_id: 0,
      },
    ])

    await renderBotEdit({}, { scope: 'public' })

    expect(await screen.findByTestId('rich-skill-selector')).toBeInTheDocument()
    expect(screen.getByText('隐藏公共技能')).toBeInTheDocument()
  })

  test('loads public image models for image-bound teams', async () => {
    await renderBotEdit({}, { scope: 'public', modelCategoryType: 'image' })

    await waitFor(() => {
      expect(mockedGetPublicModels).toHaveBeenCalledWith('ClaudeCode', 'image')
    })
  })

  test('loads LLM and video models together for video Bot configuration', async () => {
    await renderBotEdit(
      {},
      {
        scope: 'public',
        modelCategoryType: 'video',
      }
    )

    await waitFor(() => {
      expect(mockedGetPublicModels).toHaveBeenCalledWith('ClaudeCode', undefined)
    })
  })

  test('shows the required secondary LLM selector when the Bot primary model is video', async () => {
    mockedGetPublicModels.mockResolvedValue([
      {
        name: 'seedance-video',
        displayName: 'Seedance Video',
        type: 'public',
        namespace: 'default',
        modelCategoryType: 'video',
      },
      {
        name: 'planning-llm',
        displayName: 'Planning LLM',
        type: 'public',
        namespace: 'default',
        modelCategoryType: 'llm',
      },
    ])

    await renderBotEdit(
      {
        shell_name: 'Chat',
        shell_type: 'Chat',
        agent_config: {
          bind_model: 'seedance-video',
          bind_model_type: 'public',
          bind_model_namespace: 'default',
        },
        secondary_model_name: 'planning-llm',
        secondary_model_namespace: 'default',
        default_knowledge_base_refs: [],
      },
      {
        scope: 'public',
        modelCategoryType: 'video',
      }
    )

    expect(await screen.findByText('Video model')).toBeInTheDocument()
    expect(screen.getByText('LLM model')).toBeInTheDocument()
    expect(await screen.findByTestId('bot-secondary-model-select')).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getByText('Planning LLM')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByTestId('save-button'))

    await waitFor(() => {
      expect(mockedUpdatePublicBot).toHaveBeenCalledWith(
        7,
        expect.objectContaining({
          agent_config: expect.objectContaining({
            bind_model: 'seedance-video',
          }),
          secondary_model_name: 'planning-llm',
          secondary_model_namespace: 'default',
        })
      )
    })
  })

  test('rejects a video Bot without a secondary LLM', async () => {
    mockedGetPublicModels.mockResolvedValue([
      {
        name: 'seedance-video',
        displayName: 'Seedance Video',
        type: 'public',
        namespace: 'default',
        modelCategoryType: 'video',
      },
      {
        name: 'planning-llm',
        displayName: 'Planning LLM',
        type: 'public',
        namespace: 'default',
        modelCategoryType: 'llm',
      },
    ])

    await renderBotEdit(
      {
        shell_name: 'Chat',
        shell_type: 'Chat',
        agent_config: {
          bind_model: 'seedance-video',
          bind_model_type: 'public',
          bind_model_namespace: 'default',
        },
        secondary_model_name: null,
      },
      {
        scope: 'public',
        modelCategoryType: 'video',
      }
    )

    expect(await screen.findByTestId('bot-secondary-model-select')).toBeInTheDocument()
    await waitFor(() => {
      expect(screen.getByTestId('bot-secondary-model-select')).not.toBeDisabled()
    })
    fireEvent.click(screen.getByTestId('save-button'))

    await waitFor(() => {
      expect(mockedUpdatePublicBot).not.toHaveBeenCalled()
    })
  })

  test('hides the knowledge base selector for public Dify bots without bindings', async () => {
    await renderBotEdit(
      {
        shell_name: 'Dify',
        shell_type: 'Dify',
        agent_config: {},
        default_knowledge_base_refs: [],
      },
      { scope: 'public' }
    )

    await waitFor(() => {
      expect(mockedGetPublicShells).toHaveBeenCalled()
    })
    expect(screen.queryByTestId('default-knowledge-base-trigger')).not.toBeInTheDocument()
  })

  test.each(['personal', 'public Dify'] as const)(
    'lets %s editors remove an unavailable binding before saving',
    async editor => {
      mockCatalogUserId = 7
      jest.mocked(getKnowledgeCatalogPage).mockResolvedValue({
        items: [],
        total: 0,
        returned_count: 0,
        limit: 50,
        offset: 0,
        has_more: false,
        space_counts: {},
        organization_count: 0,
      })
      const dify = editor === 'public Dify'
      await renderBotEdit(
        dify
          ? {
              shell_name: 'Dify',
              shell_type: 'Dify',
              agent_config: {
                env: {
                  DIFY_API_KEY: 'dify-test-placeholder',
                  DIFY_BASE_URL: 'https://example.test',
                },
              },
            }
          : {},
        { scope: dify ? 'public' : 'personal' }
      )

      const chip = await screen.findByTestId('default-knowledge-base-chip-101')
      await waitFor(() => expect(chip).toHaveTextContent('picker.invalidBinding'))
      expect(screen.getByTestId('save-button')).toBeDisabled()
      fireEvent.click(screen.getByTestId('default-knowledge-base-remove-101'))
      fireEvent.click(screen.getByTestId('save-button'))
      await waitFor(() =>
        expect(dify ? mockedUpdatePublicBot : mockedUpdateBot).toHaveBeenCalledWith(
          7,
          expect.objectContaining({ default_knowledge_base_refs: [] })
        )
      )
    }
  )

  test('keeps a successful empty catalog query separate from previous grouped results', async () => {
    mockCatalogUserId = undefined
    const { rerender } = await renderBotEdit()
    fireEvent.click(screen.getByTestId('default-knowledge-base-trigger'))
    expect(await screen.findByTestId('default-knowledge-base-option-202')).toBeInTheDocument()

    mockCatalogUserId = 7
    jest.mocked(getKnowledgeCatalogPage).mockResolvedValue({
      items: [],
      total: 0,
      returned_count: 0,
      limit: 50,
      offset: 0,
      has_more: false,
      space_counts: {},
      organization_count: 0,
    })
    rerender()
    expect(await screen.findByText('No available knowledge bases')).toBeInTheDocument()
    expect(screen.queryByTestId('default-knowledge-base-option-202')).not.toBeInTheDocument()
  })

  test('shows only organization knowledge bases for public non-Dify bots', async () => {
    await renderBotEdit({}, { scope: 'public' })

    fireEvent.click(await screen.findByTestId('default-knowledge-base-trigger'))

    expect(await screen.findByTestId('default-knowledge-base-option-303')).toBeInTheDocument()
    expect(screen.queryByTestId('default-knowledge-base-option-101')).not.toBeInTheDocument()
    expect(screen.queryByTestId('default-knowledge-base-option-404')).not.toBeInTheDocument()
    expect(screen.queryByTestId('default-knowledge-base-option-202')).not.toBeInTheDocument()
    expect(await screen.findByText('Company-wide security guidance')).toBeInTheDocument()
  })

  test('shows only current group and organization knowledge bases for group bots', async () => {
    await renderBotEdit(
      {
        namespace: 'platform',
        default_knowledge_base_refs: [],
      },
      { scope: 'group', groupName: 'platform' }
    )

    fireEvent.click(await screen.findByTestId('default-knowledge-base-trigger'))

    expect(await screen.findByTestId('default-knowledge-base-option-202')).toBeInTheDocument()
    expect(screen.queryByTestId('default-knowledge-base-option-101')).not.toBeInTheDocument()
    expect(screen.queryByTestId('default-knowledge-base-option-404')).not.toBeInTheDocument()
    expect(await screen.findByText('Ops guides')).toBeInTheDocument()
    expect(await screen.findByText('Company-wide security guidance')).toBeInTheDocument()
    expect(screen.queryByTestId('default-knowledge-base-option-505')).not.toBeInTheDocument()
    expect(screen.queryByText('Growth experiments')).not.toBeInTheDocument()
  })

  test.each([
    { source: 'source-group', scope: 'personal' as const, target: 'default' },
    { source: 'default', scope: 'group' as const, target: 'target-group' },
    { source: 'source-group', scope: 'group' as const, target: 'target-group' },
  ])(
    'uses creation target $target when cloning from $source',
    async ({ source, scope, target }) => {
      await renderBotEdit(
        // A personal binding is invalid for a team target; this case isolates the clone target.
        { namespace: source, default_knowledge_base_refs: [] },
        { mode: 'clone', scope, groupName: scope === 'group' ? target : undefined }
      )

      await waitFor(() => {
        expect(mockedFetchUnifiedSkillsList).toHaveBeenLastCalledWith({
          binding: { namespace: target },
        })
      })
      fireEvent.click(screen.getByTestId('save-button'))
      await waitFor(() => {
        expect(mockedCreateBot).toHaveBeenCalledWith(
          expect.objectContaining({ namespace: scope === 'group' ? target : undefined })
        )
      })
      expect(mockedUpdateBot).not.toHaveBeenCalled()
    }
  )

  test('keeps the existing Bot target when editing from another browsing scope', async () => {
    await renderBotEdit({ namespace: 'existing-group' }, { scope: 'personal' })
    await waitFor(() => {
      expect(mockedFetchUnifiedSkillsList).toHaveBeenLastCalledWith({
        binding: { botId: 7, namespace: 'existing-group' },
      })
    })
  })

  test('checks retained knowledge bindings against the existing Bot source group', async () => {
    mockCatalogUserId = 7
    jest.mocked(getKnowledgeCatalogPage).mockResolvedValue({
      items: [],
      total: 0,
      returned_count: 0,
      limit: 50,
      offset: 0,
      has_more: false,
      space_counts: {},
      organization_count: 0,
    })
    await renderBotEdit({ namespace: 'existing-group' }, { scope: 'personal' })

    const chip = await screen.findByTestId('default-knowledge-base-chip-101')
    await waitFor(() =>
      expect(getKnowledgeCatalogPage).toHaveBeenCalledWith(
        expect.objectContaining({ binding_group: 'existing-group', candidate_ids: [101] }),
        0,
        expect.any(AbortSignal)
      )
    )
    expect(chip).toHaveTextContent('picker.invalidBinding')
    expect(screen.getByTestId('save-button')).toBeDisabled()
    fireEvent.click(screen.getByTestId('default-knowledge-base-remove-101'))
    await waitFor(() => expect(screen.getByTestId('save-button')).toBeEnabled())
  })

  test('keeps a retained conflict and blocks save when revalidation fails', async () => {
    mockCatalogUserId = 7
    const emptyPage = {
      items: [],
      total: 0,
      returned_count: 0,
      limit: 50,
      offset: 0,
      has_more: false,
      space_counts: {},
      organization_count: 0,
    }
    const catalog = jest.mocked(getKnowledgeCatalogPage)
    catalog
      .mockResolvedValueOnce(emptyPage)
      .mockRejectedValueOnce(new Error('Catalog temporarily unavailable'))
      .mockResolvedValue(emptyPage)

    await renderBotEdit({
      namespace: 'existing-group',
      default_knowledge_base_refs: [
        { id: 101, name: 'First' },
        { id: 102, name: 'Retained' },
      ],
    })
    const retained = await screen.findByTestId('default-knowledge-base-chip-102')
    await waitFor(() => expect(retained).toHaveTextContent('picker.invalidBinding'))
    fireEvent.click(screen.getByTestId('default-knowledge-base-remove-101'))
    expect(retained).toHaveTextContent('picker.invalidBinding')
    expect(screen.getByTestId('save-button')).toBeDisabled()

    const retry = await screen.findByRole('button', { name: 'common:actions.retry' })
    expect(screen.getByTestId('save-button')).toBeDisabled()
    fireEvent.click(retry)
    await waitFor(() =>
      expect(catalog).toHaveBeenLastCalledWith(
        expect.objectContaining({ candidate_ids: [102] }),
        0,
        expect.any(AbortSignal)
      )
    )
    await waitFor(() => expect(retry).not.toBeInTheDocument())
    expect(retained).toHaveTextContent('picker.invalidBinding')
    expect(screen.getByTestId('save-button')).toBeDisabled()
    fireEvent.click(screen.getByTestId('default-knowledge-base-remove-102'))
    await waitFor(() => expect(screen.getByTestId('save-button')).toBeEnabled())
  })

  test('keeps save blocked until the current user can validate retained bindings', async () => {
    mockCatalogUserId = undefined
    jest.mocked(getKnowledgeCatalogPage).mockResolvedValue({
      items: [],
      total: 0,
      returned_count: 0,
      limit: 50,
      offset: 0,
      has_more: false,
      space_counts: {},
      organization_count: 0,
    })
    const { rerender } = await renderBotEdit()
    const chip = await screen.findByTestId('default-knowledge-base-chip-101')
    expect(chip).not.toHaveTextContent('picker.invalidBinding')
    expect(screen.getByTestId('save-button')).toBeDisabled()
    expect(getKnowledgeCatalogPage).not.toHaveBeenCalled()

    mockCatalogUserId = 7
    rerender()
    await waitFor(() => expect(chip).toHaveTextContent('picker.invalidBinding'))
    expect(screen.getByTestId('save-button')).toBeDisabled()
    fireEvent.click(screen.getByTestId('default-knowledge-base-remove-101'))
    await waitFor(() => expect(screen.getByTestId('save-button')).toBeEnabled())
  })

  test('uses creation scope without a source Bot', async () => {
    await renderBotEdit({}, { mode: 'new', scope: 'group', groupName: 'target-group' })
    expect(mockedFetchUnifiedSkillsList).not.toHaveBeenCalled()
    fireEvent.click(await screen.findByTestId('mock-select-item-ClaudeCode'))
    await waitFor(() => {
      expect(mockedFetchUnifiedSkillsList).toHaveBeenLastCalledWith({
        binding: { namespace: 'target-group' },
      })
    })
  })

  test('renders popover-based selector with grouped metadata', async () => {
    await renderBotEdit()

    fireEvent.click(await screen.findByTestId('default-knowledge-base-trigger'))

    expect(screen.queryByTestId('default-knowledge-base-selected-section')).not.toBeInTheDocument()
    expect(screen.queryByTestId('default-knowledge-base-available-section')).not.toBeInTheDocument()
    expect(screen.getByTestId('default-knowledge-base-popover')).toBeInTheDocument()
    expect(screen.getByTestId('default-knowledge-base-search-input')).toBeInTheDocument()

    expect(await screen.findByTestId('default-knowledge-base-option-303')).toBeInTheDocument()
    // The catalog list keeps the already-bound library visible but disabled.
    expect(screen.getAllByTestId(/^default-knowledge-base-option-/)).toHaveLength(5)
    expect(screen.getByTestId('default-knowledge-base-option-101')).toHaveAttribute(
      'aria-disabled',
      'true'
    )

    expect(screen.getByText('Ops guides')).toBeInTheDocument()
    expect(screen.getByText('Company-wide security guidance')).toBeInTheDocument()
    expect(screen.getByText('Shared support answers')).toBeInTheDocument()
    expect(screen.getAllByText('Group').length).toBeGreaterThan(0)
    expect(screen.getByText('Organization')).toBeInTheDocument()
    expect(screen.getByText('Shared')).toBeInTheDocument()
    expect(screen.getByText('Platform')).toBeInTheDocument()
    expect(screen.getByText('4 documents')).toBeInTheDocument()
    expect(screen.getByText('6 documents')).toBeInTheDocument()
    expect(screen.getAllByText(/Updated 2026-04-02/).length).toBeGreaterThan(0)
  })

  test('allows adding and removing multiple knowledge bases', async () => {
    await renderBotEdit()

    fireEvent.click(await screen.findByTestId('default-knowledge-base-trigger'))

    const searchInput = await screen.findByTestId('default-knowledge-base-search-input')
    fireEvent.change(searchInput, { target: { value: 'Runbooks' } })

    fireEvent.click(await screen.findByTestId('default-knowledge-base-option-202'))

    expect(screen.getByTestId('default-knowledge-base-chip-101')).toBeInTheDocument()
    expect(screen.getByTestId('default-knowledge-base-chip-202')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('default-knowledge-base-remove-101'))

    await waitFor(() => {
      expect(screen.queryByTestId('default-knowledge-base-chip-101')).not.toBeInTheDocument()
    })
    expect(screen.getByTestId('default-knowledge-base-chip-202')).toBeInTheDocument()
  })

  test('includes default_knowledge_base_refs in save payload', async () => {
    await renderBotEdit()

    fireEvent.click(await screen.findByTestId('default-knowledge-base-trigger'))

    const searchInput = await screen.findByTestId('default-knowledge-base-search-input')
    fireEvent.change(searchInput, { target: { value: 'Runbooks' } })
    fireEvent.click(await screen.findByTestId('default-knowledge-base-option-202'))

    // A newly added binding is revalidated before the save is allowed.
    await waitFor(() => expect(screen.getByTestId('save-button')).toBeEnabled())
    fireEvent.click(screen.getByTestId('save-button'))

    await waitFor(() => {
      expect(mockedUpdateBot).toHaveBeenCalledWith(
        7,
        expect.objectContaining({
          default_knowledge_base_refs: [
            { id: 101, name: 'Product Docs' },
            { id: 202, name: 'Runbooks' },
          ],
        })
      )
    })
  })

  test('includes the existing Agent context when saving from its Bot drawer', async () => {
    await renderBotEdit(
      {},
      {
        scope: 'group',
        groupName: 'engineering',
        teamId: 77,
        targetGroupNames: ['engineering'],
        modelCategoryType: 'llm',
      }
    )

    fireEvent.click(screen.getByTestId('save-button'))

    await waitFor(() => {
      expect(mockedUpdateBot).toHaveBeenCalledWith(
        7,
        expect.objectContaining({
          team_id: 77,
          target_group_names: ['engineering'],
        })
      )
    })
  })

  test('includes skills shared with every selected team group', async () => {
    mockedFetchUnifiedSkillsList.mockImplementation(async (params: { binding?: unknown }) => {
      const binding = params?.binding as { targetGroupNames?: string[] } | undefined
      if (binding?.targetGroupNames?.length) {
        return [
          { id: 30, name: 'personal-skill', namespace: 'default', is_public: false },
          { id: 31, name: 'shared-skill', namespace: 'default', is_public: false },
        ]
      }
      return [{ id: 30, name: 'personal-skill', namespace: 'default', is_public: false }]
    })

    await renderBotEdit(
      {},
      {
        scope: 'personal',
        targetGroupNames: ['engineering', 'research'],
      }
    )

    expect(await screen.findByText('shared-skill')).toBeInTheDocument()
    expect(screen.getByText('personal-skill')).toBeInTheDocument()
  })

  test('does not expose source team skills when cloning across namespaces', async () => {
    mockedFetchUnifiedSkillsList.mockImplementation(async (params: { binding?: unknown }) => {
      const binding = params?.binding as { targetGroupNames?: string[] } | undefined
      if (binding?.targetGroupNames?.length) {
        return [
          { id: 30, name: 'personal-skill', namespace: 'default', is_public: false },
          { id: 31, name: 'team-skill', namespace: 'default', is_public: false },
        ]
      }
      return [{ id: 30, name: 'personal-skill', namespace: 'default', is_public: false }]
    })

    await renderBotEdit(
      {},
      {
        scope: 'personal',
        targetGroupNames: ['engineering'],
        crossNamespaceClone: true,
      }
    )

    expect(await screen.findByText('personal-skill')).toBeInTheDocument()
    expect(screen.queryByText('team-skill')).not.toBeInTheDocument()
    expect(mockedFetchUnifiedSkillsList).not.toHaveBeenCalledWith(
      expect.objectContaining({
        binding: expect.objectContaining({ targetGroupNames: ['engineering'] }),
      })
    )
  })

  test.each([{ targetGroupNames: [] }, { targetGroupNames: ['engineering'] }])(
    'blocks saving while groups %j are loading',
    async ({ targetGroupNames }) => {
      await renderBotEdit(
        {},
        {
          scope: 'group',
          groupName: 'engineering',
          targetGroupNames,
          targetGroupsLoading: true,
        }
      )

      expect(await screen.findByTestId('save-button')).toBeDisabled()
    }
  )

  test.each([{ targetGroupNames: [] }, { targetGroupNames: ['engineering'] }])(
    'offers retry and blocks saving when groups %j fail to load',
    async ({ targetGroupNames }) => {
      const onRetryTargetGroups = jest.fn()

      await renderBotEdit(
        {},
        {
          scope: 'group',
          groupName: 'engineering',
          targetGroupNames,
          targetGroupsError: true,
          onRetryTargetGroups,
        }
      )

      expect(await screen.findByTestId('save-button')).toBeDisabled()
      fireEvent.click(screen.getByTestId('retry-target-groups-button'))
      expect(onRetryTargetGroups).toHaveBeenCalledTimes(1)
    }
  )

  test.each([false, true])(
    'distinguishes restored private secondary bindings from explicit same-name selections (%s)',
    async selectPublicModel => {
      mockedGetUnifiedModels.mockResolvedValue({
        data: [
          {
            id: 78,
            name: 'seedance-video',
            type: 'public',
            namespace: 'default',
            modelCategoryType: 'video',
          },
          {
            id: 79,
            name: 'owner-private-llm',
            type: 'public',
            namespace: 'default',
            modelCategoryType: 'llm',
          },
        ],
      })
      const editor = await renderBotEdit(
        {
          shell_name: 'Chat',
          shell_type: 'Chat',
          agent_config: {
            bind_model: 'seedance-video',
            bind_model_type: 'public',
            bind_model_namespace: 'default',
          },
          secondary_model_name: 'owner-private-llm',
          secondary_model_namespace: 'default',
        },
        {
          scope: 'group',
          groupName: 'engineering',
          teamId: 77,
          targetGroupNames: ['engineering'],
          modelCategoryType: 'video',
        }
      )
      const secondarySelect = await screen.findByTestId('bot-secondary-model-select')
      await waitFor(() => expect(secondarySelect).toBeEnabled())
      if (selectPublicModel) {
        fireEvent.click(secondarySelect)
        fireEvent.click(await screen.findByTestId('model-option-owner-private-llm'))
        await editor.changeGroupName('engineering-refresh')
        await waitFor(() => expect(secondarySelect).toBeEnabled())
      }
      fireEvent.change(screen.getByPlaceholderText('common:bot.prompt_placeholder'), {
        target: { value: 'Updated prompt without changing the saved binding.' },
      })
      fireEvent.click(screen.getByTestId('save-button'))
      await waitFor(() => {
        expect(mockedUpdateBot).toHaveBeenCalledWith(
          7,
          expect.objectContaining({
            model_id: null,
            secondary_model_name: 'owner-private-llm',
            secondary_model_namespace: 'default',
            secondary_model_id: selectPublicModel ? 79 : null,
            system_prompt: 'Updated prompt without changing the saved binding.',
          })
        )
      })
    }
  )

  test.each([false, true])(
    'distinguishes restored private primary bindings from explicit same-name selections (%s)',
    async selectPublicModel => {
      mockedGetUnifiedModels.mockResolvedValue({
        data: [
          {
            id: 79,
            name: 'same-name',
            type: 'public',
            namespace: 'default',
            modelCategoryType: 'llm',
          },
        ],
      })
      await renderBotEdit(
        {
          agent_config: {
            bind_model: 'same-name',
            bind_model_type: 'user',
            bind_model_namespace: 'default',
          },
        },
        { scope: 'group', groupName: 'engineering', teamId: 77 }
      )
      const modelSelect = await screen.findByTestId('bot-default-model-select')
      await waitFor(() => expect(modelSelect).toBeEnabled())
      if (selectPublicModel) {
        fireEvent.click(modelSelect)
        fireEvent.click(await screen.findByTestId('model-option-same-name'))
      }
      fireEvent.click(screen.getByTestId('save-button'))
      await waitFor(() => {
        expect(mockedUpdateBot).toHaveBeenCalledWith(
          7,
          expect.objectContaining({
            model_id: selectPublicModel ? 79 : null,
            agent_config: expect.objectContaining({
              bind_model: 'same-name',
              bind_model_type: selectPublicModel ? 'public' : 'user',
            }),
          })
        )
      })
    }
  )

  test('preserves an existing model binding when the model is hidden from selection', async () => {
    mockedGetUnifiedModels.mockResolvedValue({
      data: [{ name: 'replacement-model', type: 'public', namespace: 'default' }],
    })

    await renderBotEdit({
      agent_config: {
        bind_model: 'hidden-model',
        bind_model_type: 'public',
        bind_model_namespace: 'default',
      },
    })

    expect(await screen.findByText('hidden-model')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('save-button'))

    await waitFor(() => {
      expect(mockedUpdateBot).toHaveBeenCalledWith(
        7,
        expect.objectContaining({
          agent_config: expect.objectContaining({
            bind_model: 'hidden-model',
            bind_model_type: 'public',
          }),
        })
      )
    })
  })

  test('does not replace a saved model namespace with a same-name model', async () => {
    mockedGetUnifiedModels.mockResolvedValue({
      data: [{ name: 'shared-name', type: 'public', namespace: 'default' }],
    })

    await renderBotEdit({
      agent_config: {
        bind_model: 'shared-name',
        bind_model_type: 'public',
        bind_model_namespace: 'archived',
      },
    })

    fireEvent.click(screen.getByTestId('save-button'))

    await waitFor(() => {
      expect(mockedUpdateBot).toHaveBeenCalledWith(
        7,
        expect.objectContaining({
          agent_config: expect.objectContaining({
            bind_model: 'shared-name',
            bind_model_type: 'public',
            bind_model_namespace: 'archived',
          }),
        })
      )
    })
  })
})
