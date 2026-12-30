// @vitest-environment jsdom
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { updateBoardViewTag } from '../project-board/projectTags'
import { SelectRoot } from '../controls/SelectParts'
import { Popover } from '../controls/Popover'
import { Listbox } from '@ui-sdk/react/listbox'

import type {
  ProjectManageApi,
  ProjectManageHost,
  ProjectManageItem,
  ProjectManageMember,
  ProjectManageProject,
  ProjectManageUser,
} from './types'

import { act, createRef, useImperativeHandle } from 'react'
import { createRoot, type Root } from 'react-dom/client'

let root: Root | undefined
let container: HTMLDivElement | undefined
const committedView = createRef<ReturnType<typeof ProjectManageView>>()
const committedMembers = createRef<ReturnType<typeof ProjectMembersSection>>()

// Capture the real, committed roster so the inspectors do not call hooks outside React.
vi.mock('./ProjectMembersSection', async importOriginal => {
  const { ProjectMembersSection: Roster } = await importOriginal<typeof import('./ProjectMembersSection')>()
  return {
    ProjectMembersSection(props: Parameters<typeof Roster>[0]) {
      const tree = Roster(props)
      useImperativeHandle(committedMembers, () => tree, [tree])
      return tree
    },
  }
})

function resetView() {
  if (root) act(() => root!.unmount())
  root = undefined
  container?.remove()
  container = undefined
}

afterEach(resetView)
beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
})

function CommittedProjectManageView(props: Parameters<typeof ProjectManageView>[0]) {
  const tree = ProjectManageView(props)
  useImperativeHandle(committedView, () => tree, [tree])
  return tree
}

// The host-contract harness inspects element trees without mounting React context providers.
vi.mock('../theme', async () => ({
  ...(await vi.importActual<typeof import('../theme')>('../theme')),
  useCollaborationPortalTheme: () => ({}),
}))

import { createCollaborationTranslator } from '../i18n'
import { MemberSearchPicker } from '../controls/MemberSearchPicker'
import { ProjectManageView } from './ProjectManageView'
import { ProjectMembersSection } from './ProjectMembersSection'
import { ProjectTagsSection } from './ProjectManageSections'
import type { ProjectBoardViews } from '../project-board/projectBoardViews'

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>(resolvePromise => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

function project(id: string, visibility: 'private' | 'public', version = 1): ProjectManageProject {
  return {
    id,
    name: 'Project',
    description: '',
    project_key: 'PR',
    access_role: 'Maintainer',
    task_provider: 'local',
    membership_mode: 'inherit',
    provider_config: {},
    visibility,
    tags: [],
    version,
  }
}

function createApi() {
  return {
    getProject: vi.fn(),
    listMembers: vi.fn().mockResolvedValue([]),
    listItems: vi.fn().mockResolvedValue({ items: [] }),
    searchUsers: vi.fn().mockResolvedValue({ users: [] }),
    addMember: vi.fn(),
    updateMember: vi.fn(),
    removeMember: vi.fn(),
    updateProject: vi.fn(),
  } as unknown as ProjectManageApi<
    ProjectManageProject,
    ProjectManageMember,
    ProjectManageItem,
    ProjectManageUser
  >
}

const Icon = () => null

function createHost(): ProjectManageHost {
  return {
    icons: {
      Check: Icon,
      GitBranch: Icon,
      LockKeyhole: Icon,
      Pencil: Icon,
      Search: Icon,
      Trash2: Icon,
      X: Icon,
    },
    translate: (_key, fallback, options) => {
      let value = fallback
      for (const [name, replacement] of Object.entries(options ?? {})) {
        value = value.split(`{{${name}}}`).join(String(replacement))
      }
      return value
    },
    confirm: async () => true,
    trackCompleted: vi.fn(),
    trackFailed: vi.fn(),
    renderTooltip: ({ children }) => children,
    renderActionMenu: () => null,
  }
}

function renderView(
  api: ReturnType<typeof createApi>,
  host: ProjectManageHost,
  currentProject: ProjectManageProject,
  onProjectUpdated: (project: ProjectManageProject) => void,
  quickAdd?: {
    requestId: number
    onConsumed(requestId: number): void
  },
  section?: 'all' | 'overview' | 'members' | 'agents' | 'board'
) {
  if (!root) {
    container = document.createElement('div')
    document.body.append(container)
    root = createRoot(container)
  }
  const props = {
    api,
    section,
    host,
    project: currentProject,
    onProjectUpdated,
    openMembersRequestId: quickAdd?.requestId,
    onOpenMembersRequestConsumed: quickAdd?.onConsumed,
  }
  act(() => root!.render(<CommittedProjectManageView {...props} />))
  return committedView.current
}

type InspectedElement = {
  type?: unknown
  props: {
    [key: string]: unknown
    children: unknown
  } & Record<
    'onBlur' | 'onChange' | 'onClick' | 'onKeyDown' | 'onOpenChange' | 'onValueChange',
    (...args: unknown[]) => unknown
  >
}

function findByTestId(node: unknown, testId: string, ownerType?: unknown): InspectedElement | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const match = findByTestId(child, testId, ownerType)
      if (match) return match
    }
    return null
  }
  if (!node || typeof node !== 'object') return null
  const component = node as { type?: unknown; props?: unknown }
  if (component.type === ProjectMembersSection)
    return findByTestId(committedMembers.current, testId, ownerType)
  if (component.type === MemberSearchPicker) {
    return findByTestId(
      MemberSearchPicker(component.props as Parameters<typeof MemberSearchPicker>[0]),
      testId,
      ownerType
    )
  }
  if (component.type === ProjectTagsSection) {
    return findByTestId(
      ProjectTagsSection(component.props as Parameters<typeof ProjectTagsSection>[0]),
      testId,
      ownerType
    )
  }
  const element = node as {
    props?: { children?: unknown; render?: unknown; 'data-testid'?: string }
  }
  if (
    (ownerType && component.type === ownerType && findByTestId(node, testId)) ||
    (!ownerType && element.props?.['data-testid'] === testId)
  )
    return {
      ...element,
      props: new Proxy(
        { ...element.props },
        {
          get(props, key) {
            const value = Reflect.get(props, key)
            if (typeof key !== 'string' || !key.startsWith('on') || typeof value !== 'function')
              return value
            return (...args: unknown[]) => {
              let result: unknown
              act(() => {
                result = value(...args)
              })
              return result
            }
          },
        }
      ) as InspectedElement['props'],
    }
  return findByTestId(element.props?.render, testId, ownerType) ??
    findByTestId(element.props?.children, testId, ownerType)
}

