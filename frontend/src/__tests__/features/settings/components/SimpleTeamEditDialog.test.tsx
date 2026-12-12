// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import '@testing-library/jest-dom'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'

import { botApis } from '@/apis/bots'
import { listGroups } from '@/apis/groups'
import { modelApis } from '@/apis/models'
import { resourceLibraryApi } from '@/apis/resourceLibrary'
import { shellApis, type UnifiedShell } from '@/apis/shells'
import { fetchUnifiedSkillsList } from '@/apis/skills'
import TeamEditDialog from '@/features/settings/components/TeamEditDialog'
import { createTeam, updateTeam } from '@/features/settings/services/teams'
import type { Bot, Team } from '@/types/api'
import type { Group } from '@/types/group'

const mockInvalidateTeams = jest.fn()

jest.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({
    t: (key: string) =>
      ({
        'common:actions.cancel': 'Cancel',
        'common:actions.remove': 'Remove',
        'common:actions.save': 'Save',
        'common:actions.saving': 'Saving',
        'common:bot.agent_config': 'Model',
        'common:bot.default_knowledge_bases': 'Knowledge bases',
        'common:bot.fine_tune_prompt': 'Optimize',
        'common:bot.mcp_config': 'MCP',
        'common:bot.model_select': 'Select model',
        'common:bot.no_model_binding': 'No model',
        'common:bot.prompt': 'Prompt',
        'common:bot.prompt_placeholder': 'Prompt',
        'common:skills.loading_skills': 'Loading skills',
        'common:skills.manage_skills_button': 'Manage',
        'common:skills.preload_hint': 'Check skills to preload them.',
        'common:skills.preload_skills_section': 'Preload Skills',
        'common:skills.select_skill_to_add': 'Select skill',
        'common:skills.skills_section': 'Skills',
        'common:team.bind_mode': 'Bind mode',
        'common:team.description': 'Description',
        'common:team.description_placeholder': 'Description',
        'common:team.display_name': 'Display name',
        'common:team.display_name_placeholder': 'Display name',
        'common:team.name': 'Name',
        'common:team.name_placeholder': 'Agent name',
        'common:team.name_required': 'Agent name is required',
        'common:team.requires_workspace': 'Requires repository',
        'common:team.requires_workspace_hint': 'Common repository hint.',
        'settings:team.simple.advanced_title': 'Advanced',
        'settings:team.simple.agent_description_label': 'Agent description',
        'settings:team.simple.agent_description_placeholder': 'Briefly describe this agent',
        'settings:team.simple.capability.additional_summary': '{{count}} selected',
        'settings:team.simple.capability.additional_title': 'Additional capabilities',
        'settings:team.simple.capability.base_description': 'Use standard capabilities.',
        'settings:team.simple.capability.base_title': 'Use standard capabilities',
        'settings:team.simple.capability.disabled': 'Disabled',
        'settings:team.simple.capability.enabled': 'Enabled',
        'settings:team.simple.core.mcp_description': 'Connect MCP services.',
        'settings:team.simple.core.knowledge_description':
          'New chats start with these knowledge bases.',
        'settings:team.simple.core.model_description': 'Uses the default model when unset.',
        'settings:team.simple.core.prompt_description': 'Defines the agent behavior.',
        'settings:team.simple.core.skills_description': 'Adds tool capabilities.',
        'settings:team.simple.execution.bind_mode_description': 'Controls entry points.',
        'settings:team.simple.execution.requires_workspace_title': 'Bind coding repository',
        'settings:team.simple.execution.requires_workspace_description':
          'Settings repository hint.',
        'settings:team.simple.sections.basic': 'Basic settings',
        'settings:team.simple.sections.capability': 'Capabilities',
        'settings:team.simple.sections.execution': 'Mode settings',
        'settings:team.simple.sections.advanced': 'More settings',
        'settings:team.simple.sections.prompt': 'Prompt',
        'settings:team.simple.name_required': 'Enter an agent name',
        'settings:team.simple.bind_mode.chat.description': 'Use for conversation.',
        'settings:team.simple.bind_mode.chat.title': 'Chat',
        'settings:team.simple.bind_mode.code.description': 'Use for repository tasks.',
        'settings:team.simple.bind_mode.code.title': 'Code',
        'settings:team.simple.bind_mode.task.description': 'Use for device tasks.',
        'settings:team.simple.bind_mode.task.title': 'Device',
        'settings:team.simple.bind_mode.advanced_title': 'Available entry points',
        'settings:team.simple.bind_mode.available_modules': 'Entry points',
        'settings:team.simple.bind_mode.automatic': 'Default entry points',
        'settings:team.simple.bind_mode.selected': 'Custom entry points',
        'settings:team.simple.bind_mode.automatic_hint': 'Leave empty to choose automatically.',
        'settings:team.simple.bind_mode.summary_separator': ', ',
        'settings:team.simple.bind_mode.more_modes': 'More modes',
        'settings:team.simple.bind_mode.collapse_more_modes': 'Collapse more modes',
        'settings:team.simple.bind_mode.video.description': 'Use for video tasks.',
        'settings:team.simple.bind_mode.video.title': 'Video',
        'settings:team.simple.bind_mode.image.description': 'Use for image tasks.',
        'settings:team.simple.bind_mode.image.title': 'Image',
        'settings:team.simple.executor.complex.description':
          'Complex executor for code tasks, device tasks, or multi-step complex tasks.',
        'settings:team.simple.executor.complex.title': 'Complex',
        'settings:team.simple.executor.coding_runtime_label': 'Execution engine',
        'settings:team.simple.executor.coding_runtime_description':
          'Choose an engine that matches the model.',
        'settings:team.simple.executor.codex.description': 'Codex description.',
        'settings:team.simple.executor.codex.title': 'Codex',
        'settings:team.simple.executor.claude_code.description': 'Claude Code description.',
        'settings:team.simple.executor.claude_code.title': 'Claude Code',
        'settings:team.simple.executor.custom.description': 'Use an executor you created.',
        'settings:team.simple.executor.custom.title': 'Custom',
        'settings:team.simple.executor.custom_shell_placeholder': 'Choose custom executor',
        'settings:team.simple.executor.manage_custom_shells_hint':
          'Manage custom executors in Resource Library - Executors.',
        'settings:team.simple.executor.no_custom_shells': 'No custom executors available',
        'settings:team.simple.executor.required': 'Choose executor',
        'settings:team.simple.executor.requires_coding_agent_hint': 'Code requires a coding agent.',
        'settings:team.simple.executor.simple.description': 'Chat executor.',
        'settings:team.simple.executor.simple.title': 'Simple',
        'settings:team.simple.executor.title': 'Executor',
        'common:teams.create_title': 'Create agent',
        'common:teams.description': 'Agent settings',
        'common:teams.edit_title': 'Edit agent',
        'common:teams.force_edit_name': 'Force edit',
        'common:teams.force_identity_change': 'Confirm forced change',
        'common:teams.identity_change_confirm_title': 'Confirm identity change',
        'common:teams.identity_change_confirm_message': 'Existing references will stop working.',
        'common:teams.identity_change_warning': 'Existing references will stop working.',
        'common:teams.confirm_name_label': 'Enter the current technical name',
        'common:teams.private_scope_confirm_title': 'Confirm private scope',
        'common:teams.private_scope_confirm_message': 'Group members will lose access.',
        'common:teams.confirm_private_scope': 'Make private',
        'team.bind_mode_required': 'Select at least one mode',
        'team_model.solo': 'Solo',
      })[key] || key,
    i18n: { language: 'en' },
  }),
}))

jest.mock('@/features/settings/services/teams', () => ({
  createTeam: jest.fn(),
  updateTeam: jest.fn(),
}))

jest.mock('@/apis/bots', () => {
  const actual = jest.requireActual('@/apis/bots')
  return {
    ...actual,
    botApis: {
      ...actual.botApis,
      createBot: jest.fn(),
      updateBot: jest.fn(),
    },
  }
})

jest.mock('@/apis/groups', () => ({
  listGroups: jest.fn(),
}))

