// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import '@testing-library/jest-dom'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import type { ComponentProps } from 'react'

import { teamApis } from '@/apis/team'
import { userApis } from '@/apis/user'
import { QuickAccessCards } from '@/features/tasks/components/chat/QuickAccessCards'
import type {
  QuickAccessResponse,
  QuickLaunchResponse,
  QuickLaunchInputPreset,
  Team,
} from '@/types/api'

import {
  makeTeam,
  makeQuickLaunchFavoriteAgent,
  makeInputPreset,
  quickAccess,
  quickTeam,
  systemFunction,
  codeReview,
  favoriteTeams,
  orderedQuickAccess,
  favoriteAgents,
} from './quick-launch/quickLaunchFixtures'

const routerPush = jest.fn()

jest.mock('next/navigation', () => ({
  useRouter: () => ({
    push: routerPush,
  }),
}))

jest.mock('@/apis/team', () => ({ teamApis: { getTeam: jest.fn() } }))

jest.mock('@/apis/user', () => ({
  userApis: {
    getQuickAccess: jest.fn(),
    getQuickLaunch: jest.fn(),
    getCurrentUser: jest.fn(),
    updateUser: jest.fn(),
  },
}))

jest.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({
    t: (key: string) => {
      const translations: Record<string, string> = {
        'common:teams.no_description': 'No description',
        'common:teams.more': 'More',
        'common:teams.select_team': 'Select team',
        'common:teams.search_team': 'Search team',
        'common:teams.search_all_agents': 'Search all agents...',
        'common:teams.no_match': 'No match',
        'common:teams.reorder_quick_access': 'Drag to reorder',
        'teams.create_first_team': 'Create Agent',
        'teams.no_teams_title': 'No teams',
        'teams.no_teams_description': 'Create a team first',
        'teams.loading': 'Loading teams...',
        'teams.load_failed_title': 'Failed to load agents',
        'teams.load_failed_description': 'Something went wrong. Please try again.',
        'teams.retry': 'Retry',
        'teams.refresh_page': 'Refresh page',
      }

      return translations[key] || key
    },
  }),
}))

jest.mock('@/hooks/use-toast', () => ({
  useToast: () => ({
    toast: jest.fn(),
  }),
}))

jest.mock('@/features/settings/components/TeamEditDialog', () => ({
  __esModule: true,
  default: ({ open, onClose }: { open: boolean; onClose: () => void }) =>
    open ? (
      <div data-testid="simple-team-edit-dialog">
        Simple Team Edit Dialog
        <button type="button" onClick={onClose}>
          Close dialog
        </button>
      </div>
    ) : null,
}))

const mockedUserApis = jest.mocked(userApis)
const { getQuickAccess: mockGetQuickAccess, getQuickLaunch: mockGetQuickLaunch } = mockedUserApis

async function reorderFavorites() {
  fireEvent.click(screen.getByText('More'))
  const hiddenTeamHandle = await screen.findByTestId('quick-access-sort-handle-5')
  const targetTeamRow = await screen.findByTestId('quick-access-more-team-team-two')

  fireEvent.dragStart(hiddenTeamHandle, {
    dataTransfer: {
      effectAllowed: '',
      setData: jest.fn(),
    },
  })
  fireEvent.dragOver(targetTeamRow, {
    dataTransfer: {
      dropEffect: '',
    },
  })
  fireEvent.drop(targetTeamRow)
}

const renderQuickAccessCards = (
  teams: Team[],
  {
    quickAccess: access,
    ...props
  }: Partial<ComponentProps<typeof QuickAccessCards>> & { quickAccess?: QuickAccessResponse } = {}
) => {
  if (access) mockGetQuickAccess.mockResolvedValueOnce(access)

  return render(
    <QuickAccessCards
      teams={teams}
      selectedTeam={null}
      onTeamSelect={jest.fn()}
      currentMode="chat"
      {...props}
    />
  )
}

async function openPresentationLauncher(
  presets: QuickLaunchInputPreset[],
  handlers: Partial<
    Pick<ComponentProps<typeof QuickAccessCards>, 'onTeamSelect' | 'onPhraseSelect'>
  > = {}
) {
  mockGetQuickLaunch.mockResolvedValueOnce({
    system_functions: [systemFunction({ input_presets: presets })],
    favorite_agents: [],
  })
  renderQuickAccessCards(
    [makeTeam({ id: 2, name: 'system-team', description: 'System description' })],
    { onPhraseSelect: jest.fn(), ...handlers }
  )
  fireEvent.click(await screen.findByText('Create PPT'))
}