async function flushPromises() {
  await act(async () => {})
}

describe('project tag view integration', () => {
  beforeEach(() => resetView())
  const boardViews: ProjectBoardViews = {
    schema_version: 1,
    views: [
      {
        id: 'mixed',
        name: '测试视图',
        columns: [
          { id: 'inbox', type: 'status', value: 'inbox' },
          { id: 'test', type: 'tag', value: '测试' },
        ],
        filter: { tags: ['需求'] },
      },
    ],
  }

  it.each(['rename', 'delete'] as const)(
    'discovers unused view tags and updates their references on %s',
    async action => {
      const api = createApi()
      const host = createHost()
      host.renderActionMenu = vi.fn(() => null)
      let current = { ...project('project-a', 'private'), tags: ['bug'], board_views: boardViews }
      const onUpdated = vi.fn(updated => {
        current = updated
      })
      vi.mocked(api.updateProject).mockImplementation(async (_id, values) => ({
        ...current,
        ...values,
        board_views: values.tag_change
          ? updateBoardViewTag(
              current.board_views,
              values.tag_change.source,
              values.tag_change.target,
              host.translate
            )
          : current.board_views,
        version: values.version + 1,
      }))
      let tree = renderView(api, host, current, onUpdated)
      findByTestId(tree, 'cloud-project-manage-tags')!.props.onOpenChange(true)
      renderView(api, host, current, onUpdated)
      await flushPromises()
      tree = renderView(api, host, current, onUpdated)
      for (const tag of ['bug', '测试', '需求'])
        expect(findByTestId(tree, `cloud-project-tag-${tag}`)).not.toBeNull()
      expect(api.updateProject).not.toHaveBeenCalled()
      const menu = vi
        .mocked(host.renderActionMenu)
        .mock.calls.flatMap(([options]) => options.items)
        .find(item => item.testId === `cloud-project-tag-${action}-测试`)!
      if (action === 'rename') {
        act(() => {
          void menu.onSelect()
        })
        tree = renderView(api, host, current, onUpdated)
        findByTestId(tree, 'cloud-project-tag-rename-input-测试')!.props.onChange({
          target: { value: '验证' },
        })
        tree = renderView(api, host, current, onUpdated)
        findByTestId(tree, 'cloud-project-tag-rename-input-测试')!.props.onKeyDown({ key: 'Enter' })
      } else {
        vi.spyOn(host, 'confirm').mockResolvedValueOnce(false)
        await act(async () => menu.onSelect())
        expect(api.updateProject).not.toHaveBeenCalled()
        await act(async () => menu.onSelect())
      }
      await vi.waitFor(() => expect(onUpdated).toHaveBeenCalledOnce())
      expect(api.updateProject).toHaveBeenCalledWith('project-a', {
        version: 1,
        tag_change: { source: '测试', target: action === 'rename' ? '验证' : null },
      })
      tree = renderView(api, host, current, onUpdated)
      expect(findByTestId(tree, 'cloud-project-tag-测试')).toBeNull()
      expect(findByTestId(tree, 'cloud-project-tag-需求')).not.toBeNull()
    }
  )
})

