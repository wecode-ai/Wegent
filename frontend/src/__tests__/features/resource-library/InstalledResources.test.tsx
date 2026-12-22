// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import '@testing-library/jest-dom'
import {
  act,
  fireEvent,
  render as renderComponent,
  screen,
  waitFor,
  within,
} from '@testing-library/react'
import type { ButtonHTMLAttributes, HTMLAttributes, ReactNode } from 'react'

import { resourceLibraryApi } from '@/apis/resourceLibrary'
import {
  addSkillToMyDefault,
  deleteSkill,
  fetchMyDefaultSkillBindings,
  fetchSkillReferences,
  getSkill,
  removeSkillReferences,
  removeSingleSkillReference,
  removeSkillFromMyDefault,
  updateSkillFromGit,
} from '@/apis/skills'
import { removeToken, setToken } from '@/apis/user'
import type { Skill } from '@/types/api'
import { toast as sonnerToast } from 'sonner'
import {
  InstalledResources,
  SharedSkillActionsProvider,
} from '@/features/resource-library/components/InstalledResources'
import type {
  ResourceLibraryInstall,
  ResourceLibraryListing,
} from '@/features/resource-library/types'

const mockPush = jest.fn()
const mockToast = jest.fn()
let mockUserId: number | null = 1

jest.mock('sonner', () => ({
  toast: { error: jest.fn(), success: jest.fn(), info: jest.fn() },
}))

function render(view: ReactNode) {
  return renderComponent(view, { wrapper: SharedSkillActionsProvider })
}

jest.mock('@/features/common/UserContext', () => ({
  useUser: () => ({
    user: mockUserId === null ? null : { id: mockUserId },
    isLoading: mockUserId === null,
  }),
}))

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush }),
}))

jest.mock('@/apis/resourceLibrary', () => ({
  resourceLibraryApi: {
    listMyInstalls: jest.fn(),
    listGroupInstallsBatch: jest.fn(),
    uninstallListing: jest.fn(),
  },
}))

jest.mock('@/apis/skills', () => ({
  addSkillToMyDefault: jest.fn(),
  deleteSkill: jest.fn(),
  fetchMyDefaultSkillBindings: jest.fn(),
  fetchSkillReferences: jest.fn(),
  getSkill: jest.fn(),
  parseSkillReferenceError: jest.requireActual('@/apis/skills').parseSkillReferenceError,
  removeSkillReferences: jest.fn(),
  removeSkillFromMyDefault: jest.fn(),
  removeSingleSkillReference: jest.fn(),
  updateSkillFromGit: jest.fn(),
}))

jest.mock('@/features/settings/components/skills/SkillUploadModal', () => ({
  __esModule: true,
  default: ({
    skill,
    onClose,
    runGitUpdate,
  }: {
    skill: Skill
    onClose: (saved: boolean) => void
    runGitUpdate: (update: () => Promise<unknown>) => Promise<boolean>
  }) => (
    <>
      <button type="button" onClick={() => onClose(false)}>
        {`Close editor: ${skill.metadata.name} ${skill.spec.source?.type} ${skill.spec.source?.skill_path}`}
      </button>
      <button
        type="button"
        onClick={async () => {
          const { updateSkillFromGit } = jest.requireMock('@/apis/skills')
          if (await runGitUpdate(() => updateSkillFromGit(Number(skill.metadata.labels?.id)))) {
            onClose(true)
          }
        }}
      >
        Save Git source
      </button>
    </>
  ),
}))

jest.mock('@/features/settings/components/skills/AutoEnabledSkillConfigDialog', () => ({
  AutoEnabledSkillConfigDialog: ({
    open,
    skill,
    binding,
  }: {
    open: boolean
    skill: { id: number } | null
    binding?: { id: number }
  }) =>
    open ? (
      <div
        data-testid="added-skill-config-dialog"
        data-skill-id={skill?.id}
        data-binding-id={binding?.id}
      />
    ) : null,
}))

jest.mock('@/features/settings/components/TeamApiCallButton', () => ({
  TeamApiCallButton: ({
    open,
    team,
  }: {
    open?: boolean
    team: { id: number; name: string; namespace?: string; displayName?: string | null }
  }) =>
    open ? (
      <div
        data-testid="installed-agent-api-call-dialog"
        data-team-id={team.id}
        data-model={`${team.namespace || 'default'}#${team.name}`}
      >
        {team.displayName || team.name}
      </div>
    ) : null,
}))

jest.mock('@/hooks/use-toast', () => ({
  useToast: () => ({ toast: mockToast }),
}))

jest.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, string>) => {
      const translation =
        {
          'filters.agent': '智能体',
          'filters.skill': '技能',
          'actions.use': '去使用',
          'actions.use_now': '立即使用',
          'actions.open_chat': '去对话',
          'actions.open_code': '去编码',
          'actions.add': '添加',
          'actions.added': '已添加',
          'actions.details': '详情',
          'actions.more': '更多操作',
          'actions.remove_added_agent': '取消添加',
          'actions.remove_added_skill': '取消添加',
          'common:teams.api_call.action': 'API 调用',
          'actions.cancel': '取消',
          'actions.retry': '重试',
          'skills.autoSettings.configure': '配置',
          'fields.publisher': '发布者',
          'fields.official_publisher': 'Wegent 官方',
          'fields.updated_at': '更新时间',
          'common:teams.go_to_chat': '去聊天',
          'common:teams.go_to_code': '去编码',
          'states.loading': '正在加载资源',
          'states.empty': '暂无资源',
          'states.error': '加载失败',
          'messages.remove_added_skill_success': '已取消添加技能',
          'messages.remove_added_skill_failed': '取消添加技能失败',
          'messages.remove_added_skill_confirm': '确定取消添加技能「{{skill}}」吗？',
          'messages.remove_added_agent_success': '已取消添加智能体',
          'messages.remove_added_agent_failed': '取消添加智能体失败',
          'messages.remove_added_agent_confirm': '确定取消添加智能体「{{agent}}」吗？',
        }[key] ?? key

      return Object.entries(values || {}).reduce(
        (result, [name, value]) => result.replace(`{{${name}}}`, value),
        translation
      )
    },
  }),
}))

jest.mock('@/components/ui/alert-dialog', () => ({
  AlertDialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <>{children}</> : null,
  AlertDialogContent: ({ children }: { children: ReactNode }) => (
    <div role="alertdialog">{children}</div>
  ),
  AlertDialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  AlertDialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
  AlertDialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
  AlertDialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  AlertDialogCancel: ({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
  AlertDialogAction: ({ children, ...props }: ButtonHTMLAttributes<HTMLButtonElement>) => (
    <button type="button" {...props}>
      {children}
    </button>
  ),
}))

jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <>{children}</> : null,
  DialogContent: ({ children, ...props }: HTMLAttributes<HTMLDivElement>) => (
    <div role="dialog" {...props}>
      {children}
    </div>
  ),
  DialogDescription: ({ children }: { children: ReactNode }) => <p>{children}</p>,
  DialogFooter: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: ReactNode }) => <h2>{children}</h2>,
}))

jest.mock('@/components/ui/dropdown', () => ({
  DropdownMenu: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuContent: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  DropdownMenuItem: ({
    children,
    onSelect,
    disabled,
    'data-testid': testId,
  }: {
    children: ReactNode
    onSelect?: () => void
    disabled?: boolean
    'data-testid'?: string
  }) => (
    <button type="button" onClick={onSelect} disabled={disabled} data-testid={testId}>
      {children}
    </button>
  ),
  DropdownMenuTrigger: ({ children }: { children: ReactNode }) => <>{children}</>,
  DropdownMenuSeparator: () => <hr />,
}))