describe('QuickAccessCards', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockGetQuickAccess.mockReset()
    mockGetQuickLaunch.mockReset()
    jest.mocked(teamApis.getTeam).mockReset()
    routerPush.mockClear()
    sessionStorage.clear()
    mockGetQuickLaunch.mockResolvedValue({
      system_functions: [],
      favorite_agents: [],
    })
    mockGetQuickAccess.mockResolvedValue(quickAccess(0))
    mockedUserApis.getCurrentUser.mockResolvedValue({
      id: 1,
      user_name: 'user',
      email: 'user@example.com',
      is_active: true,
      created_at: '2026-05-09T00:00:00Z',
      updated_at: '2026-05-09T00:00:00Z',
      git_info: [],
      preferences: {
        send_key: 'enter',
        quick_access: {
          version: 2,
          teams: [2, 3],
        },
      },
    })
    mockedUserApis.updateUser.mockResolvedValue(
      {} as Awaited<ReturnType<typeof userApis.updateUser>>
    )
  })

  test('renders quick access teams with display names and hides unlisted teams', async () => {
    mockGetQuickLaunch.mockResolvedValueOnce({
      system_functions: [],
      favorite_agents: [
        makeQuickLaunchFavoriteAgent(2, 'system-team', 'System Team Display'),
        makeQuickLaunchFavoriteAgent(3, 'favorite-team', 'Favorite Team Display'),
      ],
    } satisfies QuickLaunchResponse)

    renderQuickAccessCards(
      [
        makeTeam({ id: 1, name: 'unlisted-team', description: 'Should not appear' }),
        makeTeam({ id: 2, name: 'system-team', description: 'System description' }),
        makeTeam({ id: 3, name: 'favorite-team', description: 'Favorite description' }),
      ],
      {
        quickAccess: quickAccess(2, {
          system_team_ids: [2],
          user_version: 1,
          show_system_recommended: true,
          teams: [
            quickTeam(2, 'system-team', 'System Team Display', true),
            quickTeam(3, 'favorite-team', 'Favorite Team Display'),
          ],
        }),
      }
    )

    expect(await screen.findByText('System Team Display')).toBeInTheDocument()
    expect(screen.getByText('Favorite Team Display')).toBeInTheDocument()
    expect(screen.queryByText('unlisted-team')).not.toBeInTheDocument()
    expect(screen.queryByText('Should not appear')).not.toBeInTheDocument()
  })

  test.each([false, true])('places a linked agent first (configured: %s)', async configured => {
    const team = makeTeam({ id: 65, name: 'linked-agent', displayName: 'Linked agent' })
    const general = {
      type: 'system_function' as const,
      id: 'general',
      title: 'General recommendation',
      team_id: 2,
      name: 'general-agent',
      enabled: true,
      order: 0,
      input_presets: [],
    }
    const existing = { ...general, id: 'linked', title: 'Configured agent', team_id: team.id }
    mockGetQuickLaunch.mockResolvedValueOnce({
      system_functions: configured ? [general, existing] : [general],
      favorite_agents: [],
    })
    renderQuickAccessCards([team], { selectedTeam: team, recommendedTeam: team })

    await screen.findByText(general.title)
    const cards = screen.getAllByTestId(/^quick-launcher-system_function-/)
    expect(cards).toHaveLength(2)
    expect(cards[0]).toHaveTextContent(configured ? existing.title : 'Linked agent')
    expect(cards[1]).toHaveTextContent(general.title)
  })

  test.each([false, true])(
    'keeps open presets only for the newly recommended agent (same agent: %s)',
    async sameAgent => {
      const presetTeam = makeTeam({ id: 2, name: 'Presentation agent' })
      const linkedTeam = sameAgent ? presetTeam : makeTeam({ id: 65, name: 'Linked agent' })
      mockGetQuickLaunch.mockResolvedValueOnce({
        system_functions: [
          {
            type: 'system_function',
            id: 'create_ppt',
            title: 'Create PPT',
            team_id: presetTeam.id,
            name: presetTeam.name,
            enabled: true,
            order: 0,
            input_presets: [makeInputPreset('Create a presentation')],
          },
        ],
        favorite_agents: [],
      })
      const props = {
        teams: [presetTeam, linkedTeam],
        onTeamSelect: jest.fn(),
        currentMode: 'chat' as const,
      }
      const { rerender } = render(<QuickAccessCards {...props} selectedTeam={presetTeam} />)
      fireEvent.click(await screen.findByText('Create PPT'))
      expect(screen.getByTestId('quick-phrase-list')).toBeInTheDocument()

      rerender(
        <QuickAccessCards {...props} selectedTeam={linkedTeam} recommendedTeam={linkedTeam} />
      )

      if (sameAgent) {
        expect(screen.getByTestId('quick-phrase-list')).toBeInTheDocument()
      } else {
        expect(screen.queryByTestId('quick-phrase-list')).not.toBeInTheDocument()
        const cards = screen.getAllByTestId(/^quick-launcher-system_function-/)
        expect(cards[0]).toHaveTextContent('Linked agent')
      }
    }
  )

  test('renders system functions and favorite agents in separate rows', async () => {
    mockGetQuickLaunch.mockResolvedValueOnce({
      system_functions: [
        systemFunction({ input_presets: [makeInputPreset('帮我创建一个 xxx 的 PPT')] }),
      ],
      favorite_agents: [
        {
          type: 'favorite_agent',
          id: 3,
          team_id: 3,
          name: 'favorite-team',
          title: 'Favorite Team Display',
          quick_phrases: ['帮我生成周报'],
          input_presets: [makeInputPreset('帮我生成周报')],
        },
      ],
    } satisfies QuickLaunchResponse)

    renderQuickAccessCards(
      [
        makeTeam({ id: 2, name: 'system-team', description: 'System description' }),
        makeTeam({ id: 3, name: 'favorite-team', description: 'Favorite description' }),
      ],
      { quickAccess: quickAccess() }
    )

    expect(await screen.findByTestId('quick-launch-system-row')).toHaveTextContent('Create PPT')
    expect(screen.getByTestId('quick-launch-favorites-row')).toHaveTextContent(
      'Favorite Team Display'
    )
  })

  test('shows quick phrases after clicking a launcher and fills input without sending', async () => {
    const onPhraseSelect = jest.fn()
    const onTeamSelect = jest.fn()
    await openPresentationLauncher(
      [makeInputPreset('帮我创建一个 xxx 的 PPT'), makeInputPreset('把这份大纲整理成 PPT')],
      { onTeamSelect, onPhraseSelect }
    )

    expect(screen.queryByTestId('quick-launch-cards')).not.toBeInTheDocument()
    expect(screen.getByTestId('quick-phrase-list')).toBeInTheDocument()
    expect(screen.getByTestId('quick-phrase-back')).toHaveTextContent('Create PPT')

    fireEvent.click(screen.getByText('帮我创建一个 xxx 的 PPT'))

    expect(onTeamSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 2 }))
    expect(onPhraseSelect).toHaveBeenCalledWith('帮我创建一个 xxx 的 PPT')
  })

  test('shows an attachment icon on quick presets that include attachments', async () => {
    await openPresentationLauncher([
      makeInputPreset('把附件整理成 PPT', { source_attachment_ids: [10] }),
      makeInputPreset('空白创建 PPT'),
    ])

    expect(screen.getByTestId('quick-phrase-attachment-icon-0')).toBeInTheDocument()
    expect(screen.queryByTestId('quick-phrase-attachment-icon-1')).not.toBeInTheDocument()
  })

  test('animates quick phrase panel in and out before restoring quick cards', async () => {
    await openPresentationLauncher([makeInputPreset('帮我创建一个 xxx 的 PPT')])

    expect(screen.getByTestId('quick-phrase-list')).toHaveClass('animate-in')
    expect(screen.getByTestId('quick-phrase-list')).toHaveClass('fade-in-0')

    jest.useFakeTimers()
    try {
      fireEvent.click(screen.getByTestId('quick-phrase-back'))

      expect(screen.getByTestId('quick-phrase-list')).toHaveClass('animate-out')
      expect(screen.queryByTestId('quick-launch-cards')).not.toBeInTheDocument()

      act(() => {
        jest.advanceTimersByTime(160)
      })
    } finally {
      jest.useRealTimers()
    }

    expect(screen.queryByTestId('quick-phrase-list')).not.toBeInTheDocument()
    expect(screen.getByTestId('quick-launch-cards')).toBeInTheDocument()
  })

  test('staggers quick phrases with horizontal slide-in animation', async () => {
    await openPresentationLauncher([
      makeInputPreset('第一句'),
      makeInputPreset('第二句'),
      makeInputPreset('第三句'),
    ])

    expect(screen.getByTestId('quick-phrase-0')).toHaveClass('slide-in-from-left-2')
    expect(screen.getByTestId('quick-phrase-1')).toHaveClass('slide-in-from-left-2')
    expect(screen.getByTestId('quick-phrase-2')).toHaveClass('slide-in-from-left-2')
    expect(screen.getByTestId('quick-phrase-0')).toHaveStyle({ animationDelay: '0ms' })
    expect(screen.getByTestId('quick-phrase-1')).toHaveStyle({ animationDelay: '35ms' })
    expect(screen.getByTestId('quick-phrase-2')).toHaveStyle({ animationDelay: '70ms' })
  })

  test('keeps quick cards visible when a launcher has no quick phrases', async () => {
    const onPhraseSelect = jest.fn()
    const onTeamSelect = jest.fn()
    await openPresentationLauncher([], { onTeamSelect, onPhraseSelect })

    expect(onTeamSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 2 }))
    expect(onPhraseSelect).not.toHaveBeenCalled()
    expect(screen.getByTestId('quick-launch-cards')).toBeInTheDocument()
    expect(screen.queryByTestId('quick-phrase-list')).not.toBeInTheDocument()
    expect(screen.getByTestId('quick-launcher-system_function-system-create_ppt')).toHaveClass(
      'bg-primary/5'
    )
  })

  test.each([false, true])(
    'carries the linked recommendation across modes (configured: %s)',
    async configured => {
      const linked = makeTeam({ id: 65, name: 'Linked code agent', bind_mode: ['code'] })
      if (configured) {
        mockGetQuickLaunch.mockResolvedValueOnce({
          system_functions: [
            {
              type: 'system_function',
              id: 'code_review',
              title: 'Configured code agent',
              team_id: linked.id,
              name: linked.name,
              bind_mode: ['code'],
              enabled: true,
              order: 0,
              input_presets: [makeInputPreset('Review changes')],
            },
          ],
          favorite_agents: [],
        })
      }
      renderQuickAccessCards([linked], { recommendedTeam: linked })

      fireEvent.click(await screen.findByText(configured ? 'Configured code agent' : linked.name))
      const destination = new URL(routerPush.mock.calls[0][0], window.location.origin)
      expect(destination.pathname).toBe('/chat')
      expect(Object.fromEntries(destination.searchParams)).toEqual({
        teamId: '65',
        agent: 'code',
        recommend: '1',
        ...(configured ? { quickLauncher: 'system:code_review', showPresets: '1' } : {}),
      })
    }
  )

  test('routes code-only system functions to code mode with the target team selected', async () => {
    const onTeamSelect = jest.fn()
    mockGetQuickLaunch.mockResolvedValueOnce({
      system_functions: [codeReview()],
      favorite_agents: [],
    } satisfies QuickLaunchResponse)

    renderQuickAccessCards([], { onTeamSelect })

    fireEvent.click(await screen.findByText('Code Review'))

    expect(onTeamSelect).not.toHaveBeenCalled()
    expect(routerPush).toHaveBeenCalledWith(
      '/chat?teamId=7&quickLauncher=system%3Acode_review&agent=code'
    )
  })

  test('routes code-only system function quick phrases to chat code-agent mode with prefilled input', async () => {
    const onTeamSelect = jest.fn()
    const onPhraseSelect = jest.fn()
    mockGetQuickLaunch.mockResolvedValueOnce({
      system_functions: [codeReview([makeInputPreset('Review this change')])],
      favorite_agents: [],
    } satisfies QuickLaunchResponse)

    renderQuickAccessCards([], { onTeamSelect, onPhraseSelect })

    fireEvent.click(await screen.findByText('Code Review'))

    expect(onTeamSelect).not.toHaveBeenCalled()
    expect(onPhraseSelect).not.toHaveBeenCalled()
    expect(sessionStorage.getItem('pendingTaskPrompt')).toBeNull()
    expect(routerPush).toHaveBeenCalledWith(
      '/chat?teamId=7&quickLauncher=system%3Acode_review&showPresets=1&agent=code'
    )
  })

  test('restores a cross-page system function preset list from launch intent', async () => {
    const onTeamSelect = jest.fn()
    const onPresetSelect = jest.fn()
    const onLaunchIntentConsumed = jest.fn()
    const preset = makeInputPreset('Review this change', {
      id: 'review',
      title: 'Review change',
      options: {
        enable_deep_thinking: false,
        enable_clarification: true,
        force_override: true,
        selected_skill_names: ['code-review'],
      },
    })
    mockGetQuickLaunch.mockResolvedValueOnce({
      system_functions: [codeReview([preset])],
      favorite_agents: [],
    } satisfies QuickLaunchResponse)

    renderQuickAccessCards([makeTeam({ id: 7, name: 'coding-agent', bind_mode: ['code'] })], {
      onTeamSelect,
      onPresetSelect,
      currentMode: 'code',
      launchIntent: {
        teamId: 7,
        launcherKey: 'system:code_review',
        showPresets: true,
      },
      onLaunchIntentConsumed,
    })

    expect(await screen.findByTestId('quick-phrase-list')).toBeInTheDocument()
    expect(screen.getByTestId('quick-phrase-back')).toHaveTextContent('Code Review')
    expect(onTeamSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 7 }))
    expect(onLaunchIntentConsumed).toHaveBeenCalled()

    fireEvent.click(screen.getByText('Review change'))

    expect(onPresetSelect).toHaveBeenCalledWith({
      launcher: expect.objectContaining({ key: 'system:code_review' }),
      preset,
    })
  })

  test('does not preselect a launcher from the initial selected team', async () => {
    mockGetQuickLaunch.mockResolvedValueOnce({
      system_functions: [systemFunction({ id: 'system_config', title: 'System Config' })],
      favorite_agents: [],
    } satisfies QuickLaunchResponse)
    const selectedTeam = makeTeam({ id: 2, name: 'system-team', description: 'System description' })

    renderQuickAccessCards([selectedTeam], { selectedTeam })

    const systemCard = await screen.findByTestId(
      'quick-launcher-system_function-system-system_config'
    )

    expect(systemCard).not.toHaveClass('bg-primary/5')
    expect(screen.getByText('System Config')).not.toHaveClass('text-primary')
  })

  test('does not fall back to all teams when quick access has no teams', async () => {
    renderQuickAccessCards(
      [makeTeam({ id: 1, name: 'regular-team', description: 'Regular description' })],
      { quickAccess: quickAccess(1) }
    )

    await waitFor(() => expect(mockGetQuickAccess).toHaveBeenCalled())

    expect(screen.queryByText('regular-team')).not.toBeInTheDocument()
  })

  test('renders launchers before the catalog or favorites metadata and fetches details on click', async () => {
    mockGetQuickAccess.mockReturnValue(new Promise(() => {}))
    mockGetQuickLaunch.mockResolvedValue({
      system_functions: [],
      favorite_agents: [makeQuickLaunchFavoriteAgent(42, 'early-agent', 'Early Agent')],
    })
    const team = makeTeam({ id: 42, name: 'early-agent' })
    const getTeam = jest.mocked(teamApis.getTeam)
    let resolveTeam!: (value: Team) => void
    getTeam.mockReturnValue(
      new Promise(resolve => {
        resolveTeam = resolve
      })
    )
    const onTeamSelect = jest.fn()
    renderQuickAccessCards([], { onTeamSelect, isTeamsLoading: true })

    const card = await screen.findByText('Early Agent')
    expect(getTeam).not.toHaveBeenCalled()
    fireEvent.click(card)
    expect(getTeam).toHaveBeenCalledWith(42)
    expect(onTeamSelect).not.toHaveBeenCalled()
    await act(async () => {
      resolveTeam(team)
    })
    expect(onTeamSelect).toHaveBeenCalledWith(team)
  })

  test('failed detail loading keeps the current selection and allows retry', async () => {
    const errorLog = jest.spyOn(console, 'error').mockImplementation(() => {})
    mockGetQuickLaunch.mockResolvedValue({
      system_functions: [],
      favorite_agents: [makeQuickLaunchFavoriteAgent(42, 'agent', 'Retry Agent')],
    })
    const getTeam = jest.mocked(teamApis.getTeam)
    getTeam.mockRejectedValueOnce(new Error('Forbidden'))
    getTeam.mockResolvedValueOnce(makeTeam({ id: 42 }))
    const onTeamSelect = jest.fn()
    try {
      renderQuickAccessCards([], { onTeamSelect, isTeamsLoading: true })
      fireEvent.click(await screen.findByText('Retry Agent'))
      await waitFor(() => expect(errorLog).toHaveBeenCalled())
      expect(onTeamSelect).not.toHaveBeenCalled()
      fireEvent.click(screen.getByText('Retry Agent'))
      await waitFor(() =>
        expect(onTeamSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 42 }))
      )
      expect(getTeam).toHaveBeenCalledTimes(2)
    } finally {
      errorLog.mockRestore()
    }
  })

  test('a late detail response cannot override a newer selection', async () => {
    mockGetQuickLaunch.mockResolvedValue({
      system_functions: [],
      favorite_agents: [
        makeQuickLaunchFavoriteAgent(41, 'first', 'First Agent'),
        makeQuickLaunchFavoriteAgent(42, 'second', 'Second Agent'),
      ],
    })
    let resolveFirst!: (value: Team) => void
    jest.mocked(teamApis.getTeam).mockImplementation(id =>
      id === 41
        ? new Promise(resolve => {
            resolveFirst = resolve
          })
        : Promise.resolve(makeTeam({ id: 42 }))
    )
    const onTeamSelect = jest.fn()
    renderQuickAccessCards([], { onTeamSelect, isTeamsLoading: true })
    fireEvent.click(await screen.findByText('First Agent'))
    fireEvent.click(screen.getByText('Second Agent'))
    await waitFor(() =>
      expect(onTeamSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 42 }))
    )
    await act(async () => {
      resolveFirst(makeTeam({ id: 41 }))
    })
    expect(onTeamSelect).toHaveBeenCalledTimes(1)
  })

  test('shows a loading state instead of the empty state while teams load', async () => {
    renderQuickAccessCards([], { quickAccess: quickAccess(1), isTeamsLoading: true })

    fireEvent.click(await screen.findByText('More'))

    expect(await screen.findByTestId('quick-access-teams-loading')).toBeInTheDocument()
    expect(screen.queryByText('No teams')).not.toBeInTheDocument()
  })

  test('shows the retry action when the team request failed', async () => {
    const onRefreshTeams = jest.fn().mockResolvedValue([])
    renderQuickAccessCards([], {
      quickAccess: quickAccess(1),
      loadError: new Error('network error'),
      onRefreshTeams,
    })

    fireEvent.click(await screen.findByText('More'))

    expect(await screen.findByTestId('quick-access-teams-error')).toBeInTheDocument()
    expect(screen.queryByText('No teams')).not.toBeInTheDocument()
    expect(screen.queryByTestId('quick-access-teams-reload')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('quick-access-teams-retry'))

    await waitFor(() => expect(onRefreshTeams).toHaveBeenCalledTimes(1))
  })

  test('shows the refresh page fallback after a manual retry fails', async () => {
    const onRefreshTeams = jest.fn().mockRejectedValue(new Error('network error'))
    renderQuickAccessCards([], {
      quickAccess: quickAccess(1),
      loadError: new Error('network error'),
      onRefreshTeams,
    })

    fireEvent.click(await screen.findByText('More'))

    expect(await screen.findByTestId('quick-access-teams-error')).toBeInTheDocument()
    expect(screen.queryByTestId('quick-access-teams-reload')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('quick-access-teams-retry'))

    await waitFor(() => {
      expect(screen.getByTestId('quick-access-teams-reload')).toBeInTheDocument()
    })
    expect(screen.getByTestId('quick-access-teams-reload')).toHaveTextContent('Refresh page')
  })

  test('shows the empty state only when teams loaded and none exist', async () => {
    renderQuickAccessCards([], { quickAccess: quickAccess(1) })

    fireEvent.click(await screen.findByText('More'))

    expect(await screen.findByText('No teams')).toBeInTheDocument()
    expect(screen.queryByTestId('quick-access-teams-loading')).not.toBeInTheDocument()
    expect(screen.queryByTestId('quick-access-teams-error')).not.toBeInTheDocument()
  })

  test('shows no quick access teams when only system recommendations are returned', async () => {
    renderQuickAccessCards(
      [
        makeTeam({ id: 2, name: 'system-team', description: 'System description' }),
        makeTeam({ id: 3, name: 'regular-team', description: 'Regular description' }),
      ],
      {
        quickAccess: quickAccess(2, {
          system_team_ids: [2],
          user_version: null,
          show_system_recommended: true,
          teams: [quickTeam(2, 'system-team', 'System Team Display', true)],
        }),
      }
    )

    expect(await screen.findByTestId('quick-launch-cards')).toBeInTheDocument()

    fireEvent.click(screen.getByText('More'))

    expect(await screen.findByText('common:teams.quick_access_empty')).toBeInTheDocument()
    expect(screen.queryByTestId('quick-access-more-team-system-team')).not.toBeInTheDocument()
  })

  test('opens favorite teams from the more popover and keeps system recommendations in all agents', async () => {
    renderQuickAccessCards(
      [
        makeTeam({ id: 2, name: 'system-team', description: 'System description' }),
        makeTeam({ id: 3, name: 'favorite-team', description: 'Favorite description' }),
      ],
      {
        quickAccess: quickAccess(2, {
          system_team_ids: [2],
          teams: [
            quickTeam(2, 'system-team', 'System Team Display', true),
            quickTeam(3, 'favorite-team', 'Favorite Team Display'),
          ],
        }),
      }
    )

    expect(await screen.findByTestId('quick-launch-cards')).toBeInTheDocument()

    fireEvent.click(screen.getByText('More'))

    expect(await screen.findByTestId('quick-access-more-team-favorite-team')).toHaveTextContent(
      'Favorite Team Display'
    )
    expect(screen.queryByTestId('quick-access-more-team-system-team')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('quick-access-view-all-agents'))

    expect(await screen.findByTestId('quick-access-more-team-system-team')).toHaveTextContent(
      'System Team Display'
    )
  })

  test('searches all agents directly from the favorites view', async () => {
    renderQuickAccessCards(
      [
        makeTeam({ id: 2, name: 'favorite-team' }),
        makeTeam({
          id: 3,
          name: 'other-team',
          displayName: 'Other Agent',
          bind_mode: ['image'],
        }),
      ],
      { quickAccess: quickAccess(2, { teams: [quickTeam(2, 'favorite-team', 'Favorite Agent')] }) }
    )

    fireEvent.click(await screen.findByText('More'))

    expect(screen.queryByTestId('quick-access-more-team-other-team')).not.toBeInTheDocument()

    fireEvent.change(screen.getByPlaceholderText('Search all agents...'), {
      target: { value: 'Other Agent' },
    })

    expect(await screen.findByTestId('quick-access-more-team-other-team')).toHaveTextContent(
      'Other Agent'
    )

    fireEvent.click(screen.getByTestId('quick-access-more-team-other-team'))

    expect(routerPush).toHaveBeenCalledWith('/chat?teamId=3&mode=image')
  })

  test('shows generation agents in all agents and switches to their mode', async () => {
    renderQuickAccessCards(
      [
        makeTeam({ id: 1, name: 'chat-team', bind_mode: ['chat'] }),
        makeTeam({ id: 2, name: 'image-team', bind_mode: ['image'] }),
        makeTeam({ id: 3, name: 'video-team', bind_mode: ['video'] }),
      ],
      { quickAccess: quickAccess() }
    )

    expect(await screen.findByTestId('quick-launch-cards')).toBeInTheDocument()

    fireEvent.click(screen.getByText('More'))
    fireEvent.click(screen.getByTestId('quick-access-view-all-agents'))

    expect(await screen.findByTestId('quick-access-more-team-chat-team')).toBeInTheDocument()
    expect(screen.getByTestId('quick-access-more-team-image-team')).toBeInTheDocument()
    expect(screen.getByTestId('quick-access-more-team-video-team')).toBeInTheDocument()

    fireEvent.click(screen.getByTestId('quick-access-more-team-image-team'))

    expect(routerPush).toHaveBeenCalledWith('/chat?teamId=2&mode=image')
  })

  test('keeps a dual-mode agent on the code page when selected from all agents', async () => {
    const onTeamSelect = jest.fn()
    const dualModeTeam = makeTeam({
      id: 4,
      name: 'dual-mode-agent',
      bind_mode: ['chat', 'code'],
    })

    renderQuickAccessCards([dualModeTeam], {
      quickAccess: quickAccess(),
      currentMode: 'code',
      onTeamSelect,
    })

    expect(await screen.findByTestId('quick-launch-cards')).toBeInTheDocument()

    fireEvent.click(screen.getByText('More'))
    fireEvent.click(screen.getByTestId('quick-access-view-all-agents'))
    fireEvent.click(await screen.findByTestId('quick-access-more-team-dual-mode-agent'))

    expect(onTeamSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 4 }))
    expect(routerPush).not.toHaveBeenCalled()
  })

  test('switches a chat-only agent from the code page to chat', async () => {
    const onTeamSelect = jest.fn()

    renderQuickAccessCards([makeTeam({ id: 5, name: 'chat-only-agent', bind_mode: ['chat'] })], {
      quickAccess: quickAccess(),
      currentMode: 'code',
      onTeamSelect,
    })

    expect(await screen.findByTestId('quick-launch-cards')).toBeInTheDocument()

    fireEvent.click(screen.getByText('More'))
    fireEvent.click(screen.getByTestId('quick-access-view-all-agents'))
    fireEvent.click(await screen.findByTestId('quick-access-more-team-chat-only-agent'))

    expect(routerPush).toHaveBeenCalledWith('/chat?teamId=5')
    expect(onTeamSelect).not.toHaveBeenCalled()
  })

  test('shows favorite image and video agents in chat mode and opens their modes', async () => {
    mockGetQuickLaunch.mockResolvedValueOnce({
      system_functions: [],
      favorite_agents: [
        {
          ...makeQuickLaunchFavoriteAgent(2, 'image-team', 'Favorite Image Team'),
          bind_mode: ['image'],
        },
        {
          ...makeQuickLaunchFavoriteAgent(3, 'video-team', 'Favorite Video Team'),
          bind_mode: ['video'],
        },
      ],
    } satisfies QuickLaunchResponse)

    renderQuickAccessCards(
      [
        makeTeam({ id: 2, name: 'image-team', bind_mode: ['image'] }),
        makeTeam({ id: 3, name: 'video-team', bind_mode: ['video'] }),
      ],
      {
        quickAccess: quickAccess(2, {
          teams: [
            quickTeam(2, 'image-team', 'Favorite Image Team'),
            quickTeam(3, 'video-team', 'Favorite Video Team'),
          ],
        }),
      }
    )

    fireEvent.click(await screen.findByText('Favorite Image Team'))
    expect(routerPush).toHaveBeenCalledWith('/chat?teamId=2&quickLauncher=agent%3A2&mode=image')

    fireEvent.click(screen.getByText('Favorite Video Team'))
    expect(routerPush).toHaveBeenCalledWith('/chat?teamId=3&quickLauncher=agent%3A3&mode=video')
  })

  test('opens the simple agent editor from the quick create card', async () => {
    renderQuickAccessCards(
      [makeTeam({ id: 2, name: 'system-team', description: 'System description' })],
      {
        quickAccess: quickAccess(2, {
          system_team_ids: [2],
          teams: [quickTeam(2, 'system-team', 'System Team Display', true)],
        }),
        showWizardButton: true,
      }
    )

    const quickCreate = await screen.findByTestId('quick-create-agent')
    expect(quickCreate.tagName).toBe('BUTTON')
    expect(quickCreate).toHaveAttribute('type', 'button')

    fireEvent.click(quickCreate)

    expect(screen.getByTestId('simple-team-edit-dialog')).toBeInTheDocument()
  })

  test('does not refresh teams when the create dialog closes without a created agent', async () => {
    const onRefreshTeams = jest.fn().mockResolvedValue([])
    renderQuickAccessCards(
      [makeTeam({ id: 2, name: 'system-team', description: 'System description' })],
      {
        quickAccess: quickAccess(2, {
          system_team_ids: [2],
          teams: [quickTeam(2, 'system-team', 'System Team Display', true)],
        }),
        showWizardButton: true,
        onRefreshTeams,
      }
    )

    fireEvent.click(await screen.findByTestId('quick-create-agent'))
    fireEvent.click(screen.getByRole('button', { name: 'Close dialog' }))

    await waitFor(() => {
      expect(screen.queryByTestId('simple-team-edit-dialog')).not.toBeInTheDocument()
    })
    expect(onRefreshTeams).not.toHaveBeenCalled()
  })

  test('reorders quick access teams by dragging a hidden team in the more popover', async () => {
    renderQuickAccessCards(favoriteTeams(), { quickAccess: orderedQuickAccess() })

    expect(await screen.findByTestId('quick-launch-cards')).toBeInTheDocument()
    expect(screen.queryByText('Team Five')).not.toBeInTheDocument()

    await reorderFavorites()

    await waitFor(() => {
      expect(mockedUserApis.updateUser).toHaveBeenCalledWith({
        preferences: expect.objectContaining({
          send_key: 'enter',
          quick_access: {
            version: 2,
            teams: [1, 5, 2, 3, 4],
          },
        }),
      })
    })
  })

  test('refreshes outside quick launch card order after reordering in the more popover', async () => {
    const quickAccess = orderedQuickAccess() satisfies QuickAccessResponse
    const initialQuickLaunch = {
      system_functions: [],
      favorite_agents: favoriteAgents([1, 2, 3, 4, 5]),
    } satisfies QuickLaunchResponse
    const reorderedQuickLaunch = {
      system_functions: [],
      favorite_agents: favoriteAgents([1, 5, 2, 3, 4]),
    } satisfies QuickLaunchResponse

    mockGetQuickAccess.mockResolvedValue(quickAccess)
    mockGetQuickLaunch.mockResolvedValue(reorderedQuickLaunch)
    mockGetQuickLaunch.mockResolvedValueOnce(initialQuickLaunch)

    renderQuickAccessCards(favoriteTeams(), { quickAccess })

    const favoritesGrid = await screen.findByTestId('quick-launch-favorites-grid')
    expect(favoritesGrid.textContent?.indexOf('Team Two')).toBeLessThan(
      favoritesGrid.textContent?.indexOf('Team Five') ?? -1
    )

    await reorderFavorites()

    await waitFor(() => {
      expect(mockGetQuickLaunch).toHaveBeenCalledTimes(2)
    })
    await waitFor(() => {
      expect(favoritesGrid.textContent?.indexOf('Team Five')).toBeLessThan(
        favoritesGrid.textContent?.indexOf('Team Two') ?? -1
      )
    })
  })
})