describe('project tag change failures', () => {
  beforeEach(() => resetView())
  it.each(['rename', 'delete'] as const)(
    'keeps the catalog and Issues unchanged when %s conflicts',
    async action => {
      const api = createApi()
      const host = createHost()
      host.renderActionMenu = vi.fn(() => null)
      const current = { ...project('project-a', 'private'), tags: ['old'] }
      vi.mocked(api.listItems).mockResolvedValue({
        items: [{ id: 'issue', version: 1, tags: ['old', 'keep'] }],
      })
      vi.mocked(api.updateProject).mockRejectedValue(new Error('Project changed'))
      const onUpdated = vi.fn()
      let tree = renderView(api, host, current, onUpdated)
      findByTestId(tree, 'cloud-project-manage-tags')!.props.onOpenChange(true)
      renderView(api, host, current, onUpdated)
      await flushPromises()
      tree = renderView(api, host, current, onUpdated)
      expect(findByTestId(tree, 'cloud-project-tag-old')).not.toBeNull()
      const menu = vi
        .mocked(host.renderActionMenu)
        .mock.calls.flatMap(([options]) => options.items)
        .find(item => item.testId === `cloud-project-tag-${action}-old`)!
      if (action === 'rename') {
        act(() => {
          void menu.onSelect()
        })
        tree = renderView(api, host, current, onUpdated)
        findByTestId(tree, 'cloud-project-tag-rename-input-old')!.props.onChange({
          target: { value: 'new' },
        })
        tree = renderView(api, host, current, onUpdated)
        findByTestId(tree, 'cloud-project-tag-rename-input-old')!.props.onKeyDown({ key: 'Enter' })
      } else
        await act(async () => {
          await menu.onSelect()
        })
      await vi.waitFor(() => expect(api.updateProject).toHaveBeenCalledOnce())
      await flushPromises()
      tree = renderView(api, host, current, onUpdated)
      expect(findByTestId(tree, 'cloud-project-manage-error')!.props.children).toBe(
        'Project changed'
      )
      expect(findByTestId(tree, 'cloud-project-tag-old')).not.toBeNull()
      expect(findByTestId(tree, 'cloud-project-tag-new')).toBeNull()
      expect(findByTestId(tree, 'cloud-project-tag-keep')).not.toBeNull()
      expect(onUpdated).not.toHaveBeenCalled()
      expect(api.updateProject).toHaveBeenCalledWith('project-a', {
        version: 1,
        tag_change: { source: 'old', target: action === 'rename' ? 'new' : null },
      })
    }
  )
})