const mockedListMyInstalls = resourceLibraryApi.listMyInstalls as jest.MockedFunction<
  typeof resourceLibraryApi.listMyInstalls
>
const mockedListGroupInstallsBatch =
  resourceLibraryApi.listGroupInstallsBatch as jest.MockedFunction<
    typeof resourceLibraryApi.listGroupInstallsBatch
  >
const mockedUninstallListing = resourceLibraryApi.uninstallListing as jest.MockedFunction<
  typeof resourceLibraryApi.uninstallListing
>
const mockedRemoveSkillFromMyDefault = removeSkillFromMyDefault as jest.MockedFunction<
  typeof removeSkillFromMyDefault
>
const mockedFetchMyDefaultSkillBindings = fetchMyDefaultSkillBindings as jest.MockedFunction<
  typeof fetchMyDefaultSkillBindings
>

function makeListing(
  resourceType: 'agent' | 'skill',
  overrides: Partial<ResourceLibraryListing> = {}
): ResourceLibraryListing {
  return {
    id: 92,
    resource_type: resourceType,
    name: `${resourceType}-resource`,
    display_name: resourceType === 'agent' ? 'Installed Agent' : 'Installed Skill',
    description: 'Installed resource description',
    tags: [],
    publisher_user_id: 2,
    publisher_user_name: 'publisher-user',
    status: 'published',
    install_count: 5,
    is_installed: false,
    bind_modes: resourceType === 'agent' ? ['chat'] : [],
    created_at: '2026-07-29T00:00:00Z',
    updated_at: '2026-07-29T00:00:00Z',
    ...overrides,
  }
}

function makeInstall(
  resourceType: 'agent' | 'skill',
  overrides: Partial<ResourceLibraryInstall> = {}
): ResourceLibraryInstall {
  const listing = makeListing(resourceType)
  return {
    id: 21,
    listing_id: listing.id,
    version_id: 1,
    user_id: 1,
    resource_type: resourceType,
    listing,
    installed_reference: resourceType === 'agent' ? { team_id: 128 } : { skill_id: listing.id },
    skill_actions:
      resourceType === 'skill'
        ? {
            can_edit: false,
            can_edit_share_scope: false,
            can_update_from_git: false,
            can_download: false,
            can_enable_default: true,
          }
        : undefined,
    install_status: 'installed',
    installed_at: '2026-07-29T00:00:00Z',
    updated_at: '2026-07-29T00:00:00Z',
    ...overrides,
  }
}

async function openRemovalConfirmation(resourceType: 'agent' | 'skill', installId: number = 21) {
  fireEvent.click(
    await screen.findByTestId(`installed-resource-actions-${resourceType}-${installId}`)
  )
  fireEvent.click(await screen.findByTestId(`remove-installed-${resourceType}-${installId}-button`))
}

