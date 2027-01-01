// @vitest-environment node

import { describe, expect, test } from 'vitest'
import type {
  DeviceInfo,
  RuntimeProjectWork,
  RuntimeTaskSummary,
  RuntimeWorkListResponse,
} from '@/types/api'
import { buildRuntimeRemoteProjectStateId } from '@/lib/runtime-project-identity'
import { mergeRuntimeWorkLists } from './runtimeWorkMerge'

const device: DeviceInfo = {
  id: 1,
  device_id: 'executor',
  socket_device_id: 'relay',
  runtime_instance_id: 'runtime',
  name: 'Remote executor',
  status: 'online',
  device_type: 'remote',
  is_default: false,
}
const context = { devices: [device] }
const list = (...projects: RuntimeProjectWork[]): RuntimeWorkListResponse => ({
  projects,
  chats: [],
  totalTasks: 0,
})
function project(key = 'project-a', deviceId = 'executor'): RuntimeProjectWork {
  return {
    project: {
      id: key === 'project-a' ? 1 : 2,
      key,
      name: key,
      source: 'local_project',
      stateDeviceId: deviceId,
    },
    deviceWorkspaces: [
      {
        deviceId,
        workspacePath: '/srv/work',
        workspaceKind: 'worktree',
        workspaceSource: 'local',
        mapped: true,
        available: true,
        tasks: [],
      },
    ],
  }
}
function pinnedTask(pinned: boolean): RuntimeTaskSummary {
  return {
    taskId: 'task-pinned',
    title: 'Pinned task',
    runtime: 'codex',
    workspacePath: '/srv/work',
    updatedAt: 1_794_475_800_000,
    pinned,
    ...(pinned ? { pinnedOrder: 0 } : {}),
  }
}
function reference(key: string | null = 'project-a'): RuntimeProjectWork {
  const stateKey = key ? buildRuntimeRemoteProjectStateId('relay', key) : 'external-sidebar-entry'
  return {
    project: {
      id: 10,
      key: stateKey,
      sidebarStateKey: stateKey,
      name: 'Saved label',
      source: 'remote_project',
      kind: 'remote',
      stateDeviceId: 'viewer',
      pinned: true,
      pinnedOrder: 0,
      sidebarOrder: 3,
    },
    deviceWorkspaces: [
      {
        deviceId: 'relay',
        remoteHostId: 'relay',
        workspacePath: '/srv/work',
        workspaceKind: 'workspace',
        workspaceSource: 'remote',
        mapped: true,
        available: false,
        tasks: [],
      },
    ],
  }
}