describe('ProjectManageView project scope', () => {
  beforeEach(() => {
    resetView()
  })

  it('opens and consumes a host-requested member action', () => {
    const api = createApi()
    const host = createHost()
    const onConsumed = vi.fn()
    const currentProject = project('project-a', 'private')
    const quickAdd = { requestId: 23, onConsumed }

    renderView(api, host, currentProject, vi.fn(), quickAdd)
    const tree = renderView(api, host, currentProject, vi.fn(), quickAdd)

    expect(onConsumed).toHaveBeenCalledTimes(1)
    expect(onConsumed).toHaveBeenCalledWith(23)
    expect(findByTestId(tree, 'cloud-member-search')).toBeTruthy()
  })

  it.each([false, true])('reloads members after adding, with initial failure: %s', async failed => {
    vi.useFakeTimers()
    const api = createApi()
    const host = createHost()
    const owner = {
      id: 1,
      user_id: 1,
      user_name: 'owner',
      email: null,
      role: 'Owner' as const,
      capability_description: '',
    }
    const addedMember = {
      id: 2,
      user_id: 2,
      user_name: 'member',
      email: null,
      role: 'Viewer' as const,
      capability_description: '',
    }
    const user = {
      id: 2,
      user_name: 'member',
      email: null,
    }
    vi.mocked(api.listMembers)
      .mockImplementationOnce(async () => {
        if (failed) throw new Error('Member service unavailable')
        return [owner]
      })
      .mockResolvedValueOnce([owner, addedMember])
    vi.mocked(api.searchUsers).mockResolvedValue({ users: [user] })
    vi.mocked(api.addMember).mockResolvedValue(addedMember)
    const currentProject = project('project-a', 'private')

    try {
      let tree = renderView(api, host, currentProject, vi.fn())
      await flushPromises()
      tree = renderView(api, host, currentProject, vi.fn())

      expect(Boolean(findByTestId(tree, 'cloud-project-members-error'))).toBe(failed)

      findByTestId(tree, 'cloud-project-members-toggle', Popover)!.props.onOpenChange(true)
      tree = renderView(api, host, currentProject, vi.fn())
      findByTestId(tree, 'cloud-member-search')!.props.onValueChange('member')
      renderView(api, host, currentProject, vi.fn())
      await vi.advanceTimersByTimeAsync(250)
      await flushPromises()
      tree = renderView(api, host, currentProject, vi.fn())

      findByTestId(tree, 'cloud-member-role', SelectRoot)!.props.onValueChange('Viewer')
      tree = renderView(api, host, currentProject, vi.fn())
      findByTestId(tree, 'cloud-member-result-2', Listbox)!.props.onValueChange([2], {
        cancel: vi.fn(),
      })
      await flushPromises()
      tree = renderView(api, host, currentProject, vi.fn())

      expect(api.addMember).toHaveBeenCalledWith('project-a', 2, 'Viewer')
      expect(api.listMembers).toHaveBeenCalledTimes(2)
      expect(findByTestId(tree, 'cloud-project-member-2')).toBeTruthy()
      expect(findByTestId(tree, 'cloud-project-members-error')).toBeNull()
    } finally {
      vi.useRealTimers()
    }
  })

  it('explains and saves project member capabilities', async () => {
    const api = createApi()
    const host = createHost()
    const member = {
      id: 2,
      user_id: 2,
      user_name: 'member',
      email: 'member@example.com',
      role: 'Developer' as const,
      capability_description: '',
    }
    vi.mocked(api.listMembers).mockResolvedValue([member])
    vi.mocked(api.updateMember).mockResolvedValue({
      ...member,
      capability_description: '前端实现与交互验收',
    })
    const currentProject = project('project-a', 'private')

    renderView(api, host, currentProject, vi.fn())
    await flushPromises()
    let tree = renderView(api, host, currentProject, vi.fn())
    findByTestId(tree, 'cloud-project-members-toggle', Popover)!.props.onOpenChange(true)
    tree = renderView(api, host, currentProject, vi.fn())

    const capability = findByTestId(tree, 'cloud-project-member-capability-2')
    expect(capability.props.placeholder).toBe('例如：前端开发、产品验收')
    expect(capability.props['aria-label']).toBe('member 的职责与能力')
    expect(findByTestId(tree, 'cloud-project-member-capability-heading')).toBeTruthy()

    capability.props.onBlur({
      target: { value: '  前端实现与交互验收  ' },
    })
    await flushPromises()

    expect(api.updateMember).toHaveBeenCalledWith('project-a', 2, {
      capability_description: '前端实现与交互验收',
    })
  })

  it('does not apply an old self-role refresh after navigating to another project', async () => {
    const api = createApi()
    const host = createHost()
    const member: ProjectManageMember = {
      user_id: 2,
      user_name: 'member',
      email: null,
      role: 'Maintainer',
      direct_role: 'Maintainer',
      inherited_role: 'Developer',
    }
    vi.mocked(api.listMembers).mockResolvedValue([member])
    vi.mocked(api.updateMember).mockResolvedValue({
      ...member,
      role: 'Viewer',
      direct_role: 'Viewer',
    })
    const refresh = deferred<ProjectManageProject>()
    vi.mocked(api.getProject).mockReturnValue(refresh.promise)
    const projectA = { ...project('project-a', 'private'), current_user_id: 2 }
    const projectB = project('project-b', 'private')
    const onProjectUpdated = vi.fn()
    renderView(api, host, projectA, onProjectUpdated)
    await flushPromises()
    const tree = renderView(api, host, projectA, onProjectUpdated)
    findByTestId(tree, 'cloud-project-member-role-2', SelectRoot)!.props.onValueChange('Viewer')
    await flushPromises()
    expect(api.getProject).toHaveBeenCalledWith('project-a')

    renderView(api, host, projectB, onProjectUpdated)
    refresh.resolve({ ...projectA, access_role: 'Viewer' })
    await flushPromises()

    expect(onProjectUpdated).not.toHaveBeenCalled()
    expect(host.trackFailed).not.toHaveBeenCalled()
  })

  it('does not write an old project mutation response into the new project', async () => {
    const api = createApi()
    const host = createHost()
    const updateA = deferred<ProjectManageProject>()
    vi.mocked(api.updateProject).mockReturnValue(updateA.promise)
    const onProjectUpdated = vi.fn()
    const projectA = project('project-a', 'private')
    const projectB = project('project-b', 'private')

    let tree = renderView(api, host, projectA, onProjectUpdated)
    findByTestId(tree, 'cloud-project-manage-visibility-public')!.props.onClick()
    await flushPromises()

    renderView(api, host, projectB, onProjectUpdated)
    tree = renderView(api, host, projectB, onProjectUpdated)
    expect(
      findByTestId(tree, 'cloud-project-manage-visibility-private')!.props.className
    ).toContain('bg-background')

    updateA.resolve(project('project-a', 'public', 2))
    await flushPromises()
    tree = renderView(api, host, projectB, onProjectUpdated)

    expect(api.updateProject).toHaveBeenCalledWith('project-a', {
      version: 1,
      visibility: 'public',
    })
    expect(onProjectUpdated).not.toHaveBeenCalled()
    expect(
      findByTestId(tree, 'cloud-project-manage-visibility-private')!.props.className
    ).toContain('bg-background')
    expect(
      findByTestId(tree, 'cloud-project-manage-visibility-public')!.props.className
    ).not.toContain('bg-background')
  })

  it('separates public role from issue security', async () => {
    const api = createApi()
    const host = createHost()
    vi.mocked(api.updateProject).mockResolvedValue(project('project-a', 'public', 2))

    let tree = renderView(api, host, project('project-a', 'private'), vi.fn())
    findByTestId(tree, 'cloud-project-manage-visibility-public')!.props.onClick()
    await flushPromises()
    tree = renderView(api, host, project('project-a', 'public', 2), vi.fn())

    expect(api.updateProject).toHaveBeenCalledWith('project-a', {
      version: 1,
      visibility: 'public',
    })
    expect(findByTestId(tree, 'cloud-project-manage-visibility-public')!.props.className).toContain(
      'bg-background'
    )
    expect(findByTestId(tree, 'cloud-project-public-access-role')).not.toBeNull()
    expect(findByTestId(tree, 'cloud-project-default-issue-security')).not.toBeNull()
  })

  it('offers the same access settings for external projects', () => {
    const api = createApi()
    const host = createHost()
    const externalProject = {
      ...project('project-a', 'public'),
      task_provider: 'github',
    }

    const tree = renderView(api, host, externalProject, vi.fn())

    expect(findByTestId(tree, 'cloud-project-default-issue-security')).not.toBeNull()
  })

  it('uses DingTalk permissions for table records', () => {
    const tree = renderView(
      createApi(),
      createHost(),
      { ...project('project-a', 'public'), task_provider: 'dingtalk_aitable' },
      vi.fn()
    )
    expect(findByTestId(tree, 'cloud-project-public-access-role')).not.toBeNull()
    expect(findByTestId(tree, 'cloud-project-default-issue-security')).toBeNull()
  })
})

