import { onlineSidebarWorkspaces } from '@/components/layout/desktopSidebarHelpers'
import {
  buildRuntimeSidebarDelegationGroups,
  getNonEmptyDelegationGroups,
} from '@/components/layout/runtimeSidebarDelegationTree'
import { getSidebarDeviceIndex, indexSidebarTasks } from '@/components/layout/sidebarDeviceGroups'
import {
  getRuntimeChatSidebarTaskItems,
  getRuntimeSidebarTaskItems,
  groupSidebarTasksByPin,
  isRuntimeChatWorkspace,
  isRuntimeSidebarTaskVisible,
} from '@/components/layout/runtimeTaskSidebarHelpers'
import type { RuntimeWorkListResponse } from '@/types/api'
import {
  getRuntimeWorkbenchPaneKeys,
  resolveRuntimeWorkbenchPane,
} from '@/components/layout/workbenchPaneIdentity'
import {
  findRuntimeProjectWorkByUiId,
  findRuntimeTaskWorkspaceProject,
  resolveRuntimeTaskWorkspacePath,
} from '@wegent/chat-core/runtime-task-lookup'
import { beforeEach, describe, expect, test, vi } from 'vitest'
import {
  buildRuntimeTaskTitle,
  findProjectDeviceWorkspace,
  findRuntimeTask,
  findRuntimeTaskProjectWork,
  findRuntimeTaskForPinRequest,
  getDefaultProjectDeviceWorkspaceId,
  getRuntimeTaskThreadId,
  hydrateRuntimeTaskAddress,
  MAX_RUNTIME_TASK_TITLE_LENGTH,
  projectTaskAddresses,
  projectSidebarPin,
  hasSidebarPinTarget,
  readSidebarPins,
  readLastProjectId,
  removeRuntimeTasks,
  resolveComposerProjectPluginNames,
  truncateRuntimeTaskTitle,
  updateRuntimeWorkTask,
  updateRuntimeWorkTaskPinned,
  updateRuntimeWorkTaskTitle,
  writeLastProjectId,
} from './workbenchRuntimeHelpers'