jest.mock('@/apis/models', () => ({
  modelApis: {
    getUnifiedModels: jest.fn(),
  },
}))

jest.mock('@/apis/resourceLibrary', () => ({
  resourceLibraryApi: {
    archiveListing: jest.fn(),
    bindAgent: jest.fn(),
    createListing: jest.fn(),
    getAgentBindings: jest.fn(),
    getMarketplaceTags: jest.fn(),
    getPublication: jest.fn(),
    syncAgentBindings: jest.fn(),
    updatePublication: jest.fn(),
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

jest.mock('@/contexts/TeamContext', () => ({
  useTeamContext: () => ({
    invalidateTeams: mockInvalidateTeams,
  }),
}))

jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
}))

jest.mock('@/components/ui/switch', () => ({
  Switch: ({
    checked,
    disabled,
    onCheckedChange,
  }: {
    checked?: boolean
    disabled?: boolean
    onCheckedChange?: (checked: boolean) => void
  }) => (
    <input
      type="checkbox"
      checked={checked}
      disabled={disabled}
      onChange={event => onCheckedChange?.(event.target.checked)}
    />
  ),
}))

jest.mock('@/components/ui/tooltip', () => ({
  Tooltip: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipContent: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipProvider: ({ children }: { children: ReactNode }) => <>{children}</>,
  TooltipTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
}))

jest.mock('@/features/settings/components/teams/TeamIconPicker', () => ({
  TeamIconPicker: () => null,
}))

jest.mock('@/features/settings/components/TeamEditDrawer', () => () => null)
jest.mock('@/features/settings/components/team-edit/TeamModeChangeDialog', () => () => null)

jest.mock('@/features/settings/components/skills/RichSkillSelector', () => ({
  RichSkillSelector: ({
    skills,
    onSelectSkill,
  }: {
    skills: Array<{ name: string; id: number; namespace?: string; is_public?: boolean }>
    onSelectSkill: (skill: {
      name: string
      id: number
      namespace?: string
      is_public?: boolean
    }) => void
  }) => (
    <button
      type="button"
      onClick={() =>
        onSelectSkill({
          name: skills[0].name,
          id: 5,
          namespace: 'default',
          is_public: false,
        })
      }
    >
      Add skill
    </button>
  ),
}))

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
jest.mock('@/features/prompt-tune/components/PromptFineTuneDialog', () => () => null)
jest.mock('@/features/settings/components/knowledge/KnowledgeBaseMultiSelector', () => ({
  KnowledgeBaseMultiSelector: ({
    onChange,
  }: {
    onChange: (value: Array<{ id: number; name: string }>) => void
  }) => (
    <button type="button" onClick={() => onChange([{ id: 10, name: 'Product Docs' }])}>
      Add knowledge
    </button>
  ),
}))

// Saving waits for binding validation, so the editor needs a loaded user and a catalog.
jest.mock('@/features/common/UserContext', () => ({
  useUser: () => ({ user: { id: 7, role: 'user', username: 'agent-editor' }, isLoading: false }),
}))
jest.mock('@/apis/knowledge', () => ({
  ...jest.requireActual('@/apis/knowledge'),
  getKnowledgeCatalogPage: jest.fn(async () => ({
    items: [
      {
        id: 10,
        name: 'Product Docs',
        description: null,
        user_id: 7,
        namespace: 'default',
        document_count: 1,
        kb_type: 'notebook',
        created_at: '2026-04-02T00:00:00Z',
        updated_at: '2026-04-02T00:00:00Z',
        namespace_level: 'personal',
        namespace_display_name: null,
      },
    ],
    total: 1,
    returned_count: 1,
    limit: 50,
    offset: 0,
    has_more: false,
    space_counts: { default: 1 },
    organization_count: 0,
  })),
}))

jest.mock('@/features/settings/components/McpConfigSection', () => {
  function MockMcpConfigSection() {
    return <div data-testid="mcp-config-section" />
  }

  return MockMcpConfigSection
})

const mockedCreateBot = botApis.createBot as jest.Mock
const mockedUpdateBot = botApis.updateBot as jest.Mock
const mockedCreateTeam = createTeam as jest.Mock
const mockedUpdateTeam = updateTeam as jest.Mock
const mockedGetUnifiedShells = shellApis.getUnifiedShells as jest.Mock
const mockedGetUnifiedModels = modelApis.getUnifiedModels as jest.Mock
const mockedFetchUnifiedSkillsList = fetchUnifiedSkillsList as jest.Mock
const mockedArchiveListing = resourceLibraryApi.archiveListing as jest.Mock
const mockedBindAgent = resourceLibraryApi.bindAgent as jest.Mock
const mockedCreateListing = resourceLibraryApi.createListing as jest.Mock
const mockedGetAgentBindings = resourceLibraryApi.getAgentBindings as jest.Mock
const mockedGetMarketplaceTags = resourceLibraryApi.getMarketplaceTags as jest.Mock
const mockedGetPublication = resourceLibraryApi.getPublication as jest.Mock
const mockedSyncAgentBindings = resourceLibraryApi.syncAgentBindings as jest.Mock

const publicShells: UnifiedShell[] = [
  { name: 'Chat', type: 'public', displayName: 'Chat', shellType: 'Chat' },
  { name: 'Codex', type: 'public', displayName: 'Codex', shellType: 'Codex' },
  { name: 'ClaudeCode', type: 'public', displayName: 'Claude Code', shellType: 'ClaudeCode' },
]

function makeBot(overrides: Partial<Bot> = {}): Bot {
  return {
    id: 10,
    name: 'existing-bot',
    namespace: 'default',
    shell_name: 'Chat',
    shell_type: 'Chat',
    agent_config: {},
    system_prompt: 'Existing prompt',
    mcp_servers: {},
    default_knowledge_base_refs: [],
    skills: [],
    is_active: true,
    created_at: '2026-05-01T00:00:00Z',
    updated_at: '2026-05-01T00:00:00Z',
    ...overrides,
  }
}

function makeTeam(overrides: Partial<Team> = {}): Team {
  return {
    id: 1,
    name: 'agent',
    displayName: 'Agent',
    namespace: 'default',
    description: '',
    bots: [{ bot_id: 10, bot_prompt: '', role: 'leader' }],
    workflow: { mode: 'solo' },
    is_active: true,
    user_id: 1,
    created_at: '2026-05-01T00:00:00Z',
    updated_at: '2026-05-01T00:00:00Z',
    bind_mode: ['chat'],
    ...overrides,
  }
}

describe('Simple TeamEditDialog', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockInvalidateTeams.mockReturnValue(undefined)
    mockedGetUnifiedShells.mockResolvedValue({
      data: publicShells,
    })
    mockedGetUnifiedModels.mockResolvedValue({
      data: [{ name: 'gpt-4.1', type: 'public', displayName: 'GPT 4.1', namespace: 'default' }],
    })
    mockedFetchUnifiedSkillsList.mockResolvedValue([
      {
        id: 5,
        name: 'repo-reader',
        displayName: 'Repo Reader',
        namespace: 'default',
        is_public: false,
      },
    ])
    mockedCreateBot.mockResolvedValue(makeBot({ id: 42, name: 'new-agent-bot' }))
    mockedCreateTeam.mockResolvedValue(makeTeam({ id: 99, name: 'new-agent' }))
    mockedUpdateBot.mockResolvedValue(makeBot())
    mockedUpdateTeam.mockResolvedValue(makeTeam())
    mockedBindAgent.mockResolvedValue({ id: 2 })
    mockedGetAgentBindings.mockResolvedValue({
      agent_id: 1,
      personal: true,
      group_names: [],
    })
    mockedSyncAgentBindings.mockResolvedValue({
      agent_id: 1,
      personal: true,
      group_names: [],
    })
    mockedArchiveListing.mockResolvedValue({ id: 1 })
    mockedCreateListing.mockResolvedValue({ id: 1 })
    mockedGetMarketplaceTags.mockResolvedValue({
      version: 1,
      items: [
        {
          id: 'technical_development',
          zh_name: '技术开发',
          en_name: 'Technical Development',
          sort: 20,
          enabled: true,
        },
      ],
    })
    mockedGetPublication.mockResolvedValue({
      tags: ['technical_development'],
    })
  })

  it('defaults new agents to chat, code, and device locations', async () => {
    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[]}
        setTeams={jest.fn()}
        editingTeamId={0}
        bots={[]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    expect(await screen.findByRole('radio', { name: /complex/i })).toBeChecked()
    expect(screen.queryByTestId('select-mode-radio-solo')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('simple-section-advanced-trigger'))
    expect(screen.getByTestId('simple-section-advanced-content')).toContainElement(
      screen.getByTestId('select-mode-radio-solo')
    )
    expect(screen.getByTestId('simple-bind-mode-summary')).toHaveTextContent(
      'Custom entry points · Chat, Code, Device'
    )

    expect(screen.getByRole('checkbox', { name: /chat/i })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /code/i })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /device/i })).toBeChecked()
    const scrollContent = screen.getByTestId('team-edit-scroll-content')
    expect(scrollContent).toContainElement(screen.getByTestId('team-publish-scope-section'))
    expect(scrollContent).not.toContainElement(screen.getByRole('button', { name: /save/i }))
    expect(screen.getByTestId('capability-scope-personal')).toBeInTheDocument()
    expect(screen.getByTestId('capability-scope-team')).toBeInTheDocument()
    expect(screen.getByTestId('capability-scope-marketplace')).toBeInTheDocument()
  })

  it('allows switching the default complex use case to everyday questions', async () => {
    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[]}
        setTeams={jest.fn()}
        editingTeamId={0}
        bots={[]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    const everydayOption = await screen.findByTestId('simple-executor-simple-card')
    fireEvent.click(everydayOption)

    expect(screen.getByRole('radio', { name: /simple/i })).toBeChecked()

    fireEvent.click(screen.getByTestId('simple-section-advanced-trigger'))
    expect(screen.getByTestId('simple-bind-mode-summary')).toHaveTextContent(
      'Custom entry points · Chat'
    )
  })

  it.each([
    { scenario: 'creating', editing: false },
    { scenario: 'editing', editing: true },
  ])('selects and saves a custom executor when $scenario an agent', async ({ editing }) => {
    const user = userEvent.setup()
    const shell = {
      name: 'specialized-runtime',
      displayName: 'Specialized Runner',
      type: 'user',
      shellType: 'ClaudeCode',
    } satisfies UnifiedShell
    const team = makeTeam()
    const bot = makeBot({ shell_name: shell.name, shell_type: shell.shellType })
    mockedGetUnifiedShells.mockResolvedValue({ data: [...publicShells, shell] })
    mockedCreateBot.mockResolvedValue({ ...bot, id: 42 })
    mockedUpdateBot.mockResolvedValue(bot)
    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={editing ? [team] : []}
        setTeams={jest.fn()}
        editingTeamId={editing ? team.id : 0}
        bots={editing ? [bot] : []}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    const useCases = screen.getByRole('radiogroup', { name: 'Executor' })
    const engines = screen.getByRole('radiogroup', { name: 'Execution engine' })
    expect(within(useCases).getAllByRole('radio')).toHaveLength(2)
    expect(within(useCases).queryByRole('radio', { name: 'Custom' })).not.toBeInTheDocument()
    expect(within(engines).getAllByRole('radio')).toHaveLength(3)
    expect(within(useCases).getByRole('radio', { name: 'Complex' })).toBeChecked()

    if (!editing) {
      expect(screen.queryByTestId('simple-custom-shell-select')).not.toBeInTheDocument()
    } else {
      expect(await screen.findByRole('radio', { name: 'Custom' })).toBeChecked()
      await waitFor(() => {
        expect(screen.getByTestId('simple-custom-shell-select')).toHaveTextContent(
          shell.displayName
        )
      })
    }
    await user.click(await screen.findByTestId('simple-executor-custom-card'))
    await user.click(screen.getByTestId('simple-custom-shell-select'))
    await user.click(await screen.findByRole('option', { name: shell.displayName }))

    for (const runtime of ['codex', 'claude_code']) {
      const runtimeRadio = within(engines).getByRole('radio', {
        name: runtime === 'codex' ? 'Codex' : 'Claude Code',
      })
      await user.click(runtimeRadio)
      expect(runtimeRadio).toBeChecked()
      expect(within(useCases).getByRole('radio', { name: 'Complex' })).toBeChecked()
      expect(screen.queryByTestId('simple-custom-shell-select')).not.toBeInTheDocument()
      const customRadio = within(engines).getByRole('radio', { name: 'Custom' })
      await user.click(customRadio)
      expect(customRadio).toBeChecked()
      expect(screen.getByTestId('simple-custom-shell-select')).toHaveTextContent(shell.displayName)
    }
    fireEvent.change(screen.getByTestId('team-display-name-input'), {
      target: { value: 'Custom agent' },
    })
    await user.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      const request = expect.objectContaining({ shell_name: shell.name })
      if (editing) {
        expect(mockedUpdateBot).toHaveBeenCalledWith(bot.id, request)
        expect(mockedUpdateTeam).toHaveBeenCalledWith(
          team.id,
          expect.objectContaining({
            bind_mode: ['chat'],
            bots: [expect.objectContaining({ bot_id: bot.id, role: 'leader' })],
          })
        )
      } else {
        expect(mockedCreateBot).toHaveBeenCalledWith(request)
        expect(mockedCreateTeam).toHaveBeenCalledWith(
          expect.objectContaining({
            bind_mode: ['chat', 'code', 'task'],
            bots: [expect.objectContaining({ bot_id: 42, role: 'leader' })],
          })
        )
      }
    })
  })

  it('preserves a custom executor when the bot and shell catalogs arrive together', async () => {
    const user = userEvent.setup()
    const shell = {
      name: 'specialized-runtime',
      displayName: 'Specialized Runner',
      type: 'user',
      shellType: 'ClaudeCode',
    } satisfies UnifiedShell
    const bot = makeBot({ shell_name: shell.name, shell_type: shell.shellType })
    const team = makeTeam({ bind_mode: ['chat', 'code', 'task'] })
    let resolveShells!: (response: { data: UnifiedShell[] }) => void
    mockedGetUnifiedShells.mockReturnValueOnce(
      new Promise<{ data: UnifiedShell[] }>(resolve => {
        resolveShells = resolve
      })
    )
    mockedUpdateBot.mockResolvedValue(bot)
    const props = {
      open: true,
      onClose: jest.fn(),
      teams: [team],
      setTeams: jest.fn(),
      editingTeamId: team.id,
      setBots: jest.fn(),
      toast: jest.fn(),
    }
    const { rerender } = render(<TeamEditDialog {...props} bots={[]} />)
    expect(screen.getByRole('radio', { name: 'Simple' })).toBeChecked()

    await act(async () => {
      resolveShells({ data: [...publicShells, shell] })
      rerender(<TeamEditDialog {...props} bots={[bot]} />)
    })

    expect(screen.getByRole('radio', { name: 'Custom' })).toBeChecked()
    expect(screen.getByTestId('simple-custom-shell-select')).toHaveTextContent(shell.displayName)
    await user.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(mockedUpdateBot).toHaveBeenCalledWith(
        bot.id,
        expect.objectContaining({ shell_name: shell.name })
      )
      expect(mockedUpdateTeam).toHaveBeenCalledWith(
        team.id,
        expect.objectContaining({ bind_mode: ['chat', 'code', 'task'] })
      )
    })
  })

  it('keeps custom available without custom shells and requires a selection before saving', async () => {
    const user = userEvent.setup()
    const toast = jest.fn()
    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[]}
        setTeams={jest.fn()}
        editingTeamId={0}
        bots={[]}
        setBots={jest.fn()}
        toast={toast}
      />
    )

    await user.click(await screen.findByTestId('simple-executor-custom-card'))
    expect(screen.getByTestId('simple-custom-shell-select')).toHaveTextContent(
      'No custom executors available'
    )
    expect(
      screen.getByText('Manage custom executors in Resource Library - Executors.')
    ).toBeInTheDocument()
    fireEvent.change(screen.getByTestId('team-display-name-input'), {
      target: { value: 'Custom agent' },
    })
    await user.click(screen.getByRole('button', { name: 'Save' }))

    expect(toast).toHaveBeenCalledWith({ variant: 'destructive', title: 'Choose executor' })
    expect(mockedCreateBot).not.toHaveBeenCalled()
    expect(mockedCreateTeam).not.toHaveBeenCalled()
  })

  it('shows example conversations when a new agent is first published to marketplace', async () => {
    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[]}
        setTeams={jest.fn()}
        editingTeamId={0}
        bots={[]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    fireEvent.click(await screen.findByTestId('capability-scope-marketplace'))

    expect(screen.getByTestId('team-marketplace-example-conversations-section')).toBeInTheDocument()
    expect(screen.getByTestId('team-marketplace-example-conversations-add')).toBeInTheDocument()
  })

  it('loads LLM models for the default coding executor', async () => {
    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[]}
        setTeams={jest.fn()}
        editingTeamId={0}
        bots={[]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    await waitFor(() => {
      expect(mockedGetUnifiedModels).toHaveBeenCalledWith(
        'ClaudeCode',
        false,
        'personal',
        undefined,
        'llm'
      )
    })
  })

  it('shows an unavailable existing model but blocks saving its binding', async () => {
    const toast = jest.fn()
    const team = makeTeam()
    const hiddenModelBot = makeBot({
      agent_config: {
        bind_model: 'retired-model',
        bind_model_type: 'public',
        bind_model_namespace: 'default',
      },
    })

    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[team]}
        setTeams={jest.fn()}
        editingTeamId={team.id}
        bots={[hiddenModelBot]}
        setBots={jest.fn()}
        toast={toast}
      />
    )

    await waitFor(() => {
      expect(mockedGetUnifiedModels).toHaveBeenCalled()
      expect(screen.getByTestId('simple-model-select')).toHaveTextContent('retired-model')
    })

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(toast).toHaveBeenCalledWith({
        variant: 'destructive',
        title: 'common:bot.errors.model_not_available_for_shell',
      })
    })
    expect(mockedUpdateBot).not.toHaveBeenCalled()
    expect(mockedUpdateTeam).not.toHaveBeenCalled()
  })

  it.each([
    { name: 'model-a', retained: false },
    { name: 'model-b', retained: true },
  ])('switching to Claude Code retains $name only when compatible', async ({ name, retained }) => {
    const team = makeTeam()
    const bot = makeBot({
      agent_config: { bind_model: name, bind_model_type: 'public' },
    })
    const gpt = { name: 'model-a', type: 'public', provider: 'openai', namespace: 'default' }
    const claude = {
      name: 'model-b',
      type: 'public',
      provider: 'claude',
      namespace: 'default',
    }
    mockedGetUnifiedModels.mockImplementation(async (shellName: string) => ({
      data: shellName === 'ClaudeCode' ? [claude] : [gpt, claude],
    }))

    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[team]}
        setTeams={jest.fn()}
        editingTeamId={team.id}
        bots={[bot]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    await waitFor(() => {
      expect(mockedGetUnifiedModels).toHaveBeenCalledWith(
        'Chat',
        false,
        'personal',
        undefined,
        'llm'
      )
      expect(screen.getByTestId('simple-model-select')).toBeEnabled()
    })
    expect(screen.getByTestId('simple-model-select')).toHaveTextContent(name)
    fireEvent.click(screen.getByTestId('simple-executor-complex-card'))

    await waitFor(() => {
      expect(mockedGetUnifiedModels).toHaveBeenLastCalledWith(
        'ClaudeCode',
        false,
        'personal',
        undefined,
        'llm'
      )
      expect(screen.getByTestId('simple-model-select')).toBeEnabled()
      expect(screen.getByTestId('simple-model-select')).toHaveTextContent(
        retained ? name : 'Select model'
      )
    })

    fireEvent.click(screen.getByTestId('simple-model-select'))
    expect(await screen.findByTestId('model-option-model-b')).toBeInTheDocument()
    expect(screen.queryByTestId('model-option-model-a')).not.toBeInTheDocument()
    fireEvent.click(screen.getByTestId('model-option-model-b'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(mockedUpdateBot).toHaveBeenCalledWith(
        bot.id,
        expect.objectContaining({
          shell_name: 'ClaudeCode',
          agent_config: { bind_model: 'model-b', bind_model_type: 'public' },
        })
      )
    })
  })

  it('blocks an existing OpenAI binding when Claude Code only returns Claude models', async () => {
    const toast = jest.fn()
    const team = makeTeam()
    const bot = makeBot({
      shell_name: 'ClaudeCode',
      shell_type: 'ClaudeCode',
      agent_config: { bind_model: 'model-a', bind_model_type: 'public' },
    })
    mockedGetUnifiedModels.mockResolvedValue({
      data: [{ name: 'model-b', type: 'public', namespace: 'default' }],
    })

    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[team]}
        setTeams={jest.fn()}
        editingTeamId={team.id}
        bots={[bot]}
        setBots={jest.fn()}
        toast={toast}
      />
    )
    await waitFor(() => {
      expect(mockedGetUnifiedModels).toHaveBeenCalledWith(
        'ClaudeCode',
        false,
        'personal',
        undefined,
        'llm'
      )
      expect(screen.getByTestId('simple-model-select')).toBeEnabled()
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    expect(toast).toHaveBeenCalledWith({
      variant: 'destructive',
      title: 'common:bot.errors.model_not_available_for_shell',
    })
    expect(mockedUpdateBot).not.toHaveBeenCalled()
  })

  it.each([
    { mode: 'image', category: 'image' },
    { mode: 'video', category: 'video' },
  ])('loads $category models for a $mode-only agent', async ({ mode, category }) => {
    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[]}
        setTeams={jest.fn()}
        editingTeamId={0}
        bots={[]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    await waitFor(() => {
      expect(mockedGetUnifiedModels).toHaveBeenCalledWith(
        'ClaudeCode',
        false,
        'personal',
        undefined,
        'llm'
      )
    })

    fireEvent.click(screen.getByTestId('simple-section-advanced-trigger'))
    fireEvent.click(screen.getByTestId('team-bind-mode-more-toggle'))
    fireEvent.click(screen.getByTestId('simple-bind-mode-chat-card'))
    fireEvent.click(screen.getByTestId('simple-bind-mode-code-card'))
    fireEvent.click(screen.getByTestId('simple-bind-mode-task-card'))
    fireEvent.click(screen.getByTestId(`simple-bind-mode-${mode}-card`))

    await waitFor(() => {
      expect(mockedGetUnifiedModels).toHaveBeenCalledWith(
        'ClaudeCode',
        false,
        'personal',
        undefined,
        category
      )
    })
  })

  it('loads personal and target-team skills when creating a team agent', async () => {
    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[]}
        setTeams={jest.fn()}
        editingTeamId={0}
        bots={[]}
        setBots={jest.fn()}
        toast={jest.fn()}
        scope="group"
        groupName="engineering"
      />
    )

    await waitFor(() => {
      expect(mockedFetchUnifiedSkillsList).toHaveBeenCalledWith({
        binding: { namespace: 'engineering', targetGroupNames: ['engineering'] },
      })
    })
  })

  it('retains the skill selector during refresh failure and supports retry', async () => {
    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[]}
        setTeams={jest.fn()}
        editingTeamId={0}
        bots={[]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )
    await waitFor(() => expect(mockedFetchUnifiedSkillsList).toHaveBeenCalled())
    fireEvent.click(screen.getByTestId('simple-additional-capabilities-toggle'))
    expect(await screen.findByRole('button', { name: 'Add skill' })).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'Add skill' }))
    expect(screen.getByText('Repo Reader')).toBeInTheDocument()
    let rejectRefresh!: (error: Error) => void
    mockedFetchUnifiedSkillsList.mockImplementationOnce(
      () =>
        new Promise((_, reject) => {
          rejectRefresh = reject
        })
    )
    fireEvent.click(screen.getByTestId('refresh-skills'))
    expect(screen.getByRole('button', { name: 'Add skill' })).toBeInTheDocument()
    expect(screen.getByText('Repo Reader')).toBeInTheDocument()
    await act(async () => rejectRefresh(new Error('unavailable')))
    expect(await screen.findByTestId('simple-team-skills-retry')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Add skill' })).toBeInTheDocument()
    expect(screen.getByText('Repo Reader')).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('simple-team-skills-retry'))
    await waitFor(() =>
      expect(screen.queryByTestId('simple-team-skills-retry')).not.toBeInTheDocument()
    )
  })

  it('does not load team-only skills for a personal agent', async () => {
    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[]}
        setTeams={jest.fn()}
        editingTeamId={0}
        bots={[]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    await waitFor(() => {
      expect(mockedFetchUnifiedSkillsList).toHaveBeenCalledWith({
        binding: { namespace: 'default', targetGroupNames: [] },
      })
    })
    expect(mockedFetchUnifiedSkillsList).not.toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'all' })
    )
    expect(mockedFetchUnifiedSkillsList).not.toHaveBeenCalledWith(
      expect.objectContaining({ scope: 'group' })
    )
  })

  it('uses settings-scoped text for the simple requires repository hint', async () => {
    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[]}
        setTeams={jest.fn()}
        editingTeamId={0}
        bots={[]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    fireEvent.click(await screen.findByTestId('simple-section-advanced-trigger'))

    expect(await screen.findByText('Settings repository hint.')).toBeInTheDocument()
    expect(screen.queryByText('Common repository hint.')).not.toBeInTheDocument()
  })

  it('keeps the basic settings visible as the primary creation flow', async () => {
    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[]}
        setTeams={jest.fn()}
        editingTeamId={0}
        bots={[]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    expect(await screen.findByLabelText('Display name')).toBeInTheDocument()
    expect(screen.getByTestId('simple-section-basic-content')).toBeInTheDocument()
    expect(screen.queryByTestId('simple-section-basic-trigger')).not.toBeInTheDocument()
  })

  it('waits for the execution engine catalog before enabling save', async () => {
    let resolveShells!: (value: unknown) => void
    mockedGetUnifiedShells.mockReturnValue(
      new Promise(resolve => {
        resolveShells = resolve
      })
    )
    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[]}
        setTeams={jest.fn()}
        editingTeamId={0}
        bots={[]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )
    fireEvent.change(await screen.findByLabelText('Display name'), {
      target: { value: 'Delayed engine catalog' },
    })
    const save = screen.getByRole('button', { name: /^save$/i })
    expect(save).toBeDisabled()
    fireEvent.click(save)
    expect(mockedCreateBot).not.toHaveBeenCalled()
    resolveShells({
      data: [
        { name: 'ClaudeCode', type: 'public', displayName: 'Claude Code', shellType: 'ClaudeCode' },
      ],
    })
    await waitFor(() => expect(save).toBeEnabled())
    fireEvent.click(save)
    await waitFor(() => expect(mockedCreateTeam).toHaveBeenCalled())
  })

  it('saves a new simple solo agent through bot and team payloads', async () => {
    const onSaved = jest.fn().mockResolvedValue(undefined)

    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[]}
        setTeams={jest.fn()}
        editingTeamId={0}
        bots={[]}
        setBots={jest.fn()}
        toast={jest.fn()}
        onSaved={onSaved}
      />
    )

    await waitFor(() => expect(mockedGetUnifiedModels).toHaveBeenCalled())

    fireEvent.change(await screen.findByLabelText('Display name'), {
      target: { value: 'New agent' },
    })
    fireEvent.click(screen.getByTestId('simple-additional-capabilities-toggle'))
    fireEvent.click(await screen.findByRole('button', { name: 'Add skill' }))
    fireEvent.click(await screen.findByTestId('simple-skill-preload-repo-reader'))
    fireEvent.click(screen.getByRole('button', { name: 'Add knowledge' }))
    fireEvent.change(screen.getByTestId('simple-prompt-textarea'), {
      target: { value: 'Answer with context.' },
    })
    // The added binding is revalidated before Save is allowed.
    await waitFor(() => expect(screen.getByRole('button', { name: 'Save' })).toBeEnabled())
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(mockedCreateBot).toHaveBeenCalledWith(
        expect.objectContaining({
          name: expect.stringMatching(/^agent-.+-bot$/),
          shell_name: 'ClaudeCode',
          system_prompt: 'Answer with context.',
          inherit_base_capabilities: true,
          capability_mode: 'manual',
          skills: ['repo-reader'],
          preload_skills: ['repo-reader'],
          preload_skill_refs: {
            'repo-reader': {
              skill_id: 5,
              namespace: 'default',
              is_public: false,
            },
          },
          target_group_names: [],
          default_knowledge_base_refs: [{ id: 10, name: 'Product Docs' }],
        })
      )
      expect(mockedCreateTeam).toHaveBeenCalledWith(
        expect.objectContaining({
          name: expect.stringMatching(/^agent-/),
          displayName: 'New agent',
          workflow: { mode: 'solo', leader_bot_id: 42 },
          bind_mode: ['chat', 'code', 'task'],
          bots: [{ bot_id: 42, bot_prompt: '', role: 'leader' }],
        })
      )
      expect(onSaved).toHaveBeenCalled()
    })
  })

  it('saves all default display locations for the default complex executor', async () => {
    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[]}
        setTeams={jest.fn()}
        editingTeamId={0}
        bots={[]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    await waitFor(() => expect(mockedGetUnifiedModels).toHaveBeenCalled())
    fireEvent.change(await screen.findByLabelText('Display name'), {
      target: { value: 'Code agent' },
    })
    fireEvent.click(screen.getByTestId('simple-section-advanced-trigger'))

    expect(screen.getByTestId('simple-bind-mode-summary')).toHaveTextContent(
      'Custom entry points · Chat, Code, Device'
    )

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(mockedCreateTeam).toHaveBeenCalledWith(
        expect.objectContaining({
          bind_mode: ['chat', 'code', 'task'],
        })
      )
    })
  })

  it('saves exactly the modules explicitly selected in advanced settings', async () => {
    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[]}
        setTeams={jest.fn()}
        editingTeamId={0}
        bots={[]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    await waitFor(() => expect(mockedGetUnifiedModels).toHaveBeenCalled())
    fireEvent.change(await screen.findByLabelText('Display name'), {
      target: { value: 'Device agent' },
    })
    fireEvent.click(screen.getByTestId('simple-section-advanced-trigger'))
    fireEvent.click(screen.getByTestId('simple-bind-mode-chat-card'))
    fireEvent.click(screen.getByTestId('simple-bind-mode-code-card'))

    expect(screen.getByTestId('simple-bind-mode-summary')).toHaveTextContent(
      'Custom entry points · Device'
    )

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(mockedCreateTeam).toHaveBeenCalledWith(
        expect.objectContaining({
          bind_mode: ['task'],
        })
      )
    })
  })

  it('preserves explicit modules when editing and restores automatic policy after clearing them', async () => {
    const team = makeTeam({ bind_mode: ['code'] })
    const codingBot = makeBot({
      shell_name: 'ClaudeCode',
      shell_type: 'ClaudeCode',
    })

    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[team]}
        setTeams={jest.fn()}
        editingTeamId={team.id}
        bots={[codingBot]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    expect(await screen.findByTestId('simple-bind-mode-summary')).toHaveTextContent(
      'Custom entry points · Code'
    )
    expect(screen.getByRole('checkbox', { name: /code/i })).toBeChecked()

    fireEvent.click(screen.getByTestId('simple-bind-mode-code-card'))
    expect(screen.getByTestId('simple-bind-mode-summary')).toHaveTextContent(
      'Default entry points · Code, Device'
    )

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(mockedUpdateTeam).toHaveBeenCalledWith(
        team.id,
        expect.objectContaining({
          bind_mode: ['code', 'task'],
        })
      )
    })
  })

  it('shows a persisted default module combination as automatic when reopened', async () => {
    const team = makeTeam({ bind_mode: ['chat'] })

    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[team]}
        setTeams={jest.fn()}
        editingTeamId={team.id}
        bots={[makeBot()]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    expect(await screen.findByTestId('simple-bind-mode-summary')).toHaveTextContent(
      'Default entry points · Chat'
    )
    expect(screen.getByRole('checkbox', { name: /chat/i })).not.toBeChecked()
  })

  it('lets an existing personal agent be distributed to a team', async () => {
    const team = makeTeam()
    const writableGroups = [
      {
        id: 7,
        name: 'engineering',
        display_name: 'Engineering',
        my_role: 'Developer',
      } as Group,
    ]

    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[team]}
        setTeams={jest.fn()}
        editingTeamId={team.id}
        bots={[makeBot()]}
        setBots={jest.fn()}
        toast={jest.fn()}
        writableGroups={writableGroups}
      />
    )

    fireEvent.click(await screen.findByTestId('capability-scope-team'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(mockedUpdateBot).toHaveBeenCalledWith(
        10,
        expect.objectContaining({
          target_group_names: ['engineering'],
        })
      )
      expect(mockedUpdateTeam).toHaveBeenCalled()
      expect(mockedSyncAgentBindings).toHaveBeenCalledWith(1, {
        group_names: ['engineering'],
      })
    })
  })

  it('shows a retained binding conflict and opens its removal controls', async () => {
    const team = makeTeam()
    const bot = makeBot({
      default_knowledge_base_refs: [{ id: 11, name: 'Revoked Library' }],
    })

    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[team]}
        setTeams={jest.fn()}
        editingTeamId={team.id}
        bots={[bot]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    // The catalog never returns library 11, so the retained binding is invalid.
    const conflict = await screen.findByRole('alert')
    expect(conflict).toHaveTextContent(/invalidBinding|Unavailable/)
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    expect(screen.getByTestId('simple-additional-capabilities-toggle')).toHaveAttribute(
      'aria-expanded',
      'true'
    )
    // The section content, including the removal controls, is rendered.
    expect(screen.getByRole('button', { name: 'Add knowledge' })).toBeInTheDocument()
  })

  it('loads writable groups when no group list is provided', async () => {
    const team = makeTeam()
    ;(listGroups as jest.Mock).mockResolvedValueOnce({
      total: 2,
      items: [
        {
          id: 7,
          name: 'engineering',
          display_name: 'Engineering',
          my_role: 'Developer',
        },
        {
          id: 8,
          name: 'readers',
          display_name: 'Readers',
          my_role: 'Reporter',
        },
      ],
    })

    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[team]}
        setTeams={jest.fn()}
        editingTeamId={team.id}
        bots={[makeBot()]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    fireEvent.click(await screen.findByTestId('capability-scope-team'))
    expect(await screen.findByTestId('capability-scope-group-engineering')).toBeInTheDocument()
    expect(screen.queryByTestId('capability-scope-group-readers')).not.toBeInTheDocument()

    const group = screen.getByTestId('capability-scope-group-engineering')
    if (group.getAttribute('aria-checked') !== 'true') fireEvent.click(group)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(mockedUpdateBot).toHaveBeenCalledWith(
        10,
        expect.objectContaining({
          target_group_names: ['engineering'],
        })
      )
    })
  })

  it('keeps a selected creation group without a parent callback', async () => {
    const writableGroups = [
      {
        id: 7,
        name: 'engineering',
        display_name: 'Engineering',
        my_role: 'Developer',
      } as Group,
    ]

    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[]}
        setTeams={jest.fn()}
        editingTeamId={0}
        bots={[]}
        setBots={jest.fn()}
        toast={jest.fn()}
        writableGroups={writableGroups}
      />
    )

    fireEvent.change(await screen.findByLabelText('Display name'), {
      target: { value: 'New group agent' },
    })
    fireEvent.click(screen.getByTestId('capability-scope-team'))
    const group = screen.getByTestId('capability-scope-group-engineering')
    expect(group).toHaveAttribute('aria-checked', 'true')
    fireEvent.click(group)
    expect(group).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByRole('button', { name: 'Save' })).toBeDisabled()
    fireEvent.click(group)
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(mockedCreateBot).toHaveBeenCalledWith(
        expect.objectContaining({
          target_group_names: ['engineering'],
        })
      )
    })
  })

  it('blocks a team save when the group list failed to refresh', async () => {
    ;(listGroups as jest.Mock)
      .mockResolvedValueOnce({
        total: 1,
        items: [{ id: 7, name: 'engineering', display_name: 'Engineering', my_role: 'Developer' }],
      })
      .mockRejectedValueOnce(new Error('group load failed'))

    const toast = jest.fn()
    const renderDialog = (open: boolean) => (
      <TeamEditDialog
        open={open}
        onClose={jest.fn()}
        teams={[]}
        setTeams={jest.fn()}
        editingTeamId={0}
        bots={[]}
        setBots={jest.fn()}
        toast={toast}
      />
    )

    const { rerender } = render(renderDialog(true))
    await waitFor(() => {
      expect(listGroups).toHaveBeenCalledTimes(1)
    })

    rerender(renderDialog(false))
    rerender(renderDialog(true))

    fireEvent.change(await screen.findByLabelText('Display name'), {
      target: { value: 'Blocked agent' },
    })
    fireEvent.click(screen.getByTestId('capability-scope-team'))

    expect(await screen.findByTestId('capability-scope-groups-error')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(toast).toHaveBeenCalledWith({
        variant: 'destructive',
        title: 'resource-library:messages.groups_load_failed',
      })
    })
    expect(mockedCreateBot).not.toHaveBeenCalled()
  })

  it('keeps editing an existing team saveable when the group list fails', async () => {
    const team = makeTeam()
    ;(listGroups as jest.Mock).mockRejectedValueOnce(new Error('group load failed'))
    mockedGetAgentBindings.mockResolvedValueOnce({
      agent_id: team.id,
      personal: true,
      group_names: ['engineering'],
    })

    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[team]}
        setTeams={jest.fn()}
        editingTeamId={team.id}
        bots={[makeBot()]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('capability-scope-team')).toHaveAttribute('aria-pressed', 'true')
    })
    expect(await screen.findByTestId('capability-scope-groups-error')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(mockedUpdateBot).toHaveBeenCalled()
    })
  })

  it('skips writable group loading when the create target is fixed', async () => {
    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[]}
        setTeams={jest.fn()}
        editingTeamId={0}
        bots={[]}
        setBots={jest.fn()}
        toast={jest.fn()}
        fixedCreateTargetLabel="Engineering"
      />
    )

    expect(await screen.findByTestId('team-fixed-create-target')).toBeInTheDocument()
    expect(listGroups).not.toHaveBeenCalled()
  })

  it('resets a stale creation group when the dialog reopens for another target', async () => {
    const writableGroups = [
      {
        id: 7,
        name: 'engineering',
        display_name: 'Engineering',
        my_role: 'Developer',
      } as Group,
      {
        id: 8,
        name: 'research',
        display_name: 'Research',
        my_role: 'Developer',
      } as Group,
    ]

    const renderDialog = (open: boolean, createTarget?: { scope: 'group'; groupName: string }) => (
      <TeamEditDialog
        open={open}
        onClose={jest.fn()}
        teams={[]}
        setTeams={jest.fn()}
        editingTeamId={0}
        bots={[]}
        setBots={jest.fn()}
        toast={jest.fn()}
        writableGroups={writableGroups}
        createTarget={
          createTarget
            ? {
                scope: 'group',
                groupName: createTarget.groupName,
                groupNames: [createTarget.groupName],
              }
            : undefined
        }
      />
    )

    const { rerender } = render(renderDialog(true))

    fireEvent.click(await screen.findByTestId('capability-scope-team'))
    fireEvent.click(screen.getByTestId('capability-scope-group-engineering'))

    rerender(renderDialog(false))
    rerender(renderDialog(true, { scope: 'group', groupName: 'research' }))

    fireEvent.change(await screen.findByLabelText('Display name'), {
      target: { value: 'Reopened agent' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(mockedCreateBot).toHaveBeenCalledWith(
        expect.objectContaining({
          target_group_names: ['research'],
        })
      )
    })
  })

  it('confirms before removing all team publication bindings', async () => {
    const team = makeTeam()
    mockedGetAgentBindings.mockResolvedValueOnce({
      agent_id: team.id,
      personal: true,
      group_names: ['engineering'],
    })

    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[team]}
        setTeams={jest.fn()}
        editingTeamId={team.id}
        bots={[makeBot()]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('capability-scope-team')).toHaveAttribute('aria-pressed', 'true')
    })
    fireEvent.click(screen.getByTestId('capability-scope-personal'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByText('Confirm private scope')).toBeInTheDocument()
    expect(mockedUpdateBot).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('confirm-team-private-scope'))

    await waitFor(() => {
      expect(mockedSyncAgentBindings).toHaveBeenCalledWith(team.id, {
        group_names: [],
      })
    })
  })

  it('confirms before removing one of multiple team publication bindings', async () => {
    const team = makeTeam()
    const writableGroups = [
      {
        id: 7,
        name: 'engineering',
        display_name: 'Engineering',
        my_role: 'Developer',
      } as Group,
      {
        id: 8,
        name: 'research',
        display_name: 'Research',
        my_role: 'Developer',
      } as Group,
    ]
    mockedGetAgentBindings.mockResolvedValueOnce({
      agent_id: team.id,
      personal: true,
      group_names: ['engineering', 'research'],
    })

    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[team]}
        setTeams={jest.fn()}
        editingTeamId={team.id}
        bots={[makeBot()]}
        setBots={jest.fn()}
        toast={jest.fn()}
        writableGroups={writableGroups}
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('capability-scope-group-research')).toBeChecked()
    })
    fireEvent.click(screen.getByTestId('capability-scope-group-research'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(await screen.findByText('Confirm private scope')).toBeInTheDocument()
    expect(mockedUpdateBot).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('confirm-team-private-scope'))

    await waitFor(() => {
      expect(mockedSyncAgentBindings).toHaveBeenCalledWith(team.id, {
        group_names: ['engineering'],
      })
    })
  })

  it('locks the technical name until forced and confirms a rename', async () => {
    const team = makeTeam()

    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[team]}
        setTeams={jest.fn()}
        editingTeamId={team.id}
        bots={[makeBot()]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    const nameInput = await screen.findByTestId('team-technical-name-input')
    expect(nameInput).toBeDisabled()

    fireEvent.click(screen.getByTestId('enable-team-technical-name-edit'))
    fireEvent.change(nameInput, { target: { value: 'renamed-agent' } })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    expect(mockedUpdateBot).not.toHaveBeenCalled()
    fireEvent.change(screen.getByTestId('team-identity-confirmation-input'), {
      target: { value: team.name },
    })
    fireEvent.click(screen.getByTestId('confirm-team-identity-change'))

    await waitFor(() => {
      expect(mockedUpdateTeam).toHaveBeenCalledWith(
        team.id,
        expect.objectContaining({ name: 'renamed-agent' }),
        {
          forceIdentityChange: true,
          confirmName: team.name,
        }
      )
    })
  })

  it('locks the technical name again after the edit dialog is reopened', async () => {
    const team = makeTeam()
    const props = {
      onClose: jest.fn(),
      teams: [team],
      setTeams: jest.fn(),
      editingTeamId: team.id,
      bots: [makeBot()],
      setBots: jest.fn(),
      toast: jest.fn(),
    }
    const { rerender } = render(<TeamEditDialog {...props} open />)

    fireEvent.click(await screen.findByTestId('enable-team-technical-name-edit'))
    expect(screen.getByTestId('team-technical-name-input')).toBeEnabled()
    expect(screen.getByTestId('team-identity-change-warning')).toBeInTheDocument()

    rerender(<TeamEditDialog {...props} open={false} />)
    rerender(<TeamEditDialog {...props} open />)

    expect(await screen.findByTestId('team-technical-name-input')).toBeDisabled()
    expect(screen.queryByTestId('team-identity-change-warning')).not.toBeInTheDocument()
  })

  it('toggles the technical name lock and discards an unconfirmed rename', async () => {
    const team = makeTeam()

    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[team]}
        setTeams={jest.fn()}
        editingTeamId={team.id}
        bots={[makeBot()]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    const nameInput = await screen.findByTestId('team-technical-name-input')
    const lockButton = screen.getByTestId('enable-team-technical-name-edit')

    fireEvent.click(lockButton)
    fireEvent.change(nameInput, { target: { value: 'unconfirmed-name' } })
    fireEvent.click(lockButton)

    expect(nameInput).toBeDisabled()
    expect(nameInput).toHaveValue(team.name)
    expect(screen.queryByTestId('team-identity-change-warning')).not.toBeInTheDocument()
  })

  it('distributes an existing personal agent to multiple teams', async () => {
    const team = makeTeam()
    const writableGroups = [
      {
        id: 7,
        name: 'engineering',
        display_name: 'Engineering',
        my_role: 'Developer',
      } as Group,
      {
        id: 8,
        name: 'research',
        display_name: 'Research',
        my_role: 'Developer',
      } as Group,
    ]

    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[team]}
        setTeams={jest.fn()}
        editingTeamId={team.id}
        bots={[makeBot()]}
        setBots={jest.fn()}
        toast={jest.fn()}
        writableGroups={writableGroups}
      />
    )

    fireEvent.click(await screen.findByTestId('capability-scope-team'))
    fireEvent.click(screen.getByTestId('capability-scope-group-research'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(mockedUpdateBot).toHaveBeenCalledWith(
        10,
        expect.objectContaining({
          target_group_names: ['engineering', 'research'],
        })
      )
      expect(mockedSyncAgentBindings).toHaveBeenCalledWith(1, {
        group_names: ['engineering', 'research'],
      })
    })
  })

  it('sends the Team context when saving an existing group agent', async () => {
    const team = makeTeam({ id: 77, namespace: 'engineering' })
    mockedGetAgentBindings.mockResolvedValueOnce({
      agent_id: team.id,
      personal: false,
      group_names: ['engineering'],
    })

    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[team]}
        setTeams={jest.fn()}
        editingTeamId={team.id}
        bots={[makeBot({ namespace: 'default' })]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    fireEvent.change(await screen.findByLabelText('Display name'), {
      target: { value: 'Group editable agent' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(mockedUpdateBot).toHaveBeenCalledWith(
        10,
        expect.objectContaining({ team_id: team.id })
      )
    })
  })

  it('loads all existing team bindings when editing an agent', async () => {
    const team = makeTeam({ namespace: 'default' })
    const writableGroups = [
      {
        id: 7,
        name: 'engineering',
        display_name: 'Engineering',
        my_role: 'Maintainer',
      } as Group,
      {
        id: 8,
        name: 'research',
        display_name: 'Research',
        my_role: 'Developer',
      } as Group,
    ]
    mockedGetAgentBindings.mockResolvedValueOnce({
      agent_id: team.id,
      personal: false,
      group_names: ['engineering', 'research'],
    })

    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[team]}
        setTeams={jest.fn()}
        editingTeamId={team.id}
        bots={[makeBot({ namespace: 'default' })]}
        setBots={jest.fn()}
        toast={jest.fn()}
        writableGroups={writableGroups}
      />
    )

    await waitFor(() => {
      expect(screen.getByTestId('capability-scope-team')).toHaveAttribute('aria-pressed', 'true')
      expect(screen.getByTestId('capability-scope-group-engineering')).toBeChecked()
      expect(screen.getByTestId('capability-scope-group-research')).toBeChecked()
    })
  })

  it('preserves an existing personal skill when reopening a team-distributed agent', async () => {
    const team = makeTeam({ namespace: 'default' })
    const personalSkillRef = {
      skill_id: 92,
      namespace: 'default',
      is_public: false,
      content_hash: 'sha256:personal-skill',
    }
    mockedGetAgentBindings.mockResolvedValueOnce({
      agent_id: team.id,
      personal: false,
      group_names: ['engineering'],
    })

    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[team]}
        setTeams={jest.fn()}
        editingTeamId={team.id}
        bots={[
          makeBot({
            skills: ['h52wbox-cloud'],
            skill_refs: {
              'h52wbox-cloud': personalSkillRef,
            },
          }),
        ]}
        setBots={jest.fn()}
        toast={jest.fn()}
        writableGroups={[
          {
            id: 7,
            name: 'engineering',
            display_name: 'Engineering',
            my_role: 'Developer',
          } as Group,
        ]}
      />
    )

    fireEvent.click(await screen.findByTestId('simple-additional-capabilities-toggle'))
    await waitFor(() => {
      expect(mockedFetchUnifiedSkillsList).toHaveBeenCalledWith({
        binding: { botId: 10, namespace: 'default', targetGroupNames: ['engineering'] },
      })
      expect(screen.getByText('h52wbox-cloud')).toBeInTheDocument()
    })

    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(mockedUpdateBot).toHaveBeenCalledWith(
        10,
        expect.objectContaining({
          skills: ['h52wbox-cloud'],
          skill_refs: {
            'h52wbox-cloud': personalSkillRef,
          },
          target_group_names: ['engineering'],
        })
      )
    })
  })

  it('lets an existing personal agent be published to the marketplace', async () => {
    const team = makeTeam()

    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[team]}
        setTeams={jest.fn()}
        editingTeamId={team.id}
        bots={[makeBot()]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    fireEvent.click(await screen.findByTestId('capability-scope-marketplace'))
    fireEvent.click(screen.getByTestId('team-marketplace-example-conversations-add'))
    fireEvent.change(screen.getByTestId('team-marketplace-example-conversations-title-0'), {
      target: { value: 'Item A' },
    })
    fireEvent.change(screen.getByTestId('team-marketplace-example-conversations-url-0'), {
      target: { value: 'https://a.invalid/x/y' },
    })
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(mockedCreateListing).toHaveBeenCalledWith(
        expect.objectContaining({
          resource_type: 'agent',
          source_id: 1,
          example_conversations: [
            {
              title: 'Item A',
              url: 'https://a.invalid/x/y',
            },
          ],
        })
      )
      expect(mockedCreateListing.mock.calls[0][0]).not.toHaveProperty('name')
    })
  })

  it('closes after the agent is saved when marketplace publication fails', async () => {
    const team = makeTeam()
    const onClose = jest.fn()
    const toast = jest.fn()
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined)
    mockedCreateListing.mockRejectedValueOnce(new Error('Publication unavailable'))

    render(
      <TeamEditDialog
        open
        onClose={onClose}
        teams={[team]}
        setTeams={jest.fn()}
        editingTeamId={team.id}
        bots={[makeBot()]}
        setBots={jest.fn()}
        toast={toast}
        onSaved={() => {
          toast({ title: 'Saved' })
        }}
      />
    )

    fireEvent.click(await screen.findByTestId('capability-scope-marketplace'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(mockedUpdateTeam).toHaveBeenCalled()
      expect(mockedCreateListing).toHaveBeenCalled()
      expect(mockInvalidateTeams).toHaveBeenCalled()
      expect(onClose).toHaveBeenCalled()
    })
    expect(toast).toHaveBeenLastCalledWith({
      variant: 'destructive',
      title: 'resource-library:messages.agent_saved_publication_failed',
    })
    consoleError.mockRestore()
  })

  it('lets a published team agent be distributed to personal scope', async () => {
    const team = makeTeam({ namespace: 'engineering', publication_status: 'published' })
    mockedUpdateTeam.mockResolvedValueOnce({ ...team, namespace: 'default' })

    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[team]}
        setTeams={jest.fn()}
        editingTeamId={team.id}
        bots={[makeBot({ namespace: 'engineering' })]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    fireEvent.click(await screen.findByTestId('capability-scope-personal'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))
    fireEvent.change(screen.getByTestId('team-identity-confirmation-input'), {
      target: { value: team.name },
    })
    fireEvent.click(screen.getByTestId('confirm-team-identity-change'))

    await waitFor(() => {
      expect(mockedUpdateTeam).toHaveBeenCalledWith(
        1,
        expect.objectContaining({
          namespace: 'default',
        }),
        {
          forceIdentityChange: true,
          confirmName: team.name,
        }
      )
      expect(mockedSyncAgentBindings).toHaveBeenCalledWith(1, {
        group_names: [],
      })
      expect(mockedBindAgent).not.toHaveBeenCalled()
      expect(mockedArchiveListing).toHaveBeenCalledWith(1)
    })
  })

  it('lets a team agent be published to the marketplace', async () => {
    const team = makeTeam({ namespace: 'engineering' })
    mockedUpdateTeam.mockResolvedValueOnce(team)

    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[team]}
        setTeams={jest.fn()}
        editingTeamId={team.id}
        bots={[makeBot({ namespace: 'engineering' })]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    fireEvent.click(await screen.findByTestId('capability-scope-marketplace'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(mockedCreateListing).toHaveBeenCalledWith(
        expect.objectContaining({
          resource_type: 'agent',
          source_id: 1,
        })
      )
      expect(mockedCreateListing.mock.calls[0][0]).not.toHaveProperty('name')
    })
  })

  it('saves preload skills when the simple form uses the Claude Code executor', async () => {
    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[]}
        setTeams={jest.fn()}
        editingTeamId={0}
        bots={[]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    await waitFor(() => expect(mockedGetUnifiedModels).toHaveBeenCalled())

    fireEvent.change(await screen.findByLabelText('Display name'), {
      target: { value: 'Code agent' },
    })
    fireEvent.click(screen.getByTestId('simple-executor-complex-card'))
    fireEvent.click(screen.getByTestId('simple-coding-runtime-claude_code-card'))
    fireEvent.click(screen.getByTestId('simple-additional-capabilities-toggle'))
    fireEvent.click(await screen.findByRole('button', { name: 'Add skill' }))
    fireEvent.click(await screen.findByTestId('simple-skill-preload-repo-reader'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(mockedCreateBot).toHaveBeenCalledWith(
        expect.objectContaining({
          shell_name: 'ClaudeCode',
          skills: ['repo-reader'],
          preload_skills: ['repo-reader'],
          preload_skill_refs: {
            'repo-reader': {
              skill_id: 5,
              namespace: 'default',
              is_public: false,
            },
          },
        })
      )
    })
  })

  it('keeps Claude Code as the default execution engine', async () => {
    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[]}
        setTeams={jest.fn()}
        editingTeamId={0}
        bots={[]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    await waitFor(() => expect(mockedGetUnifiedModels).toHaveBeenCalled())

    fireEvent.change(await screen.findByLabelText('Display name'), {
      target: { value: 'Code agent' },
    })
    fireEvent.click(screen.getByTestId('simple-executor-complex-card'))
    fireEvent.click(screen.getByRole('button', { name: 'Save' }))

    await waitFor(() => {
      expect(mockedCreateBot).toHaveBeenCalledWith(
        expect.objectContaining({
          shell_name: 'ClaudeCode',
        })
      )
    })
  })

  it('opens non-solo existing agents in the advanced path', async () => {
    const team = makeTeam({ workflow: { mode: 'pipeline' } })

    render(
      <TeamEditDialog
        open
        onClose={jest.fn()}
        teams={[team]}
        setTeams={jest.fn()}
        editingTeamId={team.id}
        bots={[makeBot()]}
        setBots={jest.fn()}
        toast={jest.fn()}
      />
    )

    expect(await screen.findByTestId('select-mode-radio-pipeline')).toBeChecked()
    expect(screen.queryByTestId('simple-section-model')).not.toBeInTheDocument()
    expect(
      screen
        .getByTestId('team-display-name-input')
        .compareDocumentPosition(screen.getByTestId('select-mode-radio-pipeline')) &
        Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy()
  })
})