it('CP08 keeps inherited roles read-only and exposes the parent source', async () => {
  resetView()
  const api = createApi()
  const host = createHost()
  const current = project('inherited-project', 'private')
  vi.mocked(api.listMembers).mockResolvedValue([
    {
      user_id: 7,
      user_name: 'Space member',
      email: null,
      role: 'Maintainer',
      direct_role: null,
      inherited_role: 'Maintainer',
      inherited_from_workspace_id: 'space-1',
    },
  ])
  renderView(api, host, current, vi.fn())
  await flushPromises()
  const tree = renderView(api, host, current, vi.fn())
  expect(findByTestId(tree, 'cloud-project-member-source-7')).toBeTruthy()
  expect(findByTestId(tree, 'cloud-project-member-role-7')).toBeNull()
  expect(findByTestId(tree, 'cloud-project-member-remove-7')).toBeNull()
  expect(api.updateMember).not.toHaveBeenCalled()
})

it('CP03 saves restricted membership with the current project version', async () => {
  resetView()
  const api = createApi()
  const host = createHost()
  const current = project('restricted-project', 'private')
  vi.mocked(api.updateProject).mockResolvedValue({
    ...current,
    membership_mode: 'restricted',
    version: current.version + 1,
  })
  const tree = renderView(api, host, current, vi.fn())
  findByTestId(tree, 'cloud-project-membership-mode', SelectRoot)!.props.onValueChange('restricted')
  await flushPromises()
  expect(api.updateProject).toHaveBeenCalledWith(current.id, {
    version: current.version,
    membership_mode: 'restricted',
  })
})

it('does not offer membership mode when the old backend omits that capability', () => {
  resetView()
  const api = createApi()
  const current = {
    ...project('legacy-project', 'private'),
    membership_mode: undefined,
  }
  const tree = renderView(api, createHost(), current, vi.fn())
  expect(findByTestId(tree, 'cloud-project-membership-mode')).toBeNull()
  expect(api.updateProject).not.toHaveBeenCalled()
})

