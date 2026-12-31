import { describe, expect, it } from 'vitest'

import { adaptRuntimeWorkListResponse, listedTaskStatuses } from './runtimeWorkAdapter'

describe('adaptRuntimeWorkListResponse', () => {
  it('matches the Mac cloud-device grouping and preserves runtime metadata', () => {
    const result = adaptRuntimeWorkListResponse(
      {
        workspaces: [
          {
            workspacePath: '/work/Wegent',
            projectKey: 'project:wegent',
            label: 'Wegent',
            workspaceKind: 'workspace',
            tasks: [
              {
                task_id: 41,
                thread_id: 'thread-1',
                title: 'Fix mobile loading',
                runtime: 'codex',
                workspace_kind: 'worktree',
                worktree_id: '4159',
                updated_at: '2026-09-04T01:00:00Z',
              },
            ],
          },
          {
            workspacePath: '/chat/one',
            workspaceKind: 'chat',
            tasks: [],
          },
        ],
      },
      'device-1',
      'Mac Studio'
    )

    expect(result.totalTasks).toBe(1)
    expect(result.projects[0]).toMatchObject({
      project: { key: 'project:wegent', name: 'Wegent', stateDeviceId: 'device-1' },
      deviceWorkspaces: [
        {
          deviceId: 'device-1',
          deviceName: 'Mac Studio',
          tasks: [
            {
              taskId: '41',
              threadId: 'thread-1',
              workspaceKind: 'worktree',
              worktreeId: '4159',
            },
          ],
        },
      ],
    })
    expect(result.chats).toHaveLength(1)
  })

  it('isolates the owner status from a remote workspace with the same task ID', () => {
    const work = adaptRuntimeWorkListResponse(
      {
        workspaces: [
          {
            workspacePath: '/local',
            tasks: [{ task_id: 41, running: false }, { taskId: 'unknown' }],
          },
          {
            workspacePath: '/shared',
            workspaceSource: 'remote',
            remoteHostId: 'another-device',
            tasks: [{ taskId: '41', running: true }],
          },
        ],
      },
      'device-1'
    )
    const listed = listedTaskStatuses(work)!
    expect([...listed.keys()]).toEqual(['41'])
    expect(listed.get('41')?.running).toBe(false)
  })

  it('does not let an empty remote projection replace its local owner workspace', () => {
    const result = adaptRuntimeWorkListResponse(
      {
        workspaces: [
          { workspacePath: '/local/Wegent', label: 'Wegent', workspaceSource: 'local', tasks: [] },
          {
            workspacePath: '/remote/Wegent',
            label: 'Wegent',
            workspaceSource: 'remote',
            remoteHostId: 'remote-device',
            tasks: [],
          },
        ],
      },
      'device-1'
    )

    expect(result.projects).toHaveLength(1)
    expect(result.projects[0]?.deviceWorkspaces[0]?.deviceId).toBe('device-1')
  })
})

it('retains PC project management metadata and multi-root identity', () => {
  const result = adaptRuntimeWorkListResponse(
    {
      workspaces: [
        {
          workspacePath: '/first',
          projectKey: 'project-1',
          projectKind: 'local',
          projectSource: 'local_project',
          projectRoots: ['/first', '/second'],
          projectPinned: true,
          projectPinnedOrder: 2,
          projectSidebarOrder: 3,
          projectAppearance: { color: 'blue' },
          projectAiSettings: { instructions: 'Rules' },
          tasks: [],
        },
        { workspacePath: '/second', projectKey: 'project-1', tasks: [] },
      ],
    },
    'app-record-11'
  )
  expect(result.projects).toHaveLength(1)
  expect(result.projects[0]!.project).toMatchObject({
    key: 'project-1',
    stateDeviceId: 'app-record-11',
    ownerDeviceId: 'app-record-11',
    source: 'local_project',
    roots: [
      { kind: 'local', path: '/first' },
      { kind: 'local', path: '/second' },
    ],
    pinned: true,
    pinnedOrder: 2,
    sidebarOrder: 3,
    appearance: { color: 'blue' },
    aiSettings: { instructions: 'Rules' },
  })
  expect(result.projects[0]!.deviceWorkspaces).toHaveLength(2)
})