describe('InstalledResources', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockedUninstallListing.mockResolvedValue()
    mockedRemoveSkillFromMyDefault.mockResolvedValue()
    mockedFetchMyDefaultSkillBindings.mockResolvedValue([
      {
        id: 31,
        target_type: 'user',
        target_id: '1',
        skill_ref: {
          skill_id: 92,
          name: 'skill-resource',
          namespace: 'default',
          is_public: true,
        },
        exceptions: [],
      },
    ])
    mockedListMyInstalls.mockResolvedValue({
      items: [makeInstall('skill')],
      total: 1,
      page: 1,
      limit: 100,
    })
    mockedListGroupInstallsBatch.mockResolvedValue({
      items: [],
      total: 0,
      page: 1,
      limit: 100,
    })
  })

  it('loads installed listings, filters invalid installs, and shows personal removal', async () => {
    mockedListMyInstalls.mockResolvedValue({
      items: [
        makeInstall('skill'),
        makeInstall('skill', {
          id: 22,
          listing: makeListing('skill', { id: 93, display_name: 'Removed Skill' }),
          install_status: 'removed',
        }),
        makeInstall('skill', { id: 23, listing: undefined }),
      ],
      total: 3,
      page: 1,
      limit: 100,
    })

    render(<InstalledResources resourceType="skill" keyword="  installed  " />)

    expect(await screen.findByText('Installed Skill')).toBeInTheDocument()
    expect(mockedListMyInstalls).toHaveBeenCalledWith({
      resourceType: 'skill',
      page: 1,
      limit: 100,
    })
    expect(screen.queryByText('Removed Skill')).not.toBeInTheDocument()
    expect(screen.getByTestId('installed-resources-grid')).toHaveClass(
      'grid-cols-1',
      'content-start',
      'lg:grid-cols-3',
      'xl:grid-cols-4'
    )
    const footerAction = screen.getByTestId('resource-listing-footer-action-92')
    expect(within(footerAction).getByTestId('configure-added-skill-21-button')).toHaveTextContent(
      '配置'
    )
    expect(
      within(footerAction).getByTestId('installed-resource-actions-skill-21')
    ).toHaveAccessibleName('更多操作')
    expect(screen.queryByTestId('resource-listing-footer-92')).not.toBeInTheDocument()
  })

  it('opens configuration for a personal added skill from the card footer', async () => {
    render(<InstalledResources resourceType="skill" />)

    fireEvent.click(await screen.findByTestId('configure-added-skill-21-button'))

    expect(screen.getByTestId('added-skill-config-dialog')).toHaveAttribute('data-skill-id', '92')
  })

  it('loads every page of personal installs', async () => {
    mockedListMyInstalls.mockImplementation(params => {
      const page = params?.page || 1
      const listingId = page === 1 ? 201 : 202

      return Promise.resolve({
        items: [
          makeInstall('skill', {
            id: listingId,
            listing_id: listingId,
            listing: makeListing('skill', {
              id: listingId,
              display_name: page === 1 ? 'Personal Page One' : 'Personal Page Two',
            }),
          }),
        ],
        total: 2,
        page,
        limit: 100,
      })
    })

    render(<InstalledResources resourceType="skill" />)

    expect(await screen.findByText('Personal Page Two')).toBeInTheDocument()
    expect(screen.getByText('Personal Page One')).toBeInTheDocument()
    expect(mockedListMyInstalls).toHaveBeenNthCalledWith(1, {
      resourceType: 'skill',
      page: 1,
      limit: 100,
    })
    expect(mockedListMyInstalls).toHaveBeenNthCalledWith(2, {
      resourceType: 'skill',
      page: 2,
      limit: 100,
    })
  })

  it('removes a personal installed skill after confirmation', async () => {
    mockedListMyInstalls.mockResolvedValue({
      items: [
        makeInstall('skill', {
          installed_reference: { skill_id: 777 },
        }),
      ],
      total: 1,
      page: 1,
      limit: 100,
    })

    render(<InstalledResources resourceType="skill" />)

    await openRemovalConfirmation('skill')
    expect(screen.getByRole('alertdialog')).toHaveTextContent(
      '确定取消添加技能「Installed Skill」吗？'
    )
    fireEvent.click(screen.getByTestId('confirm-remove-installed-skill-button'))

    await waitFor(() => expect(mockedRemoveSkillFromMyDefault).toHaveBeenCalledWith(777))
    expect(screen.queryByTestId('resource-listing-card-92')).not.toBeInTheDocument()
    expect(mockToast).toHaveBeenCalledWith({ title: '已取消添加技能' })
  })

  it('falls back to the listing id when the installed skill reference has no id', async () => {
    mockedListMyInstalls.mockResolvedValue({
      items: [makeInstall('skill', { installed_reference: {} })],
      total: 1,
      page: 1,
      limit: 100,
    })

    render(<InstalledResources resourceType="skill" />)

    await openRemovalConfirmation('skill')
    fireEvent.click(screen.getByTestId('confirm-remove-installed-skill-button'))

    await waitFor(() => expect(mockedRemoveSkillFromMyDefault).toHaveBeenCalledWith(92))
  })

  it('keeps a personal installed skill when removal fails', async () => {
    mockedRemoveSkillFromMyDefault.mockRejectedValueOnce(new Error('remove failed'))

    render(<InstalledResources resourceType="skill" />)

    await openRemovalConfirmation('skill')
    fireEvent.click(screen.getByTestId('confirm-remove-installed-skill-button'))

    await waitFor(() =>
      expect(mockToast).toHaveBeenCalledWith({
        title: '取消添加技能失败',
        description: 'remove failed',
        variant: 'destructive',
      })
    )
    expect(screen.getByTestId('resource-listing-card-92')).toBeInTheDocument()
  })

  it('preserves the same listing installed in two different groups', async () => {
    mockedListGroupInstallsBatch.mockResolvedValue({
      items: [
        makeInstall('skill', {
          id: 31,
          installed_reference: { skill_id: 101, namespace: 'engineering' },
        }),
        makeInstall('skill', {
          id: 32,
          installed_reference: { skill_id: 101, namespace: 'product' },
        }),
      ],
      total: 2,
      page: 1,
      limit: 100,
    })
    render(<InstalledResources resourceType="skill" groupNamespaces={['engineering', 'product']} />)
    expect(await screen.findByTestId('view-shared-skill-31-button')).toBeVisible()
    expect(screen.getByTestId('view-shared-skill-32-button')).toBeVisible()
  })

  it('queries group skills by normalized keyword and deduplicates installations', async () => {
    const nameMatch = makeInstall('skill', {
      id: 31,
      listing_id: 101,
      listing: makeListing('skill', {
        id: 101,
        name: 'needle-name',
        display_name: 'Name Match',
        description: 'First result',
      }),
    })
    const unrelated = makeInstall('skill', {
      id: 34,
      listing_id: 104,
      listing: makeListing('skill', {
        id: 104,
        name: 'unrelated',
        display_name: 'Unrelated Skill',
        description: 'Does not match',
      }),
    })

    mockedListGroupInstallsBatch.mockImplementation(async (_namespaces, params) => ({
      items: params?.keyword === 'needle' ? [nameMatch, nameMatch] : [unrelated],
      total: params?.keyword === 'needle' ? 2 : 1,
      page: 1,
      limit: 100,
    }))

    const { rerender } = render(
      <InstalledResources
        resourceType="skill"
        keyword="  NEEDLE  "
        groupNamespaces={['engineering', 'product']}
      />
    )

    expect(await screen.findByText('Name Match')).toBeInTheDocument()
    expect(screen.queryByText('Unrelated Skill')).not.toBeInTheDocument()
    expect(screen.getAllByTestId('resource-listing-card-101')).toHaveLength(1)
    expect(mockedListMyInstalls).not.toHaveBeenCalled()
    expect(mockedListGroupInstallsBatch).toHaveBeenCalledTimes(1)
    expect(mockedListGroupInstallsBatch).toHaveBeenCalledWith(
      ['engineering', 'product'],
      {
        resourceType: 'skill',
        keyword: 'needle',
        page: 1,
        limit: 100,
      },
      expect.any(AbortSignal)
    )
    expect(screen.queryByTestId('remove-installed-skill-31-button')).not.toBeInTheDocument()
    expect(screen.queryByTestId('resource-listing-management-actions-101')).not.toBeInTheDocument()
    const sharedSkillCard = screen.getByTestId('resource-listing-card-101')
    const detailButton = within(sharedSkillCard).getByTestId('view-shared-skill-31-button')
    expect(detailButton).toHaveTextContent('详情')
    expect(within(sharedSkillCard).queryByText('配置')).not.toBeInTheDocument()
    fireEvent.click(detailButton)
    expect(screen.getByTestId('resource-detail-dialog')).toBeInTheDocument()

    rerender(
      <InstalledResources
        resourceType="skill"
        keyword="UNREL"
        groupNamespaces={['engineering', 'product']}
      />
    )
    expect(await screen.findByTestId('view-shared-skill-34-button')).toBeVisible()
    expect(screen.queryByTestId('view-shared-skill-31-button')).not.toBeInTheDocument()
    expect(mockedListGroupInstallsBatch).toHaveBeenLastCalledWith(
      ['engineering', 'product'],
      {
        resourceType: 'skill',
        keyword: 'unrel',
        page: 1,
        limit: 100,
      },
      expect.any(AbortSignal)
    )
  })

  it('updates each shared-skill switch without a new request during a pending refresh', async () => {
    let finishPage: (
      page: Awaited<ReturnType<typeof resourceLibraryApi.listGroupInstallsBatch>>
    ) => void
    const originalItems = [
      makeInstall('skill', {
        id: 31,
        installed_reference: { skill_id: 92, namespace: 'engineering' },
        skill_actions: {
          can_edit: true,
          can_edit_share_scope: true,
          can_update_from_git: true,
          can_download: true,
          can_enable_default: true,
        },
      }),
      makeInstall('skill', {
        id: 32,
        installed_reference: { skill_id: 92, namespace: 'product' },
      }),
    ]
    mockedListGroupInstallsBatch
      .mockResolvedValueOnce({
        items: originalItems,
        total: 2,
        page: 1,
        limit: 100,
      })
      .mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finishPage = resolve
          })
      )
      .mockRejectedValue(new Error('unexpected catalog refresh'))
    render(
      <InstalledResources
        resourceType="skill"
        groupNamespaces={['engineering', 'product', 'review']}
      />
    )

    const switches = await screen.findAllByTestId('add-skill-default-button-92')
    expect(switches).toHaveLength(2)
    fireEvent.click(screen.getByTestId('update-skill-from-git-button-92'))
    await waitFor(() => expect(mockedListGroupInstallsBatch).toHaveBeenCalledTimes(2))
    fireEvent.click(switches[0])

    await waitFor(() =>
      expect(screen.getAllByTestId('remove-skill-default-button-92')).toHaveLength(2)
    )
    expect(addSkillToMyDefault).toHaveBeenCalledWith(92)
    await act(async () =>
      finishPage({
        items: [
          ...originalItems,
          makeInstall('skill', {
            id: 33,
            installed_reference: { skill_id: 92, namespace: 'review' },
          }),
        ],
        total: 3,
        page: 1,
        limit: 100,
      })
    )
    expect(screen.getAllByTestId('remove-skill-default-button-92')).toHaveLength(3)
    fireEvent.click(screen.getAllByTestId('remove-skill-default-button-92')[1])
    await waitFor(() =>
      expect(screen.getAllByTestId('add-skill-default-button-92')).toHaveLength(3)
    )
    expect(removeSkillFromMyDefault).toHaveBeenCalledWith(92)
    expect(mockedListGroupInstallsBatch).toHaveBeenCalledTimes(2)
  })

  it('keeps an empty group selection empty without loading personal installs', async () => {
    render(<InstalledResources resourceType="skill" groupNamespaces={[]} />)

    expect(await screen.findByTestId('installed-resources-empty')).toHaveTextContent('暂无资源')
    expect(screen.getByTestId('team-skill-resources-empty')).toBeVisible()
    expect(mockedListGroupInstallsBatch).not.toHaveBeenCalled()
    expect(mockedListMyInstalls).not.toHaveBeenCalled()
  })

  it('keeps a default enablement pending across team filters and updates the active switch', async () => {
    let completeUpdate: (binding: Awaited<ReturnType<typeof addSkillToMyDefault>>) => void
    jest
      .mocked(addSkillToMyDefault)
      .mockImplementationOnce(() => new Promise(resolve => (completeUpdate = resolve)))
    mockedListGroupInstallsBatch.mockImplementation(async ([namespace]) => ({
      items: [makeInstall('skill', { installed_reference: { skill_id: 92, namespace } })],
      total: 1,
      page: 1,
      limit: 100,
    }))
    const { rerender } = render(
      <InstalledResources resourceType="skill" groupNamespaces={['engineering', 'product']} />
    )
    fireEvent.click(await screen.findByTestId('add-skill-default-button-92'))
    rerender(<InstalledResources resourceType="skill" groupNamespaces={['product']} />)

    const pendingSwitch = await screen.findByTestId('add-skill-default-button-92')
    expect(pendingSwitch).toBeDisabled()
    fireEvent.click(pendingSwitch)
    expect(addSkillToMyDefault).toHaveBeenCalledTimes(1)
    await act(async () => completeUpdate({} as Awaited<ReturnType<typeof addSkillToMyDefault>>))
    expect(screen.getByTestId('remove-skill-default-button-92')).toBeEnabled()
    expect(mockedListGroupInstallsBatch).toHaveBeenCalledTimes(2)
  })

  it('does not apply a previous account’s default enablement to the current account', async () => {
    let completeUpdate: (binding: Awaited<ReturnType<typeof addSkillToMyDefault>>) => void
    jest
      .mocked(addSkillToMyDefault)
      .mockImplementationOnce(() => new Promise(resolve => (completeUpdate = resolve)))
    mockedListGroupInstallsBatch.mockResolvedValue({
      items: [makeInstall('skill', { installed_reference: { skill_id: 92 } })],
      total: 1,
      page: 1,
      limit: 100,
    })
    const { rerender } = render(
      <InstalledResources resourceType="skill" groupNamespaces={['engineering']} />
    )
    fireEvent.click(await screen.findByTestId('add-skill-default-button-92'))
    mockUserId = 2
    try {
      rerender(<InstalledResources resourceType="skill" groupNamespaces={['engineering']} />)
      expect(await screen.findByTestId('add-skill-default-button-92')).toBeEnabled()
      await act(async () => completeUpdate({} as Awaited<ReturnType<typeof addSkillToMyDefault>>))
      expect(screen.getByTestId('add-skill-default-button-92')).toBeEnabled()
      expect(screen.queryByTestId('remove-skill-default-button-92')).not.toBeInTheDocument()
      expect(mockedListGroupInstallsBatch).toHaveBeenCalledTimes(2)
    } finally {
      mockUserId = 1
    }
  })

  it.each([
    ['default', 'account'],
    ['git', 'account'],
    ['default', 'view'],
    ['git', 'view'],
  ] as const)('isolates a pending %s failure when switching %s', async (action, change) => {
    const update = action === 'default' ? addSkillToMyDefault : updateSkillFromGit
    let failUpdate = (_error: Error) => {}
    jest.mocked(update).mockImplementationOnce(
      () =>
        new Promise<never>((_resolve, reject) => {
          failUpdate = reject
        })
    )
    mockedListGroupInstallsBatch.mockResolvedValue({
      items: [
        makeInstall('skill', {
          installed_reference: { skill_id: 92 },
          skill_actions: {
            can_edit: true,
            can_edit_share_scope: false,
            can_update_from_git: true,
            can_download: true,
            can_enable_default: true,
          },
        }),
      ],
      total: 1,
      page: 1,
      limit: 100,
    })
    const view = <InstalledResources resourceType="skill" groupNamespaces={['engineering']} />
    const { rerender } = render(view)
    const button =
      action === 'default' ? 'add-skill-default-button-92' : 'update-skill-from-git-button-92'
    fireEvent.click(await screen.findByTestId(button))
    expect(update).toHaveBeenCalledWith(92)
    try {
      if (change === 'account') {
        mockUserId = 2
        rerender(<InstalledResources resourceType="skill" groupNamespaces={['engineering']} />)
        expect(await screen.findByTestId(button)).toBeEnabled()
      } else {
        rerender(<div>Another view for the same account</div>)
      }
      const error = new Error('Skill update failed')
      await act(async () => failUpdate(error))
      if (change === 'account') {
        expect(mockToast).not.toHaveBeenCalled()
        expect(sonnerToast.error).not.toHaveBeenCalled()
      } else if (action === 'default') {
        expect(mockToast).toHaveBeenCalledWith(
          expect.objectContaining({ description: error.message })
        )
      } else {
        expect(sonnerToast.error).toHaveBeenCalledWith(error.message)
      }
    } finally {
      mockUserId = 1
    }
  })

  it('loads the first shared skill page once the account is identified', async () => {
    mockUserId = null
    try {
      mockedListGroupInstallsBatch.mockResolvedValue({
        items: [makeInstall('skill')],
        total: 1,
        page: 1,
        limit: 100,
      })
      const list = <InstalledResources resourceType="skill" groupNamespaces={['engineering']} />
      const { rerender } = render(list)
      expect(screen.getByTestId('installed-resources-loading')).toBeVisible()
      expect(screen.getByTestId('team-skill-resources-loading')).toBeVisible()
      expect(mockedListGroupInstallsBatch).not.toHaveBeenCalled()

      mockUserId = 1
      rerender(<InstalledResources resourceType="skill" groupNamespaces={['engineering']} />)
      expect(await screen.findByTestId('installed-resources-grid')).toBeVisible()
      expect(mockedListGroupInstallsBatch).toHaveBeenCalledTimes(1)
    } finally {
      mockUserId = 1
    }
  })

  it('shows downloads but no personal default switch for a binding-only skill', async () => {
    const install = makeInstall('skill', {
      skill_actions: {
        can_edit: false,
        can_edit_share_scope: false,
        can_update_from_git: false,
        can_download: true,
        can_enable_default: false,
      },
    })
    mockedListGroupInstallsBatch.mockResolvedValue({
      items: [install],
      total: 1,
      page: 1,
      limit: 100,
    })
    render(<InstalledResources resourceType="skill" groupNamespaces={['engineering']} />)

    expect(await screen.findByTestId('download-skill-button-92')).toBeVisible()
    expect(screen.queryByRole('switch')).not.toBeInTheDocument()
  })

  it.each(['default', 'git'] as const)(
    'refreshes the same-account installed view after a pending %s update in the team view',
    async action => {
      const install = makeInstall('skill', {
        installed_reference: { skill_id: 92, namespace: 'engineering' },
        skill_actions: {
          can_edit: true,
          can_edit_share_scope: true,
          can_update_from_git: true,
          can_download: true,
          can_enable_default: true,
        },
      })
      mockedListGroupInstallsBatch.mockResolvedValue({
        items: [install],
        total: 1,
        page: 1,
        limit: 100,
      })
      const update = action === 'default' ? addSkillToMyDefault : updateSkillFromGit
      let completeUpdate: () => void = () => undefined
      ;(update as jest.Mock).mockImplementationOnce(
        () =>
          new Promise(resolve => {
            completeUpdate = () => resolve({})
          })
      )
      let completeStalePage: () => void = () => undefined
      mockedListMyInstalls
        .mockImplementationOnce(
          () =>
            new Promise(resolve => {
              completeStalePage = () =>
                resolve({ items: [install], total: 101, page: 1, limit: 100 })
            })
        )
        .mockResolvedValueOnce({
          items: [{ ...install, listing: { ...install.listing!, display_name: 'Updated skill' } }],
          total: 1,
          page: 1,
          limit: 100,
        })
      const { rerender } = render(
        <InstalledResources key="group" resourceType="skill" groupNamespaces={['engineering']} />
      )
      fireEvent.click(
        await screen.findByTestId(
          action === 'default' ? 'add-skill-default-button-92' : 'update-skill-from-git-button-92'
        )
      )
      expect(update).toHaveBeenCalledWith(92)
      rerender(<InstalledResources key="installed" resourceType="skill" />)
      await waitFor(() => expect(mockedListMyInstalls).toHaveBeenCalledTimes(1))
      await act(async () => completeUpdate())
      expect(await screen.findByText('Updated skill')).toBeVisible()
      await act(async () => completeStalePage())
      expect(mockedListMyInstalls).toHaveBeenCalledTimes(2)
      expect(screen.getByText('Updated skill')).toBeVisible()
    }
  )

  it.each(['menu', 'editor'])(
    'keeps Git updates from the %s locked when leaving and reopening the list',
    async entry => {
      let completeUpdate: (response: Awaited<ReturnType<typeof updateSkillFromGit>>) => void
      jest.mocked(updateSkillFromGit).mockImplementationOnce(
        () =>
          new Promise(resolve => {
            completeUpdate = resolve
          })
      )
      mockedListGroupInstallsBatch.mockImplementation(async namespaces => ({
        items: namespaces.map((namespace, index) =>
          makeInstall('skill', {
            id: 31 + index,
            installed_reference: { skill_id: 92, namespace },
            skill_actions: {
              can_edit: true,
              can_edit_share_scope: true,
              can_update_from_git: true,
              can_download: true,
              can_enable_default: true,
            },
          })
        ),
        total: namespaces.length,
        page: 1,
        limit: 100,
      }))
      const { rerender } = render(
        <InstalledResources resourceType="skill" groupNamespaces={['engineering', 'product']} />
      )

      const [first, second] = await screen.findAllByTestId('update-skill-from-git-button-92')
      if (entry === 'editor') {
        jest.mocked(getSkill).mockResolvedValue({
          kind: 'Skill',
          apiVersion: 'agent.wecode.io/v1',
          metadata: { name: 'skill-resource', namespace: 'engineering', labels: { id: '92' } },
          spec: { description: '' },
        })
        fireEvent.click(screen.getByTestId('edit-shared-skill-31-button'))
        fireEvent.click(await screen.findByRole('button', { name: 'Save Git source' }))
      } else {
        fireEvent.click(first)
      }
      expect(second).toBeDisabled()
      fireEvent.click(second)
      rerender(<div>Personal skills</div>)
      rerender(<InstalledResources resourceType="skill" groupNamespaces={['product']} />)
      const selected = await screen.findByTestId('update-skill-from-git-button-92')
      expect(selected).toBeDisabled()
      fireEvent.click(selected)
      expect(updateSkillFromGit).toHaveBeenCalledTimes(1)
      await act(async () => completeUpdate({ id: 92, name: 'skill-resource' }))
      await waitFor(() => expect(selected).toBeEnabled())
      expect(mockedListGroupInstallsBatch.mock.calls.map(([namespaces]) => namespaces)).toEqual([
        ['engineering', 'product'],
        ['product'],
        ['product'],
      ])
    }
  )

  it('does not refresh a loaded team that does not contain the updated skill', async () => {
    let completeUpdate: (response: Awaited<ReturnType<typeof updateSkillFromGit>>) => void
    jest
      .mocked(updateSkillFromGit)
      .mockImplementationOnce(() => new Promise(resolve => (completeUpdate = resolve)))
    mockedListGroupInstallsBatch.mockImplementation(async ([namespace]) => ({
      items: [
        makeInstall('skill', {
          installed_reference: { skill_id: namespace === 'engineering' ? 92 : 93, namespace },
          skill_actions: {
            can_edit: true,
            can_edit_share_scope: true,
            can_update_from_git: true,
            can_download: true,
            can_enable_default: true,
          },
        }),
      ],
      total: 1,
      page: 1,
      limit: 100,
    }))
    const { rerender } = render(
      <InstalledResources resourceType="skill" groupNamespaces={['engineering']} />
    )
    fireEvent.click(await screen.findByTestId('update-skill-from-git-button-92'))
    rerender(<InstalledResources resourceType="skill" groupNamespaces={['product']} />)
    expect(await screen.findByTestId('update-skill-from-git-button-93')).toBeEnabled()
    await act(async () => completeUpdate({ id: 92, name: 'skill-resource' }))

    expect(mockedListGroupInstallsBatch.mock.calls.map(([namespaces]) => namespaces)).toEqual([
      ['engineering'],
      ['product'],
    ])
  })

  it('removes the shared skill from the active team when deletion completes after a filter change', async () => {
    let completeDeletion: () => void
    let deleted = false
    jest.mocked(deleteSkill).mockImplementationOnce(
      () =>
        new Promise(resolve => {
          completeDeletion = () => {
            deleted = true
            resolve()
          }
        })
    )
    mockedListGroupInstallsBatch.mockImplementation(async ([namespace]) => ({
      items: deleted
        ? []
        : [
            makeInstall('skill', {
              installed_reference: { skill_id: 92, namespace },
              skill_actions: {
                can_edit: true,
                can_edit_share_scope: true,
                can_update_from_git: true,
                can_download: true,
                can_enable_default: true,
              },
            }),
          ],
      total: deleted ? 0 : 1,
      page: 1,
      limit: 100,
    }))
    const { rerender } = render(
      <InstalledResources resourceType="skill" groupNamespaces={['engineering', 'product']} />
    )
    fireEvent.click(await screen.findByTestId('delete-skill-button-92'))
    fireEvent.click(
      within(screen.getByRole('alertdialog')).getByRole('button', { name: 'actions.delete' })
    )
    expect(deleteSkill).toHaveBeenCalledWith(92)
    rerender(<InstalledResources resourceType="skill" groupNamespaces={['product']} />)
    expect(await screen.findByTestId('delete-skill-button-92')).toBeVisible()
    await act(async () => completeDeletion())
    expect(await screen.findByTestId('installed-resources-empty')).toBeVisible()
    expect(mockedListGroupInstallsBatch.mock.calls.map(([namespaces]) => namespaces)).toEqual([
      ['engineering', 'product'],
      ['product'],
      ['product'],
    ])
  })

  it('keeps individual reference removals visible in the shared-skill dialog', async () => {
    const install = makeInstall('skill', {
      skill_actions: {
        can_edit: true,
        can_edit_share_scope: true,
        can_update_from_git: false,
        can_download: true,
        can_enable_default: true,
      },
    })
    mockedListGroupInstallsBatch.mockResolvedValue({
      items: [install],
      total: 1,
      page: 1,
      limit: 100,
    })
    jest.mocked(fetchSkillReferences).mockResolvedValue({
      skill_id: 92,
      skill_name: 'skill-resource',
      referenced_ghosts: [
        { id: 7, name: 'First agent', namespace: 'engineering' },
        { id: 9, name: 'Second agent', namespace: 'engineering' },
      ],
    })
    jest
      .mocked(removeSingleSkillReference)
      .mockResolvedValue({ success: true, ghost_name: 'First agent' })
    render(<InstalledResources resourceType="skill" groupNamespaces={['engineering']} />)

    fireEvent.click(await screen.findByTestId('view-skill-references-button-92'))
    const firstAgent = await screen.findByText('First agent')
    expect(firstAgent).toBeVisible()
    fireEvent.click(screen.getAllByTitle('skills.remove_reference')[0])
    await waitFor(() => expect(screen.queryByText('First agent')).not.toBeInTheDocument())
    expect(screen.getByText('Second agent')).toBeVisible()
    expect(removeSingleSkillReference).toHaveBeenCalledWith(92, 7)
  })

  it.each(['same account', 'account switch', 'session change'])(
    'handles the pending delete after references are cleared with %s',
    async transition => {
      mockedListGroupInstallsBatch.mockResolvedValue({
        items: [
          makeInstall('skill', {
            skill_actions: {
              can_edit: true,
              can_edit_share_scope: true,
              can_update_from_git: false,
              can_download: true,
              can_enable_default: true,
            },
          }),
        ],
        total: 1,
        page: 1,
        limit: 100,
      })
      jest
        .mocked(deleteSkill)
        .mockRejectedValueOnce(
          new Error(
            JSON.stringify({
              code: 'SKILL_REFERENCED',
              referenced_ghosts: [{ id: 7, name: 'First agent', namespace: 'engineering' }],
            })
          )
        )
        .mockRejectedValueOnce(new Error('Delete temporarily unavailable'))
        .mockResolvedValueOnce(undefined)
      let finishRemoval = () => {}
      jest.mocked(removeSkillReferences).mockImplementationOnce(
        () =>
          new Promise(resolve => {
            finishRemoval = () => resolve({ removed_count: 1, affected_ghosts: ['First agent'] })
          })
      )
      const { rerender } = render(
        <InstalledResources resourceType="skill" groupNamespaces={['engineering']} />
      )

      fireEvent.click(await screen.findByTestId('delete-skill-button-92'))
      fireEvent.click(
        within(screen.getByRole('alertdialog')).getByRole('button', { name: 'actions.delete' })
      )
      expect(await screen.findByText('First agent')).toBeVisible()
      fireEvent.click(screen.getByRole('button', { name: 'skills.remove_all_and_delete' }))
      expect(removeSkillReferences).toHaveBeenCalledWith(92)
      if (transition !== 'same account') {
        try {
          if (transition === 'account switch') {
            mockUserId = 2
            rerender(<InstalledResources resourceType="skill" groupNamespaces={['engineering']} />)
            expect(await screen.findByTestId('delete-skill-button-92')).toBeVisible()
          } else {
            setToken('replacement-session')
          }
          await act(async () => finishRemoval())
          expect(deleteSkill).toHaveBeenCalledTimes(1)
          expect(sonnerToast.success).not.toHaveBeenCalled()
        } finally {
          mockUserId = 1
          removeToken()
          jest.mocked(deleteSkill).mockReset()
        }
        return
      }
      await act(async () => finishRemoval())
      const confirmation = await screen.findByRole('alertdialog')
      expect(screen.queryByText('First agent')).not.toBeInTheDocument()
      fireEvent.click(within(confirmation).getByRole('button', { name: 'actions.delete' }))
      await waitFor(() => expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument())
      expect(deleteSkill).toHaveBeenCalledTimes(3)
      expect(removeSkillReferences).toHaveBeenCalledTimes(1)
    }
  )

  it('opens the requested configuration after an unrelated shared-skill refresh', async () => {
    const defaultBindings = await mockedFetchMyDefaultSkillBindings()
    let finishBindingLookup: (bindings: typeof defaultBindings) => void
    mockedFetchMyDefaultSkillBindings.mockImplementationOnce(
      () =>
        new Promise(resolve => {
          finishBindingLookup = resolve
        })
    )
    mockedListGroupInstallsBatch.mockResolvedValue({
      items: [
        makeInstall('skill', { listing: makeListing('skill', { is_installed: true }) }),
        makeInstall('skill', {
          id: 22,
          listing_id: 93,
          installed_reference: { skill_id: 93, namespace: 'engineering' },
          listing: makeListing('skill', { id: 93, display_name: 'Other skill' }),
          skill_actions: {
            can_edit: true,
            can_edit_share_scope: true,
            can_update_from_git: true,
            can_download: true,
            can_enable_default: true,
          },
        }),
      ],
      total: 2,
      page: 1,
      limit: 100,
    })
    render(<InstalledResources resourceType="skill" groupNamespaces={['engineering']} />)

    fireEvent.click(await screen.findByTestId('configure-personal-skill-92'))
    expect(mockedFetchMyDefaultSkillBindings).toHaveBeenLastCalledWith(92)
    fireEvent.click(screen.getByTestId('update-skill-from-git-button-93'))
    await waitFor(() => expect(mockedListGroupInstallsBatch).toHaveBeenCalledTimes(2))
    await act(async () => finishBindingLookup(defaultBindings))
    const config = await screen.findByTestId('added-skill-config-dialog')
    expect(config).toHaveAttribute('data-skill-id', '92')
    expect(config).toHaveAttribute('data-binding-id', String(defaultBindings[0].id))
  })

  it('discards the requested configuration if the same default binding is removed', async () => {
    const defaultBindings = await mockedFetchMyDefaultSkillBindings()
    let finishBindingLookup: (bindings: typeof defaultBindings) => void
    mockedFetchMyDefaultSkillBindings.mockImplementationOnce(
      () => new Promise(resolve => (finishBindingLookup = resolve))
    )
    mockedListGroupInstallsBatch.mockResolvedValue({
      items: [makeInstall('skill', { listing: makeListing('skill', { is_installed: true }) })],
      total: 1,
      page: 1,
      limit: 100,
    })
    render(<InstalledResources resourceType="skill" groupNamespaces={['engineering']} />)

    fireEvent.click(await screen.findByTestId('configure-personal-skill-92'))
    fireEvent.click(screen.getByTestId('remove-skill-default-button-92'))
    expect(await screen.findByTestId('add-skill-default-button-92')).toBeEnabled()
    await act(async () => finishBindingLookup(defaultBindings))

    expect(screen.queryByTestId('added-skill-config-dialog')).not.toBeInTheDocument()
    expect(mockedListGroupInstallsBatch).toHaveBeenCalledTimes(1)
  })

  it('does not open the skill editor with a binding for another skill', async () => {
    const [correctBinding] = await mockedFetchMyDefaultSkillBindings()
    mockedFetchMyDefaultSkillBindings.mockResolvedValueOnce([
      { ...correctBinding, skill_ref: { ...correctBinding.skill_ref, skill_id: 93 } },
    ])
    mockedListGroupInstallsBatch.mockResolvedValue({
      items: [makeInstall('skill', { listing: makeListing('skill', { is_installed: true }) })],
      total: 1,
      page: 1,
      limit: 100,
    })
    render(<InstalledResources resourceType="skill" groupNamespaces={['engineering']} />)

    fireEvent.click(await screen.findByTestId('configure-personal-skill-92'))
    await waitFor(() => expect(mockedListGroupInstallsBatch).toHaveBeenCalledTimes(2))
    expect(screen.queryByTestId('added-skill-config-dialog')).not.toBeInTheDocument()

    fireEvent.click(screen.getByTestId('configure-personal-skill-92'))
    expect(await screen.findByTestId('added-skill-config-dialog')).toHaveAttribute(
      'data-skill-id',
      '92'
    )
  })

  it.each(['all', 'selected'] as const)(
    'preserves edit and the complete menu for a Git skill in the %s team scope',
    async scope => {
      const id = Number(process.env.WEGENT_TEST_SHARED_SKILL_ID || 911)
      const name = process.env.WEGENT_TEST_SHARED_SKILL_NAME || 'query-review'
      const namespace = process.env.WEGENT_TEST_SHARED_SKILL_NAMESPACE || 'database'
      const groupNamespaces = scope === 'all' ? ['platform', namespace] : [namespace]
      const install = makeInstall('skill', {
        id: 31,
        listing_id: id,
        listing: makeListing('skill', { id, name, display_name: name }),
        installed_reference: { skill_id: id, name, namespace },
        skill_actions: {
          can_edit: true,
          can_edit_share_scope: true,
          can_update_from_git: true,
          can_download: true,
          can_enable_default: true,
        },
      })
      mockedListGroupInstallsBatch.mockResolvedValue({
        items: [install],
        total: 1,
        page: 1,
        limit: 100,
      })
      jest.mocked(getSkill).mockResolvedValue({
        kind: 'Skill',
        apiVersion: 'agent.wecode.io/v1',
        metadata: { name, namespace, labels: { id: String(id) } },
        spec: {
          description: '',
          version: '1',
          source: { type: 'git', skill_path: 'skills/review' },
        },
      })
      render(<InstalledResources resourceType="skill" groupNamespaces={groupNamespaces} />)

      const card = await screen.findByTestId(`skill-library-item-${id}`)
      expect(mockedListGroupInstallsBatch).toHaveBeenCalledWith(
        groupNamespaces,
        {
          resourceType: 'skill',
          page: 1,
          limit: 100,
        },
        expect.any(AbortSignal)
      )
      const menuIds = within(card)
        .getAllByRole('button')
        .map(button => button.dataset.testid)
      expect(menuIds.filter(testId => testId?.endsWith(`-${id}`))).toEqual([
        `skill-card-more-button-${id}`,
        `edit-skill-share-scope-button-${id}`,
        `update-skill-from-git-button-${id}`,
        `download-skill-button-${id}`,
        `view-skill-references-button-${id}`,
        `delete-skill-button-${id}`,
      ])
      fireEvent.click(within(card).getByTestId('edit-shared-skill-31-button'))
      fireEvent.click(
        await screen.findByRole('button', { name: `Close editor: ${name} git skills/review` })
      )
      expect(getSkill).toHaveBeenCalledWith(id, { forEdit: true })
      fireEvent.click(within(card).getByTestId(`update-skill-from-git-button-${id}`))
      await waitFor(() => expect(updateSkillFromGit).toHaveBeenCalledWith(id))
      await waitFor(() => expect(mockedListGroupInstallsBatch).toHaveBeenCalledTimes(2))
    }
  )

  it('requests only the selected group page and keeps it visible if a refresh fails', async () => {
    let rejectNewPage: (reason: Error) => void
    mockedListGroupInstallsBatch.mockImplementation((_groupNamespaces, params) => {
      const page = params?.page || 1
      const listingId = page === 1 ? 301 : 302
      if (mockedListGroupInstallsBatch.mock.calls.length === 2) {
        return Promise.reject(new Error('second page unavailable'))
      }
      if (mockedListGroupInstallsBatch.mock.calls.length === 5) {
        return new Promise((_, reject) => {
          rejectNewPage = reject
        })
      }

      return Promise.resolve({
        items: [
          makeInstall('skill', {
            id: listingId,
            listing_id: listingId,
            installed_reference: { skill_id: listingId, namespace: 'engineering' },
            skill_actions: {
              can_edit: true,
              can_edit_share_scope: true,
              can_update_from_git: true,
              can_download: true,
              can_enable_default: true,
            },
            listing: makeListing('skill', {
              id: listingId,
              display_name: page === 1 ? 'Group Page One' : 'Group Page Two',
            }),
          }),
        ],
        total: 101,
        page,
        limit: 100,
      })
    })

    render(<InstalledResources resourceType="skill" groupNamespaces={['engineering']} />)

    expect(await screen.findByText('Group Page One')).toBeInTheDocument()
    expect(mockedListGroupInstallsBatch).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('pagination-page-1')).toHaveAttribute('aria-current', 'page')
    expect(screen.getByTestId('pagination-next')).toHaveClass('h-11', 'w-11')
    expect(screen.getByTestId('pagination-next')).toHaveAccessibleName('common:common.next')
    expect(mockedListGroupInstallsBatch).toHaveBeenNthCalledWith(
      1,
      ['engineering'],
      {
        resourceType: 'skill',
        page: 1,
        limit: 100,
      },
      expect.any(AbortSignal)
    )
    fireEvent.click(screen.getByTestId('pagination-next'))
    expect(await screen.findByTestId('installed-resources-error')).toBeVisible()
    expect(screen.getByText('Group Page One')).toBeVisible()
    expect(screen.getByTestId('pagination-prev')).toBeDisabled()
    fireEvent.click(screen.getByTestId('update-skill-from-git-button-301'))
    await waitFor(() => {
      expect(screen.queryByTestId('installed-resources-error')).not.toBeInTheDocument()
      expect(screen.getByTestId('pagination-next')).toBeEnabled()
    })
    expect(mockedListGroupInstallsBatch).toHaveBeenNthCalledWith(
      3,
      ['engineering'],
      {
        resourceType: 'skill',
        page: 1,
        limit: 100,
      },
      expect.any(AbortSignal)
    )
    fireEvent.click(screen.getByTestId('pagination-next'))
    expect(await screen.findByText('Group Page Two')).toBeInTheDocument()
    expect(screen.queryByText('Group Page One')).not.toBeInTheDocument()
    expect(mockedListGroupInstallsBatch).toHaveBeenNthCalledWith(
      2,
      ['engineering'],
      {
        resourceType: 'skill',
        page: 2,
        limit: 100,
      },
      expect.any(AbortSignal)
    )
    fireEvent.click(screen.getByTestId('update-skill-from-git-button-302'))
    await waitFor(() => expect(mockedListGroupInstallsBatch).toHaveBeenCalledTimes(5))
    expect(mockedListGroupInstallsBatch).toHaveBeenLastCalledWith(
      ['engineering'],
      {
        resourceType: 'skill',
        page: 2,
        limit: 100,
      },
      expect.any(AbortSignal)
    )
    expect(screen.getByText('Group Page Two')).toBeVisible()
    await act(async () => rejectNewPage(new Error('second page unavailable')))
    expect(screen.getByTestId('installed-resources-error')).toBeVisible()
    expect(screen.getByText('Group Page Two')).toBeVisible()

    mockedListGroupInstallsBatch
      .mockResolvedValueOnce({ items: [], total: 99, page: 2, limit: 100 })
      .mockRejectedValueOnce(new Error('clamped page unavailable'))
    fireEvent.click(screen.getByTestId('installed-resources-retry-button'))
    await waitFor(() => expect(mockedListGroupInstallsBatch).toHaveBeenCalledTimes(7))
    expect(await screen.findByTestId('installed-resources-error')).toBeVisible()
    expect(screen.getByText('Group Page Two')).toBeVisible()
    expect(screen.getByTestId('pagination-page-2')).toHaveAttribute('aria-current', 'page')
  })

  it('cancels the stale skill request when the resource type and team change', async () => {
    let resolveStaleRequest: (
      value: Awaited<ReturnType<typeof resourceLibraryApi.listGroupInstallsBatch>>
    ) => void
    const currentInstall = makeInstall('agent', {
      id: 402,
      listing_id: 402,
      listing: makeListing('agent', { id: 402, display_name: 'Current Product Agent' }),
    })
    const staleInstall = makeInstall('skill', {
      id: 401,
      listing_id: 401,
      listing: makeListing('skill', { id: 401, display_name: 'Stale Engineering Skill' }),
    })

    mockedListGroupInstallsBatch.mockImplementation(groupNamespaces => {
      if (groupNamespaces.includes('engineering')) {
        return new Promise(resolve => {
          resolveStaleRequest = resolve
        })
      }

      return Promise.resolve({ items: [currentInstall], total: 1, page: 1, limit: 100 })
    })

    const { rerender } = render(
      <InstalledResources resourceType="skill" groupNamespaces={['engineering']} />
    )
    await waitFor(() => expect(mockedListGroupInstallsBatch).toHaveBeenCalledTimes(1))
    const oldSignal = mockedListGroupInstallsBatch.mock.calls[0][2]
    expect(oldSignal?.aborted).toBe(false)

    rerender(<InstalledResources resourceType="agent" groupNamespaces={['product']} />)

    expect(oldSignal?.aborted).toBe(true)
    expect(await screen.findByText('Current Product Agent')).toBeInTheDocument()

    await act(async () => {
      resolveStaleRequest!({ items: [staleInstall], total: 1, page: 1, limit: 100 })
    })

    expect(screen.getByText('Current Product Agent')).toBeInTheDocument()
    expect(screen.queryByText('Stale Engineering Skill')).not.toBeInTheDocument()
    expect(screen.queryByTestId('installed-resources-loading')).not.toBeInTheDocument()
  })

  it.each([
    { bindModes: ['chat', 'code'], expectedHref: '/chat?teamId=128' },
    { bindModes: ['code'], expectedHref: '/chat?teamId=128&agent=code' },
    { bindModes: ['image'], expectedHref: '/chat?teamId=128&mode=image' },
    { bindModes: ['video'], expectedHref: '/chat?teamId=128&mode=video' },
  ])('opens an installed agent in the expected mode', async ({ bindModes, expectedHref }) => {
    mockedListMyInstalls.mockResolvedValue({
      items: [
        makeInstall('agent', {
          listing: makeListing('agent', { bind_modes: bindModes }),
        }),
      ],
      total: 1,
      page: 1,
      limit: 100,
    })

    render(<InstalledResources resourceType="agent" keyword="" />)

    const card = await screen.findByTestId('resource-listing-card-92')
    const primaryActions = within(card).getByTestId('resource-listing-primary-action-92')
    const useButton = within(card).getByTestId('install-resource-92-button')
    expect(
      within(primaryActions).getByTestId('installed-resource-actions-agent-21')
    ).toHaveAccessibleName('更多操作')
    expect(useButton).toHaveClass('h-11', 'w-full', 'md:h-8')
    expect(useButton).toHaveTextContent(
      bindModes.length === 1 && bindModes.includes('code') ? '去编码' : '去对话'
    )
    expect(useButton.querySelector('svg')).toBeInTheDocument()
    expect(screen.queryByTestId('resource-listing-footer-92')).not.toBeInTheDocument()
    fireEvent.click(useButton)

    expect(mockPush).toHaveBeenCalledWith(expectedHref)
  })

  it('removes a personal installed agent after confirmation', async () => {
    mockedListMyInstalls.mockResolvedValue({
      items: [makeInstall('agent')],
      total: 1,
      page: 1,
      limit: 100,
    })

    render(<InstalledResources resourceType="agent" />)

    const card = await screen.findByTestId('resource-listing-card-92')
    const primaryActions = within(card).getByTestId('resource-listing-primary-action-92')
    expect(within(card).getByTestId('install-resource-92-button')).toHaveTextContent('去对话')
    const actionsButton = within(primaryActions).getByTestId('installed-resource-actions-agent-21')
    expect(within(primaryActions).queryByText('已添加')).not.toBeInTheDocument()
    expect(actionsButton).toHaveAccessibleName('更多操作')
    fireEvent.click(actionsButton)
    fireEvent.click(await screen.findByTestId('remove-installed-agent-21-button'))
    expect(screen.getByRole('alertdialog')).toHaveTextContent(
      '确定取消添加智能体「Installed Agent」吗？'
    )
    fireEvent.click(screen.getByTestId('confirm-remove-installed-agent-button'))

    await waitFor(() => expect(mockedUninstallListing).toHaveBeenCalledWith(92, 'default'))
    expect(screen.queryByTestId('resource-listing-card-92')).not.toBeInTheDocument()
    expect(mockToast).toHaveBeenCalledWith({ title: '已取消添加智能体' })
  })

  it('opens API call details from an installed agent actions menu', async () => {
    mockedListMyInstalls.mockResolvedValue({
      items: [
        makeInstall('agent', {
          installed_reference: { team_id: 128, name: 'agent-resource', namespace: 'default' },
        }),
      ],
      total: 1,
      page: 1,
      limit: 100,
    })

    render(<InstalledResources resourceType="agent" />)

    const card = await screen.findByTestId('resource-listing-card-92')
    const primaryActions = within(card).getByTestId('resource-listing-primary-action-92')
    fireEvent.click(within(primaryActions).getByTestId('installed-resource-actions-agent-21'))
    fireEvent.click(await screen.findByTestId('api-call-installed-agent-21-button'))

    const dialog = await screen.findByTestId('installed-agent-api-call-dialog')
    expect(dialog).toHaveAttribute('data-team-id', '128')
    expect(dialog).toHaveAttribute('data-model', 'default#agent-resource')
    expect(dialog).toHaveTextContent('Installed Agent')
  })

  it('keeps the installed agent when removal is cancelled', async () => {
    mockedListMyInstalls.mockResolvedValue({
      items: [makeInstall('agent')],
      total: 1,
      page: 1,
      limit: 100,
    })

    render(<InstalledResources resourceType="agent" />)

    await openRemovalConfirmation('agent')
    fireEvent.click(screen.getByTestId('cancel-remove-installed-resource-button'))

    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
    expect(screen.getByTestId('resource-listing-card-92')).toBeInTheDocument()
    expect(mockedUninstallListing).not.toHaveBeenCalled()
  })

  it('opens the existing resource detail drawer', async () => {
    render(<InstalledResources resourceType="skill" />)

    fireEvent.click(await screen.findByTestId('view-resource-92-button'))

    expect(screen.getByTestId('resource-detail-dialog')).toBeInTheDocument()
    expect(screen.getByRole('heading', { level: 2, name: 'Installed Skill' })).toBeInTheDocument()
  })

  it('shows loading and empty states', async () => {
    let resolveRequest: (
      value: Awaited<ReturnType<typeof resourceLibraryApi.listMyInstalls>>
    ) => void
    mockedListMyInstalls.mockReturnValue(
      new Promise(resolve => {
        resolveRequest = resolve
      })
    )

    render(<InstalledResources resourceType="agent" />)

    expect(screen.getByTestId('installed-resources-loading')).toHaveAttribute(
      'aria-label',
      '正在加载资源'
    )
    expect(screen.getByTestId('installed-resources-loading')).toHaveClass('content-start')

    await act(async () => {
      resolveRequest!({ items: [], total: 0, page: 1, limit: 100 })
    })

    expect(await screen.findByTestId('installed-resources-empty')).toHaveTextContent('暂无资源')
  })

  it('shows an error state and retries the request', async () => {
    mockedListMyInstalls
      .mockRejectedValueOnce(new Error('load failed'))
      .mockResolvedValueOnce({ items: [], total: 0, page: 1, limit: 100 })

    render(<InstalledResources resourceType="skill" />)

    expect(await screen.findByTestId('installed-resources-error')).toHaveTextContent('加载失败')
    fireEvent.click(screen.getByTestId('installed-resources-retry-button'))

    await waitFor(() => expect(mockedListMyInstalls).toHaveBeenCalledTimes(2))
    expect(await screen.findByTestId('installed-resources-empty')).toBeInTheDocument()
  })
})