it('keeps member responses scoped to the project where editing started', async () => {
  resetView()
  const api = createApi()
  const host = createHost()
  const delayed = deferred<ProjectManageMember>()
  const member = {
    user_id: 2,
    user_name: 'Member',
    email: null,
    role: 'Developer' as const,
  }
  vi.mocked(api.listMembers).mockImplementation(async id => [
    {
      ...member,
      capability_description: id === 'project-a' ? 'Original A' : 'Original B',
    },
  ])
  vi.mocked(api.updateMember).mockReturnValue(delayed.promise)
  const a = project('project-a', 'private')
  const b = project('project-b', 'private')
  renderView(api, host, a, vi.fn())
  await flushPromises()
  let tree = renderView(api, host, a, vi.fn())
  findByTestId(tree, 'cloud-project-member-capability-2')!.props.onBlur({
    target: { value: 'Changed A' },
  })
  renderView(api, host, b, vi.fn())
  await flushPromises()
  delayed.resolve({ ...member, capability_description: 'Changed A' })
  await flushPromises()
  tree = renderView(api, host, b, vi.fn())
  expect(findByTestId(tree, 'cloud-project-member-capability-2')!.props.defaultValue).toBe(
    'Original B'
  )
  expect(findByTestId(tree, 'cloud-project-member-capability-2')!.props.disabled).toBe(false)
})

it('retains the existing role and releases saving controls after a rejected change', async () => {
  resetView()
  const api = createApi()
  const host = createHost()
  const member = {
    user_id: 2,
    user_name: 'Member',
    email: null,
    role: 'Developer' as const,
  }
  vi.mocked(api.listMembers).mockResolvedValue([member])
  vi.mocked(api.updateMember).mockRejectedValue(new Error('Permission denied'))
  const current = project('project-a', 'private')
  renderView(api, host, current, vi.fn())
  await flushPromises()
  let tree = renderView(api, host, current, vi.fn())
  findByTestId(tree, 'cloud-project-member-role-2', SelectRoot)!.props.onValueChange('Maintainer')
  await flushPromises()
  tree = renderView(api, host, current, vi.fn())
  expect(findByTestId(tree, 'cloud-project-member-role-2', SelectRoot)!.props.value).toBe('Developer')
  expect(findByTestId(tree, 'cloud-project-member-role-2', SelectRoot)!.props.disabled).toBe(false)
  expect(host.trackFailed).toHaveBeenCalledOnce()
})

it('loads only resources needed by the selected settings section', async () => {
  const api = createApi()
  const host = createHost()
  const current = project('project-a', 'private')
  renderView(api, host, current, vi.fn(), undefined, 'agents')
  await flushPromises()
  expect(api.listItems).not.toHaveBeenCalled()
  expect(api.listMembers).not.toHaveBeenCalled()
  renderView(api, host, current, vi.fn(), undefined, 'members')
  await flushPromises()
  expect(api.listMembers).toHaveBeenCalledOnce()
  expect(api.listItems).not.toHaveBeenCalled()
  renderView(api, host, current, vi.fn(), undefined, 'overview')
  await flushPromises()
  expect(api.listItems).not.toHaveBeenCalled()
  const tree = renderView(api, host, current, vi.fn(), undefined, 'overview')
  findByTestId(tree, 'cloud-project-manage-tags')!.props.onOpenChange(true)
  renderView(api, host, current, vi.fn(), undefined, 'overview')
  await flushPromises()
  expect(api.listItems).toHaveBeenCalledOnce()
  expect(api.listMembers).toHaveBeenCalledOnce()
})

it.each(['en', 'zh-CN'] as const)(
  'uses tag-specific %s copy for non-Error failures and recovers on retry',
  async locale => {
    const api = createApi()
    const host = createHost()
    const current = project('project-a', 'private')
    host.translate = createCollaborationTranslator(locale)
    vi.mocked(api.listItems)
      .mockRejectedValueOnce({ status: 503 })
      .mockResolvedValueOnce({
        items: [{ id: 'item-1', version: 1, tags: ['task-only-tag'] }],
      })
    let tree = renderView(api, host, current, vi.fn(), undefined, 'overview')
    findByTestId(tree, 'cloud-project-manage-tags')!.props.onOpenChange(true)
    renderView(api, host, current, vi.fn(), undefined, 'overview')
    await flushPromises()
    tree = renderView(api, host, current, vi.fn(), undefined, 'overview')
    expect(
      (findByTestId(tree, 'cloud-project-manage-tags-error')!.props.children as unknown[])[0]
    ).toBe(locale === 'en' ? 'Failed to load tag catalog' : '加载标签目录失败')
    expect(findByTestId(tree, 'cloud-project-tag-task-only-tag')).toBeNull()
    findByTestId(tree, 'cloud-project-manage-tags-retry')!.props.onClick()
    renderView(api, host, current, vi.fn(), undefined, 'overview')
    await flushPromises()
    tree = renderView(api, host, current, vi.fn(), undefined, 'overview')
    expect(findByTestId(tree, 'cloud-project-tag-task-only-tag')).not.toBeNull()
    expect(findByTestId(tree, 'cloud-project-manage-tags-error')).toBeNull()
    expect(api.listItems).toHaveBeenCalledTimes(2)
    renderView(api, { ...host }, current, vi.fn(), undefined, 'overview')
    await flushPromises()
    expect(api.listItems).toHaveBeenCalledTimes(2)
  }
)