describe('workbenchRuntimeHelpers', () => {
  beforeEach(() => {
    localStorage.clear()
  })

  test('preserves a non-null runtime list when an update has no matching task', () => {
    const runtimeWork: RuntimeWorkListResponse = { projects: [], chats: [], totalTasks: 0 }
    const updated: RuntimeWorkListResponse = updateRuntimeWorkTask(
      runtimeWork,
      { deviceId: 'device-1', taskId: 'missing' },
      { supervisor: null }
    )

    expect(updated).toBe(runtimeWork)
  })

  test.each(['project-device', 'chat-host'])(
    'keeps unrelated task-list branches stable when updating %s',
    deviceId => {
      const workspace = (id: string) => ({
        deviceId: id,
        workspacePath: `/workspace/${id}`,
        available: true,
        tasks: [{ taskId: 'task', threadId: 'thread', title: 'Original', runtime: 'codex' }],
      })
      const runtimeWork: RuntimeWorkListResponse = {
        projects: ['project-device', 'other-device'].map(id => ({
          project: { key: id, name: id },
          deviceWorkspaces: [workspace(id)],
          totalTasks: 1,
        })),
        chats: [{ ...workspace('chat-device'), remoteHostId: 'chat-host' }],
        totalTasks: 3,
      }

      const updated = updateRuntimeWorkTask(
        runtimeWork,
        { deviceId, taskId: 'task' },
        { title: 'Updated' }
      )

      const projectChanged = deviceId === 'project-device'
      expect(updated.projects[0].deviceWorkspaces[0].tasks[0].title).toBe(
        projectChanged ? 'Updated' : 'Original'
      )
      expect(updated.chats[0].tasks[0].title).toBe(projectChanged ? 'Original' : 'Updated')
      expect(updated.projects[1]).toBe(runtimeWork.projects[1])
      if (projectChanged) expect(updated.chats).toBe(runtimeWork.chats)
      else expect(updated.projects).toBe(runtimeWork.projects)
      expect(runtimeWork.projects[0].deviceWorkspaces[0].tasks[0].title).toBe('Original')
      expect(runtimeWork.chats[0].tasks[0].title).toBe('Original')

      const request = { deviceId, threadId: 'thread', pinned: true }
      const pinned = updateRuntimeWorkTaskPinned(updated, request)!
      expect(findRuntimeTaskForPinRequest(pinned, request)?.pinned).toBe(true)
      expect(pinned.projects[1]).toBe(updated.projects[1])
      if (projectChanged) expect(pinned.chats).toBe(updated.chats)
      else expect(pinned.projects).toBe(updated.projects)
      expect(updateRuntimeWorkTaskPinned(pinned, { ...request, threadId: 'missing' })).toBe(pinned)
    }
  )

  test('updates every matching inventory entry through an alias without rereading other task identities', () => {
    const otherTaskId = vi.fn(() => 'shared')
    const otherProjectId = vi.fn(() => 19)
    const workspace = (deviceId: string, remoteHostId?: string) => ({
      deviceId,
      remoteHostId,
      workspacePath: `/workspace/${deviceId}`,
      available: true,
      tasks: [{ taskId: 'shared', title: 'Original', runtime: 'acp' }],
    })
    const chat = workspace('local', 'local-alias')
    const project = {
      project: { key: 'project', name: 'Project', id: 17 },
      deviceWorkspaces: [workspace('local', 'local-alias')],
    }
    const otherProject = {
      project: {
        key: 'other',
        name: 'Other',
        get id() {
          return otherProjectId()
        },
      },
      deviceWorkspaces: [
        {
          ...workspace('other'),
          tasks: [
            {
              title: 'Other device',
              runtime: 'acp',
              get taskId() {
                return otherTaskId()
              },
            },
          ],
        },
      ],
    }
    const inventory: RuntimeWorkListResponse = {
      projects: [project, otherProject],
      chats: [chat],
      totalTasks: 3,
    }
    const address = { deviceId: 'local-alias', taskId: 'shared' }

    expect(findRuntimeTask(inventory, address)).toBe(chat.tasks[0])
    const keys = getRuntimeWorkbenchPaneKeys(inventory)
    expect(keys).toEqual(['runtime:local:shared', 'runtime:other:shared'])
    expect(otherProjectId).toHaveBeenCalled()
    otherProjectId.mockClear()
    expect(findRuntimeTaskProjectWork(inventory, address)).toBe(project)
    expect(findRuntimeTaskWorkspaceProject(inventory, address)).toBeNull()
    expect(findRuntimeProjectWorkByUiId(inventory, 17)).toBe(project)
    expect(findRuntimeProjectWorkByUiId(inventory, 19)).toBe(otherProject)
    expect(findRuntimeProjectWorkByUiId(inventory, 21)).toBeNull()
    expect(otherProjectId).not.toHaveBeenCalled()
    otherTaskId.mockClear()
    expect(resolveRuntimeTaskWorkspacePath(inventory, address)).toBeNull()
    expect(resolveRuntimeTaskWorkspacePath(inventory, { ...address, deviceId: 'other' })).toBe(
      '/workspace/other'
    )
    expect(
      resolveRuntimeTaskWorkspacePath(inventory, { ...address, workspacePath: '/explicit' })
    ).toBe('/explicit')

    const updated = updateRuntimeWorkTask(inventory, address, {
      title: 'Accepted',
      threadId: 'accepted-thread',
    })
    expect(getRuntimeWorkbenchPaneKeys(updated)).toBe(keys)
    const pane = resolveRuntimeWorkbenchPane(updated, 'runtime:local:shared')
    expect(pane?.currentRuntimeTask?.threadId).toBe('accepted-thread')
    expect(pane?.currentProject?.name).toBe('Project')
    expect(
      resolveRuntimeWorkbenchPane(inventory, 'runtime:local:shared')?.currentRuntimeTask?.threadId
    ).toBeUndefined()
    expect(findRuntimeTask(updated, address)?.title).toBe('Accepted')
    expect(findRuntimeTaskProjectWork(updated, address)?.deviceWorkspaces[0].tasks[0].title).toBe(
      'Accepted'
    )
    expect(updated.projects[1]).toBe(otherProject)
    expect(findRuntimeProjectWorkByUiId(updated, 17)).toBe(updated.projects[0])
    expect(findRuntimeProjectWorkByUiId(updated, 19)).toBe(otherProject)
    expect(otherProjectId).not.toHaveBeenCalled()
    expect(findRuntimeTask(inventory, address)?.title).toBe('Original')
    expect(otherTaskId).not.toHaveBeenCalled()

    const reidentified = updateRuntimeWorkTask(updated, address, { taskId: 'new-id' })
    expect(getRuntimeWorkbenchPaneKeys(reidentified)).toEqual([
      'runtime:local:new-id',
      'runtime:other:shared',
    ])
    expect(findRuntimeTask(reidentified, address)).toBeNull()
    expect(resolveRuntimeTaskWorkspacePath(reidentified, address)).toBe('/workspace/other')
    expect(findRuntimeTask(reidentified, { ...address, taskId: 'new-id' })?.title).toBe('Accepted')

    const second = {
      ...otherProject,
      deviceWorkspaces: [{ ...workspace('local'), workspacePath: '/worktree' }],
    }
    const shared = { ...inventory, projects: [project, second] }
    const source = { deviceId: 'local', taskId: 'shared' }
    expect(findRuntimeTaskWorkspaceProject(shared, source)).toBe(project)
    expect(findRuntimeTaskWorkspaceProject(shared, { ...source, workspacePath: '/worktree' })).toBe(
      second
    )
  })

  test.each([null])('does not create a runtime list from %s', runtimeWork => {
    expect(
      updateRuntimeWorkTask(runtimeWork, { deviceId: 'device-1', taskId: 'missing' }, {})
    ).toBeNull()
  })

  test('builds readable titles from structured plugin mentions', () => {
    expect(buildRuntimeTaskTitle('[$linear](/tmp/linear/SKILL.md) ')).toBe('$linear')
    expect(buildRuntimeTaskTitle('Use [$calendar](app://calendar) today')).toBe(
      'Use $calendar today'
    )
    expect(buildRuntimeTaskTitle('Ask [@sample](plugin://sample@local) to help')).toBe(
      'Ask @sample to help'
    )
  })

  test('limits runtime task titles for compact display and terminal context', () => {
    const title = 'a'.repeat(MAX_RUNTIME_TASK_TITLE_LENGTH + 1)

    expect(truncateRuntimeTaskTitle(title)).toBe(
      `${'a'.repeat(MAX_RUNTIME_TASK_TITLE_LENGTH - 1)}…`
    )
    expect(buildRuntimeTaskTitle(title)).toBe(`${'a'.repeat(MAX_RUNTIME_TASK_TITLE_LENGTH - 1)}…`)
  })

  test('carries runtime handles into project task addresses', () => {
    const runtimeWork: RuntimeWorkListResponse = {
      projects: [
        {
          project: { key: 'legacy:7', id: 7, name: 'Wegent' },
          totalTasks: 1,
          deviceWorkspaces: [
            {
              id: 22,
              projectId: 7,
              deviceId: 'device-1',
              deviceName: 'Project Device',
              deviceStatus: 'online',
              workspacePath: '/workspace/project-alpha',
              mapped: true,
              available: true,
              tasks: [
                {
                  taskId: 'local-visible-task',
                  threadId: 'direct-thread-id',
                  workspacePath: '/workspace/project-alpha',
                  title: 'Fix guidance',
                  runtime: 'codex',
                  runtimeHandle: {
                    threadId: '019ee7f6-456a-78a1-96b1-66451afc310e',
                  },
                },
              ],
            },
          ],
        },
      ],
      chats: [],
      totalTasks: 1,
    }

    expect(projectTaskAddresses(runtimeWork, ['legacy:7'])).toEqual([
      {
        deviceId: 'device-1',
        workspacePath: '/workspace/project-alpha',
        taskId: 'local-visible-task',
        threadId: 'direct-thread-id',
        runtimeHandle: {
          threadId: '019ee7f6-456a-78a1-96b1-66451afc310e',
        },
      },
    ])
  })

  test('keeps an existing task pinned to its captured project plugins', () => {
    const runtimeWork: RuntimeWorkListResponse = {
      projects: [
        {
          project: {
            id: 7,
            key: 'local:/workspace/project',
            name: 'Project',
            source: 'local_project',
            aiSettings: {
              plugins: [
                {
                  id: 'current-plugin@team-market',
                  pluginName: 'current-plugin',
                  marketplaceId: 'team-market',
                  displayName: 'Current Plugin',
                },
              ],
            },
          },
          deviceWorkspaces: [
            {
              deviceId: 'local-device',
              available: true,
              mapped: true,
              workspacePath: '/workspace/project',
              tasks: [
                {
                  taskId: 'existing-task',
                  workspacePath: '/workspace/project',
                  title: 'Existing conversation',
                  runtime: 'codex',
                  projectPluginIds: ['captured-plugin@personal'],
                },
              ],
            },
          ],
        },
      ],
      chats: [],
      totalTasks: 1,
    }

    expect(
      resolveComposerProjectPluginNames(runtimeWork, 7, {
        deviceId: 'local-device',
        taskId: 'existing-task',
        workspacePath: '/workspace/project',
      })
    ).toEqual(['captured-plugin'])
  })

  test('hydrates inherited worktree details through the remote host identity', () => {
    const runtimeWork: RuntimeWorkListResponse = {
      projects: [
        {
          project: { key: 'local:/workspace/project', name: 'Project' },
          deviceWorkspaces: [
            {
              deviceId: 'local-device',
              remoteHostId: 'device-1',
              available: true,
              workspacePath: '/workspace/worktrees/login',
              workspaceKind: 'worktree',
              worktreeId: 'login',
              tasks: [
                {
                  taskId: 'development-task',
                  threadId: 'development-thread',
                  workspacePath: '/workspace/worktrees/login',
                  title: 'Develop login',
                  runtime: 'codex',
                  runtimeHandle: { threadId: 'development-thread' },
                },
              ],
            },
          ],
        },
      ],
      chats: [],
      totalTasks: 1,
    }

    expect(
      hydrateRuntimeTaskAddress(runtimeWork, {
        deviceId: 'device-1',
        taskId: 'development-task',
      })
    ).toMatchObject({
      workspacePath: '/workspace/worktrees/login',
      threadId: 'development-thread',
      runtimeHandle: { threadId: 'development-thread' },
    })
  })

  test('projects pin changes on the existing queue order without modifying older rows', () => {
    const task = (i: number) => ({
      taskId: 't' + i,
      threadId: 't' + i,
      runtime: 'codex',
      title: 'Task',
      updatedAt: '2025-01-01T00:00:00Z',
      pinned: i === 0 || i === 4,
    })
    const ws = {
      workspaceKind: 'chat' as const,
      deviceId: 'device',
      workspacePath: '/chat',
      available: true,
      tasks: Array.from({ length: 6 }, (_, i) => task(i)),
    }
    const nonChat = { ...ws, workspaceKind: undefined, workspacePath: '/project', tasks: [task(6)] }
    const work: RuntimeWorkListResponse = { projects: [], chats: [ws, nonChat], totalTasks: 7 }
    const original = getRuntimeChatSidebarTaskItems(work.chats)
    expect(original).toHaveLength(6)
    const request = { deviceId: 'device', threadId: 't6', pinned: true }
    expect(
      hasSidebarPinTarget(
        work,
        request,
        (workspace, row, chat) =>
          (!chat || isRuntimeChatWorkspace(workspace)) && isRuntimeSidebarTaskVisible(row)
      )
    ).toBe(false)
    let current = work
    for (const [id, pinned] of [
      [1, true],
      [2, true],
      [1, false],
      [0, false],
      [0, true],
      [1, true],
      [5, true],
      [2, false],
      [6, true],
    ] as const) {
      current = updateRuntimeWorkTaskPinned(current, { ...request, threadId: 't' + id, pinned })!
      const items = getRuntimeChatSidebarTaskItems(current.chats)
      const { pinnedItems, unpinnedItems } = groupSidebarTasksByPin(items)
      const reference = getRuntimeChatSidebarTaskItems(
        current.chats.map(w => ({ ...w, tasks: w.tasks.slice() }))
      )
      expect(items.map(x => x.task)).toEqual(reference.map(x => x.task))
      expect(pinnedItems).toEqual(items.filter(x => x.task.pinned))
      expect(unpinnedItems.slice()).toEqual(items.filter(x => !x.task.pinned))
      for (const row of [...pinnedItems, ...unpinnedItems]) {
        expect(row.workspace).toBe(current.chats[0])
        expect(items).toContain(row)
      }
      expect(getRuntimeSidebarTaskItems(current.chats)).toHaveLength(7)
    }
    expect(groupSidebarTasksByPin(original).pinnedItems.map(row => row.task.taskId)).toEqual([
      't0',
      't4',
    ])
  })

  test('keeps hidden devices out of the chat and delegation lists through repeated pins', () => {
    const task = (id: string) => ({ taskId: id, threadId: id, runtime: 'codex', title: id })
    const ws = {
      workspaceKind: 'chat' as const,
      deviceId: 'example',
      workspacePath: '/chat',
      available: true,
      tasks: [task('a'), task('b'), task('c')],
    }
    const offline = {
      ...ws,
      deviceId: 'offline',
      deviceStatus: 'offline' as const,
      tasks: [task('hidden')],
    }
    let work: RuntimeWorkListResponse = { projects: [], chats: [offline, ws], totalTasks: 4 }
    const devices: never[] = []
    for (const pinned of [true, false, true, false]) {
      work = updateRuntimeWorkTaskPinned(work, { deviceId: 'example', threadId: 'b', pinned })!
      const visible = onlineSidebarWorkspaces(work.chats, devices)
      const { unpinnedItems } = groupSidebarTasksByPin(getRuntimeChatSidebarTaskItems(visible))
      const groups = buildRuntimeSidebarDelegationGroups(unpinnedItems, devices, 'chats')
      expect(getNonEmptyDelegationGroups(groups)).toEqual([])
      const index = indexSidebarTasks(groups, getSidebarDeviceIndex(devices), false)
      expect(Array.from(index.keys())).toEqual(['example'])
      const group = index.get('example')!
      expect(group.after).toBeNull()
      expect(group.items.map(row => row.parent.task.taskId)).toEqual(
        pinned ? ['a', 'c'] : ['a', 'b', 'c']
      )
      expect(group.items[0]).toBe(groups[0])
    }
  })

  test('keeps sidebar pins scoped to the owner and retains earlier snapshots across a handoff', () => {
    const task = { taskId: 'task', threadId: 't', runtime: 'codex', title: 'Task' }
    const workspace = {
      deviceId: 'device',
      remoteHostId: 'host',
      workspacePath: '/project',
      available: true,
      tasks: [task, { ...task, taskId: 'alias' }],
    }
    const work: RuntimeWorkListResponse = {
      projects: [
        {
          project: { key: 'project', name: 'Project', stateDeviceId: 'owner' },
          deviceWorkspaces: [workspace],
          totalTasks: 2,
        },
      ],
      chats: [{ ...workspace, tasks: [{ ...task, pinned: true }] }],
      totalTasks: 3,
    }
    Object.freeze(workspace.tasks)
    const owner = { deviceId: 'owner', threadId: 't' }
    const host = { ...owner, deviceId: 'host' }
    const device = { ...owner, deviceId: 'device' }
    const requests = new Map([
      ['owner', owner],
      ['host', host],
      ['device', device],
    ])
    expect(readSidebarPins(work, requests)).toEqual(
      new Map([
        ['owner', false],
        ['device', true],
      ])
    )
    expect(projectSidebarPin(work, host, true)).toBe(work)
    const first = projectSidebarPin(work, owner, true)
    expect(first.chats).toBe(work.chats)
    expect(projectSidebarPin(first, owner, true)).toBe(first)
    const second = updateRuntimeWorkTask(
      first,
      { deviceId: 'device', taskId: 'alias' },
      { threadId: 'next' }
    )
    const third = projectSidebarPin(second, owner, false)
    const last = projectSidebarPin(third, { ...owner, threadId: 'next' }, true)
    const rows = (snapshot: RuntimeWorkListResponse) =>
      snapshot.projects[0].deviceWorkspaces[0].tasks
    expect(rows(last).map(row => row.pinned)).toEqual([false, true])
    expect(Array.from(rows(first), row => row.pinned)).toEqual([true, true])
    expect(rows(work)[0].pinned).toBeUndefined()
    expect(JSON.parse(JSON.stringify(first))).toEqual(first)
    expect(Reflect.set(rows(first), 0, task)).toBe(false)
    expect(Reflect.deleteProperty(rows(first), '0')).toBe(false)
    expect(readSidebarPins(last, requests).get('owner')).toBe(false)
    expect(readSidebarPins(first, requests).get('owner')).toBe(true)
  })

  test('updates a project task pin through the project state device identity', () => {
    const otherThread = vi.fn(() => 'other-thread')
    const runtimeWork: RuntimeWorkListResponse = {
      projects: [
        {
          project: {
            key: 'local:/workspace/project',
            name: 'Project',
            stateDeviceId: 'state-device',
          },
          deviceWorkspaces: [
            {
              deviceId: 'runtime-device',
              available: true,
              workspacePath: '/workspace/project',
              tasks: [
                {
                  taskId: 'task-1',
                  threadId: 'thread-1',
                  workspacePath: '/workspace/project',
                  title: 'Pinned automation target',
                  runtime: 'codex',
                  pinned: false,
                  pinnedOrder: 4,
                },
                {
                  taskId: 'task-2',
                  get threadId() {
                    return otherThread()
                  },
                  workspacePath: '/workspace/project',
                  title: 'Other task',
                  runtime: 'codex',
                },
              ],
            },
          ],
        },
      ],
      chats: [],
      totalTasks: 2,
    }
    const request = {
      deviceId: 'state-device',
      threadId: 'thread-1',
      pinned: true,
    }

    expect(findRuntimeTaskForPinRequest(runtimeWork, request)?.taskId).toBe('task-1')
    const pinned = updateRuntimeWorkTaskPinned(runtimeWork, request)!
    expect(pinned.projects[0].deviceWorkspaces[0].tasks[0].pinned).toBe(true)
    expect(runtimeWork.projects[0].deviceWorkspaces[0].tasks[0].pinned).toBe(false)
    const unpinned = updateRuntimeWorkTaskPinned(pinned, { ...request, pinned: false })!
    const restored = updateRuntimeWorkTaskPinned(unpinned, request, 4)!
    expect(findRuntimeTaskForPinRequest(restored, request)?.pinnedOrder).toBe(4)
    expect(otherThread).toHaveBeenCalledTimes(1)

    const address = { deviceId: 'runtime-device', taskId: 'task-1' }
    const changed = updateRuntimeWorkTask(restored, address, { threadId: 'replacement' })
    expect(findRuntimeTaskForPinRequest(changed, request)).toBeNull()
    expect(
      findRuntimeTaskForPinRequest(changed, { ...request, threadId: 'replacement' })?.taskId
    ).toBe('task-1')
    expect(findRuntimeTaskForPinRequest(restored, request)?.pinnedOrder).toBe(4)
    expect(findRuntimeTask(changed, address)?.pinnedOrder).toBeUndefined()
    const returned = updateRuntimeWorkTask(changed, address, {
      threadId: request.threadId,
      activeSegmentId: 'first',
      sidebarOrder: 3,
      pinned: true,
      pinnedOrder: 2,
    })
    expect(findRuntimeTask(returned, address)).toMatchObject({ sidebarOrder: 3, pinnedOrder: 2 })
    const switched = updateRuntimeWorkTask(returned, address, { threadId: 'replacement' })
    expect(findRuntimeTask(switched, address)?.sidebarOrder).toBeUndefined()
    expect(findRuntimeTask(switched, address)?.pinnedOrder).toBeUndefined()
    const segment = updateRuntimeWorkTask(returned, address, { activeSegmentId: 'next' })
    expect(findRuntimeTask(segment, address)?.sidebarOrder).toBeUndefined()
    expect(otherThread).toHaveBeenCalledTimes(1)
  })

  test('uses a persisted Codex task id as the pin thread fallback', () => {
    expect(
      getRuntimeTaskThreadId({
        taskId: 'persisted-thread',
        title: 'Legacy Codex task',
        runtime: 'codex',
      })
    ).toBe('persisted-thread')
    expect(
      getRuntimeTaskThreadId({
        taskId: 'optimistic-task',
        title: 'Pending Codex task',
        runtime: 'codex',
        optimistic: true,
      })
    ).toBeNull()
  })

  test('removes an archived device task even when its workspace path was normalized', () => {
    const runtimeWork: RuntimeWorkListResponse = {
      projects: [],
      chats: [
        {
          deviceId: 'device-1',
          workspacePath: '/home/user/Documents/Codex/task',
          available: true,
          tasks: [
            {
              taskId: 'standalone-chat',
              workspacePath: '/home/user/Documents/Codex/task',
              title: 'Standalone chat',
              runtime: 'codex',
            },
          ],
        },
      ],
      totalTasks: 1,
    }

    expect(
      removeRuntimeTasks(runtimeWork, [
        {
          deviceId: 'device-1',
          taskId: 'standalone-chat',
          workspacePath: '/workspace/repository',
        },
      ]).totalTasks
    ).toBe(0)
  })

  test('updates a runtime task title through its remote host identity', () => {
    const runtimeWork: RuntimeWorkListResponse = {
      projects: [],
      chats: [
        {
          deviceId: 'local-device',
          remoteHostId: 'device-1',
          workspacePath: '/workspace/project-alpha',
          available: true,
          tasks: [
            {
              taskId: 'runtime-a',
              workspacePath: '/workspace/project-alpha',
              title: '解决冲突',
              runtime: 'codex',
            },
            {
              taskId: 'runtime-b',
              workspacePath: '/workspace/project-alpha',
              title: '未修改',
              runtime: 'codex',
            },
          ],
        },
      ],
      totalTasks: 2,
    }

    const updated = updateRuntimeWorkTaskTitle(
      runtimeWork,
      { deviceId: 'device-1', taskId: 'runtime-a' },
      '解决分支冲突'
    )

    expect(updated?.chats[0]?.tasks.map(task => task.title)).toEqual(['解决分支冲突', '未修改'])
  })

  test('stores the last project per backend and owner and ignores invalid values', () => {
    const owner = JSON.stringify(['https://first.example/api', 7])
    const otherBackend = JSON.stringify(['https://second.example/api', 7])
    const otherUser = JSON.stringify(['https://first.example/api', 8])
    writeLastProjectId(owner, 42)

    expect(readLastProjectId(owner)).toBe(42)
    expect(readLastProjectId(otherBackend)).toBeUndefined()
    expect(readLastProjectId(otherUser)).toBeUndefined()

    writeLastProjectId(owner, null)
    expect(readLastProjectId(owner)).toBeNull()

    localStorage.setItem(`wework.lastProjectId.${owner}`, 'not-a-project')
    expect(readLastProjectId(owner)).toBeUndefined()
  })

  test('keeps multi-location non-local projects explicit', () => {
    const runtimeWork: RuntimeWorkListResponse = {
      projects: [
        {
          project: { id: 7, key: 'remote-product', name: 'Product', source: 'remote_project' },
          deviceWorkspaces: ['/workspace/web', '/workspace/api'].map((workspacePath, index) => ({
            id: 11 + index,
            deviceId: `device-${index + 1}`,
            workspacePath,
            available: true,
            tasks: [],
          })),
        },
      ],
      chats: [],
      totalTasks: 0,
    }

    expect(getDefaultProjectDeviceWorkspaceId(runtimeWork, 7)).toBeNull()
    expect(findProjectDeviceWorkspace(runtimeWork, 7, null)).toBeNull()
  })
})