describe('runtime project identity', () => {
  test.each([true, false])('keeps the primary pin state %s when snapshots tie', primaryPinned => {
    const primary = project()
    const secondary = project()
    primary.deviceWorkspaces[0].tasks = [pinnedTask(primaryPinned)]
    secondary.deviceWorkspaces[0].tasks = [pinnedTask(!primaryPinned)]

    const merged = mergeRuntimeWorkLists(list(primary), list(secondary), context)
    const task = merged.projects[0].deviceWorkspaces[0].tasks[0]

    expect(task).toMatchObject({ taskId: 'task-pinned', pinned: primaryPinned })
    expect(task.pinnedOrder).toBe(primaryPinned ? 0 : undefined)
  })

  test('keeps the winning handoff free of the previous thread’s pin', () => {
    const primary = project()
    const secondary = project()
    primary.deviceWorkspaces[0].tasks = [
      { ...pinnedTask(true), activeSegmentId: 'first', threadId: 'old', snapshotRevision: '1' },
    ]
    secondary.deviceWorkspaces[0].tasks = [
      {
        ...pinnedTask(false),
        activeSegmentId: 'second',
        handoffCount: 1,
        threadId: 'new',
        snapshotRevision: '2',
      },
    ]

    const merged = mergeRuntimeWorkLists(list(primary), list(secondary), context)
    const task = merged.projects[0].deviceWorkspaces[0].tasks[0]
    expect(task).toMatchObject({ threadId: 'new', pinned: false })
    expect(task.pinnedOrder).toBeUndefined()
  })

  test('keeps a confirmed pin order while the primary snapshot is optimistic', () => {
    const primary = project()
    const secondary = project()
    primary.deviceWorkspaces[0].tasks = [{ ...pinnedTask(true), pinnedOrder: undefined }]
    secondary.deviceWorkspaces[0].tasks = [pinnedTask(true)]

    const merged = mergeRuntimeWorkLists(list(primary), list(secondary), context)
    const task = merged.projects[0].deviceWorkspaces[0].tasks[0]

    expect(task).toMatchObject({ taskId: 'task-pinned', pinned: true, pinnedOrder: 0 })
  })

  test('keeps the primary pin state when a duplicate task changes workspace kind', () => {
    const primary = project()
    primary.deviceWorkspaces[0].tasks = [pinnedTask(true)]
    const secondary: RuntimeWorkListResponse = {
      projects: [],
      chats: [
        {
          deviceId: device.device_id,
          workspacePath: '/srv/chat',
          workspaceKind: 'chat',
          available: true,
          tasks: [{ ...pinnedTask(false), workspacePath: '/srv/chat' }],
        },
      ],
      totalTasks: 1,
    }

    const merged = mergeRuntimeWorkLists(list(primary), secondary, context)
    const tasks = [
      ...merged.projects.flatMap(work => work.deviceWorkspaces.flatMap(item => item.tasks)),
      ...merged.chats.flatMap(item => item.tasks),
    ]

    expect(tasks).toEqual([
      expect.objectContaining({ taskId: 'task-pinned', pinned: true, pinnedOrder: 0 }),
    ])
  })

  test.each([true, false])(
    'joins a sidebar reference in either input order (reference first: %s)',
    referenceFirst => {
      const bookmark = reference(null)
      const native = project()
      native.deviceWorkspaces[0].tasks = [
        { taskId: 'task', title: 'Task', runtime: 'codex', workspacePath: '/srv/work' },
      ]
      const inputs = referenceFirst
        ? [list(bookmark), list(native)]
        : [list(native), list(bookmark)]
      const merged = mergeRuntimeWorkLists(inputs[0], inputs[1], context)
      expect(merged.projects).toHaveLength(1)
      expect(merged.projects[0].project).toMatchObject({
        id: 10,
        key: 'project-a',
        name: 'Saved label',
        stateDeviceId: 'viewer',
        sidebarStateKey: bookmark.project.key,
        pinned: true,
        sidebarOrder: 3,
      })
      expect(merged.projects[0].deviceWorkspaces).toEqual([
        expect.objectContaining({
          deviceId: 'executor',
          remoteHostId: 'relay',
          workspaceKind: 'worktree',
          available: true,
          tasks: [expect.objectContaining({ taskId: 'task' })],
        }),
      ])
      expect(merged.totalTasks).toBe(1)
      expect(mergeRuntimeWorkLists(merged, list(native), context)).toEqual(merged)
    }
  )

  test('preserves different named projects sharing a directory and colliding UI ids', () => {
    const first = project('project-a')
    const second = project('project-b')
    second.project.id = first.project.id
    const merged = mergeRuntimeWorkLists(list(first), list(second), context)
    expect(merged.projects.map(work => work.project.key)).toEqual(['project-a', 'project-b'])
  })

  test.each(['project-a', 'executor:/srv/work', null])(
    'retains the native owner and key when merging a backend workspace and its sidebar entry (%s)',
    referenceKey => {
      const backend = project()
      backend.project = {
        key: 'executor:/srv/work',
        name: 'Cloud project',
        ownerProjectKey: 'project-a',
      }
      const bookmark = reference(referenceKey)
      bookmark.project.ownerDeviceId = 'stale-executor'
      const merged = mergeRuntimeWorkLists(list(bookmark), list(backend), context)
      expect(merged.projects).toHaveLength(1)
      expect(merged.projects[0].project).toMatchObject({
        ownerDeviceId: 'executor',
        ownerProjectKey: 'project-a',
      })
    }
  )

  test('resolves an explicit target key when several projects share its path', () => {
    const merged = mergeRuntimeWorkLists(
      list(reference('project-b')),
      list(project(), project('project-b')),
      context
    )
    expect(merged.projects).toHaveLength(2)
    const linked = merged.projects.find(work => work.project.key === 'project-b')!
    expect(linked.project).toMatchObject({
      name: 'Saved label',
      pinned: true,
      sidebarStateKey: reference('project-b').project.key,
    })
    expect(merged.projects.find(work => work.project.key === 'project-a')?.project.source).toBe(
      'local_project'
    )
  })

  test('does not guess the target of an ambiguous external directory reference', () => {
    const merged = mergeRuntimeWorkLists(
      list(reference(null)),
      list(project(), project('project-b')),
      context
    )
    expect(merged.projects).toHaveLength(3)
    expect(
      merged.projects.find(work => work.project.source === 'remote_project')?.project.key
    ).toBe('external-sidebar-entry')
  })

  test('does not attach a missing explicit target to another project at the same path', () => {
    const merged = mergeRuntimeWorkLists(
      list(reference('deleted-project')),
      list(project()),
      context
    )
    expect(merged.projects).toHaveLength(2)
  })

  test('matches an explicit project reference after its directory changes', () => {
    const native = project()
    native.deviceWorkspaces[0].workspacePath = '/srv/moved'
    const merged = mergeRuntimeWorkLists(list(reference()), list(native), context)
    expect(merged.projects).toHaveLength(1)
    expect(merged.projects[0].deviceWorkspaces[0].workspacePath).toBe('/srv/moved')
  })

  test('keeps saved positions and resolves missing or tied positions across reversed snapshots', () => {
    const entries = ['z', 'b', 'a', 'y', 'x'].map(key => project(key))
    entries[0].project.sidebarOrder = 0
    entries[1].project.sidebarOrder = entries[2].project.sidebarOrder = 1
    const keys = (items: RuntimeProjectWork[]) =>
      mergeRuntimeWorkLists(list(...items), list(), context).projects.map(work => work.project.key)
    const order = keys(entries)
    expect(order[0]).toBe('z')
    expect(order.slice(1, 3).sort()).toEqual(['a', 'b'])
    expect(order.slice(3).sort()).toEqual(['x', 'y'])
    expect(keys([...entries].reverse())).toEqual(order)
  })

  test.each(['project-a', null])('keeps tied positions when a reference resolves (%s)', key => {
    const saved = reference(key)
    saved.project.pinned = false
    const sibling = project('project-b')
    sibling.project.sidebarOrder = saved.project.sidebarOrder
    sibling.deviceWorkspaces[0].workspacePath = '/srv/other'
    const native = project()
    if (!key) {
      native.project.source = 'legacy_root'
      native.project.key = '/srv/work'
    }

    const order = (...available: RuntimeProjectWork[]) =>
      mergeRuntimeWorkLists(list(saved), list(...available), context).projects.map(
        work => work.project.name
      )
    expect(order(native, sibling)).toEqual(order(sibling))
  })

  test('keeps saved identities when a directory match gains a native project key', () => {
    const first = reference(null)
    const second = reference(null)
    second.project.sidebarStateKey = second.project.key = 'other-entry'
    second.deviceWorkspaces[0].workspacePath = '/srv/other'
    const native = list(project('z'))
    const resolved = mergeRuntimeWorkLists(list(first, second), native, context)
    const refreshed = mergeRuntimeWorkLists(resolved, native, context)
    const keys = (work: RuntimeWorkListResponse) =>
      work.projects.map(entry => entry.project.sidebarStateKey)
    expect(keys(refreshed)).toEqual(keys(resolved))
  })

  test('keeps the same project key and path on different executors separate', () => {
    const merged = mergeRuntimeWorkLists(
      list(project()),
      list(project('project-a', 'other-executor')),
      context
    )
    expect(merged.projects).toHaveLength(2)
  })

  test.each([
    { runtimeId: 'runtime', expectedProjects: 1 },
    { runtimeId: 'other-runtime', expectedProjects: 2 },
  ])(
    'compares persisted executor identity for identical projects from separate routes ($runtimeId)',
    ({ runtimeId, expectedProjects }) => {
      const local = { ...device, device_id: 'local', device_type: 'local' as const }
      const remote = {
        ...device,
        device_id: 'cloud-route',
        socket_device_id: 'cloud-socket',
        runtime_instance_id: runtimeId,
      }
      const first = list(project('project-a', local.device_id))
      const second = list(project('project-a', remote.device_id))
      for (const [primary, secondary] of [
        [first, second],
        [second, first],
      ]) {
        const merged = mergeRuntimeWorkLists(primary, secondary, { devices: [local, remote] })
        expect(merged.projects).toHaveLength(expectedProjects)
        expect(merged.projects.every(work => work.deviceWorkspaces.length === 1)).toBe(true)
      }
    }
  )

  test('treats workspace kind as metadata when reconciling the same named project', () => {
    const first = project()
    const second = project()
    second.deviceWorkspaces[0].workspaceKind = 'workspace'
    second.deviceWorkspaces[0].workspacePath += '/'
    const merged = mergeRuntimeWorkLists(list(first), list(second), context)
    expect(merged.projects).toHaveLength(1)
    expect(merged.projects[0].deviceWorkspaces).toHaveLength(1)
  })

  test('preserves an external host reference without inventing an executor mapping', () => {
    const external = reference(null)
    external.deviceWorkspaces[0].remoteHostId = 'remote-ssh-codex-managed:host'
    external.deviceWorkspaces[0].deviceId = 'remote-ssh-codex-managed:host'
    const merged = mergeRuntimeWorkLists(list(external), list(project()), context)
    expect(merged.projects).toHaveLength(2)
    expect(
      merged.projects.find(work => work.project.source === 'remote_project')?.deviceWorkspaces[0]
    ).toMatchObject({
      remoteHostId: 'remote-ssh-codex-managed:host',
      available: false,
    })
  })
})