it('discards late tag discovery after switching projects and leaves the next overview metadata-only', async () => {
  const api = createApi()
  const host = createHost()
  const first = project('project-a', 'private')
  const second = project('project-b', 'private')
  let resolveTags!: (result: { items: ProjectManageItem[] }) => void
  vi.mocked(api.listItems).mockImplementationOnce(
    () =>
      new Promise(resolve => {
        resolveTags = resolve
      })
  )
  let tree = renderView(api, host, first, vi.fn(), undefined, 'overview')
  findByTestId(tree, 'cloud-project-manage-tags')!.props.onOpenChange(true)
  renderView(api, host, first, vi.fn(), undefined, 'overview')
  renderView(api, host, second, vi.fn(), undefined, 'overview')
  resolveTags({
    items: [{ id: 'item-1', version: 1, tags: ['old-task-tag'] }],
  })
  await flushPromises()
  tree = renderView(api, host, second, vi.fn(), undefined, 'overview')
  expect(findByTestId(tree, 'cloud-project-tag-old-task-tag')).toBeNull()
  expect(api.listItems).toHaveBeenCalledOnce()
})

it('isolates a member load failure and retries only the member list', async () => {
  const api = createApi()
  const host = createHost()
  const current = project('project-a', 'private')
  vi.mocked(api.listMembers)
    .mockRejectedValueOnce(new Error('Unavailable'))
    .mockResolvedValueOnce([])
  const render = () => renderView(api, host, current, vi.fn(), undefined, 'members')
  render()
  await flushPromises()
  let tree = render()
  const failure = findByTestId(tree, 'cloud-project-members-error')!
  expect((failure.props.children as Array<{ props: { children: string } }>)[0].props.children).toBe(
    '加载协作数据失败'
  )
  expect(findByTestId(tree, 'cloud-project-manage-error')).toBeNull()
  expect(findByTestId(tree, 'cloud-project-members-empty')).toBeNull()
  findByTestId(tree, 'cloud-project-members-retry')!.props.onClick()
  render()
  await flushPromises()
  tree = render()
  expect(findByTestId(tree, 'cloud-project-members-error')).toBeNull()
  expect(findByTestId(tree, 'cloud-project-members-empty')).not.toBeNull()
  expect(api.listMembers).toHaveBeenCalledTimes(2)
  expect(api.listItems).not.toHaveBeenCalled()
})

it('keeps tag creation and renaming local until IME composition finishes', () => {
  const createTag = vi.fn()
  const renameTag = vi.fn()
  const tree = ProjectTagsSection({
    host: createHost(),
    className: '',
    allTags: ['old'],
    renamingTag: 'old',
    renameValue: '新名称',
    tagComposerOpen: true,
    newTag: '新标签',
    tagBusy: false,
    setTagComposerOpen: vi.fn(),
    setNewTag: vi.fn(),
    setRenamingTag: vi.fn(),
    setRenameValue: vi.fn(),
    createTag,
    renameTag,
    deleteTag: vi.fn(),
  })
  const create = findByTestId(tree, 'cloud-project-tag-create-input')!.props.onKeyDown
  const rename = findByTestId(tree, 'cloud-project-tag-rename-input-old')!.props.onKeyDown
  for (const event of [
    { key: 'Enter', nativeEvent: { isComposing: true } },
    { key: 'Enter', nativeEvent: { keyCode: 229 } },
  ]) {
    create(event)
    rename(event)
  }
  expect(createTag).not.toHaveBeenCalled()
  expect(renameTag).not.toHaveBeenCalled()
  create({ key: 'Enter' })
  rename({ key: 'Enter' })
  expect(createTag).toHaveBeenCalledOnce()
  expect(renameTag).toHaveBeenCalledExactlyOnceWith('old')
})

it('isolates late member searches, clears an empty query and preserves IME Escape', async () => {
  vi.useFakeTimers()
  const api = createApi()
  const host = createHost()
  const current = project('project-a', 'private')
  const old = deferred<{ users: ProjectManageUser[] }>()
  const user = { id: 2, user_name: 'Current result', email: 'current@example.test' }
  vi.mocked(api.searchUsers).mockImplementation(query =>
    query === 'old' ? old.promise : Promise.resolve({ users: [user] })
  )
  try {
    let tree = renderView(api, host, current, vi.fn(), undefined, 'members')
    await flushPromises()
    tree = renderView(api, host, current, vi.fn(), undefined, 'members')
    findByTestId(tree, 'cloud-project-members-toggle', Popover)!.props.onOpenChange(true)
    tree = renderView(api, host, current, vi.fn(), undefined, 'members')
    findByTestId(tree, 'cloud-member-search')!.props.onValueChange('old')
    await act(async () => vi.advanceTimersByTimeAsync(250))
    tree = renderView(api, host, current, vi.fn(), undefined, 'members')
    findByTestId(tree, 'cloud-member-search')!.props.onValueChange('current')
    await act(async () => vi.advanceTimersByTimeAsync(250))
    await act(async () => old.resolve({ users: [{ ...user, id: 3, user_name: 'Obsolete' }] }))
    tree = renderView(api, host, current, vi.fn(), undefined, 'members')
    expect(findByTestId(tree, 'cloud-member-result-2')).toBeTruthy()
    expect(findByTestId(tree, 'cloud-member-result-3')).toBeNull()
    act(() =>
      document
        .querySelector('[data-testid="cloud-member-search"]')!
        .dispatchEvent(
          new KeyboardEvent('keydown', {
            key: 'Escape',
            isComposing: true,
            bubbles: true,
            cancelable: true,
          })
        )
    )
    expect(document.querySelector('[data-testid="cloud-project-member-picker"]')).not.toBeNull()
    findByTestId(tree, 'cloud-member-search')!.props.onValueChange(' ')
    tree = renderView(api, host, current, vi.fn(), undefined, 'members')
    expect(findByTestId(tree, 'cloud-member-result-2')).toBeNull()
    act(() =>
      document
        .querySelector('[data-testid="cloud-member-search"]')!
        .dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })
        )
    )
    expect(document.querySelector('[data-testid="cloud-project-member-picker"]')).toBeNull()
    expect(api.searchUsers).toHaveBeenCalledTimes(2)
  } finally {
    vi.useRealTimers()
  }
})

it('consumes a read-only member request once without exposing invitation controls', () => {
  const api = createApi()
  const host = createHost()
  const current = { ...project('project-a', 'private'), access_role: 'Viewer' as const }
  const onConsumed = vi.fn()
  renderView(api, host, current, vi.fn(), { requestId: 25, onConsumed }, 'members')
  const replacement = vi.fn()
  const tree = renderView(
    api,
    host,
    current,
    vi.fn(),
    { requestId: 25, onConsumed: replacement },
    'members'
  )
  expect(onConsumed).toHaveBeenCalledExactlyOnceWith(25)
  expect(replacement).not.toHaveBeenCalled()
  expect(findByTestId(tree, 'cloud-project-members-toggle')).toBeNull()
  expect(findByTestId(tree, 'cloud-member-search')).toBeNull()
  expect(api.addMember).not.toHaveBeenCalled()
})

it('does not publish an old self-role refresh when the API source changes for the same project id', async () => {
  const api = createApi()
  const nextApi = createApi()
  const host = createHost()
  const member: ProjectManageMember = {
    user_id: 2,
    user_name: 'member',
    email: null,
    role: 'Maintainer',
    direct_role: 'Maintainer',
    inherited_role: 'Developer',
  }
  vi.mocked(api.listMembers).mockResolvedValue([member])
  vi.mocked(nextApi.listMembers).mockResolvedValue([member])
  vi.mocked(api.updateMember).mockResolvedValue({
    ...member,
    role: 'Viewer',
    direct_role: 'Viewer',
  })
  const refresh = deferred<ProjectManageProject>()
  vi.mocked(api.getProject).mockReturnValue(refresh.promise)
  const current = { ...project('project-a', 'private'), current_user_id: 2 }
  const onUpdated = vi.fn()
  renderView(api, host, current, onUpdated, undefined, 'members')
  await flushPromises()
  let tree = renderView(api, host, current, onUpdated, undefined, 'members')
  findByTestId(tree, 'cloud-project-member-role-2', SelectRoot)!.props.onValueChange('Viewer')
  await flushPromises()
  expect(api.getProject).toHaveBeenCalledExactlyOnceWith('project-a')
  renderView(nextApi, host, current, onUpdated, undefined, 'members')
  await act(async () => refresh.resolve({ ...current, access_role: 'Viewer' }))
  tree = renderView(nextApi, host, current, onUpdated, undefined, 'members')
  expect(onUpdated).not.toHaveBeenCalled()
  expect(findByTestId(tree, 'cloud-project-member-role-2', SelectRoot)!.props.value).toBe('Maintainer')
})
