import type {
  RuntimeDeviceWorkspace,
  RuntimeProjectWork,
  RuntimeWorkListResponse,
} from '@/types/api'

export function projectWorkspace(
  overrides: Partial<RuntimeDeviceWorkspace> = {}
): RuntimeDeviceWorkspace {
  return {
    id: 22,
    projectId: 7,
    deviceId: 'device-1',
    deviceName: 'Project Device',
    deviceStatus: 'online',
    workspacePath: '/workspace/project-alpha',
    mapped: true,
    available: true,
    tasks: [],
    ...overrides,
  }
}

// Older workspace snapshots can identify a project by numeric ID alone.
type FixtureProject = Omit<RuntimeProjectWork, 'project'> & {
  project: RuntimeProjectWork['project'] | { id: number; name: string }
}

type FixtureWork = Omit<RuntimeWorkListResponse, 'projects'> & { projects: FixtureProject[] }

type ProjectOptions = Partial<Pick<FixtureProject, 'project' | 'totalTasks'>> & {
  workspace?: Partial<RuntimeDeviceWorkspace>
}

export function singleWorkspaceProject({ workspace, ...overrides }: ProjectOptions = {}) {
  return {
    project: { id: 7, name: 'Wegent' },
    deviceWorkspaces: [projectWorkspace(workspace)],
    ...overrides,
  }
}

export function createRuntimeWork(overrides: Partial<FixtureWork> = {}): FixtureWork {
  return {
    projects: [
      singleWorkspaceProject({
        totalTasks: 3,
        workspace: {
          tasks: [
            {
              taskId: 'runtime-a',
              workspacePath: '/workspace/project-alpha',
              title: 'Runtime A',
              runtime: 'claude_code',
            },
            {
              taskId: 'runtime-b',
              workspacePath: '/workspace/project-alpha',
              title: 'Runtime B',
              runtime: 'claude_code',
            },
            {
              taskId: 'runtime-restored',
              workspacePath: '/workspace/project-alpha',
              title: 'Restored runtime',
              runtime: 'codex',
            },
          ],
        },
      }),
    ],
    chats: [],
    totalTasks: 3,
    ...overrides,
  }
}

export function emptyMappedProjectWork() {
  return createRuntimeWork({
    projects: [
      {
        project: { id: 7, name: 'Wegent' },
        deviceWorkspaces: [
          {
            deviceId: 'device-1',
            deviceName: 'Project Device',
            deviceStatus: 'online',
            workspacePath: '/workspace/project-alpha',
            mapped: true,
            available: true,
            tasks: [],
          },
        ],
      },
    ],
    totalTasks: 0,
  })
}

export function idleProjectWork() {
  return createRuntimeWork({
    projects: [
      {
        project: { id: 7, name: 'Wegent' },
        deviceWorkspaces: [
          {
            deviceId: 'device-1',
            available: true,
            workspacePath: '/workspace/project-alpha',
            tasks: [
              {
                taskId: 'runtime-a',
                workspacePath: '/workspace/project-alpha',
                title: 'Runtime A',
                runtime: 'codex',
                running: false,
              },
            ],
          },
        ],
      },
    ],
    totalTasks: 1,
  })
}

export function automationTargetWork() {
  return createRuntimeWork({
    projects: [
      {
        project: {
          key: 'local:/workspace/project-alpha',
          name: 'Wegent',
          stateDeviceId: 'state-device',
        },
        deviceWorkspaces: [
          {
            deviceId: 'device-1',
            workspacePath: '/workspace/project-alpha',
            available: true,
            tasks: [
              {
                taskId: 'runtime-a',
                threadId: 'thread-a',
                workspacePath: '/workspace/project-alpha',
                title: 'Pinned automation target',
                runtime: 'codex',
                pinned: false,
              },
            ],
          },
        ],
        totalTasks: 1,
      },
    ],
    chats: [],
    totalTasks: 1,
  })
}

export function runtimeTaskAddress() {
  return {
    deviceId: 'device-1',
    workspacePath: '/workspace/project-alpha',
    taskId: 'runtime-a',
  }
}

export function acceptedRuntimeTask() {
  return {
    accepted: true,
    taskId: 'runtime-a',
  }
}

export function chatStartEvent() {
  return {
    taskId: 'runtime-a',
    subtaskId: '101',
    shellType: 'Chat',
    deviceId: 'device-1',
  }
}

export function chatDoneEvent() {
  return {
    taskId: 'runtime-a',
    subtaskId: '101',
    deviceId: 'device-1',
    result: { value: 'done' },
  }
}

export function initialTranscript() {
  return {
    taskId: 'runtime-a',
    workspacePath: '/workspace/project-alpha',
    runtime: 'claude_code',
    messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'first message' }],
  }
}

export function streamingTranscript() {
  return {
    taskId: 'runtime-a',
    workspacePath: '/workspace/project-alpha',
    runtime: 'codex',
    messages: [
      { id: 'runtime-a:user:1', role: 'user', content: 'first message' },
      {
        id: 'runtime-a:assistant:1',
        role: 'assistant',
        content: 'working',
        status: 'streaming',
      },
    ],
  }
}

export function singleTaskWork(options: { runtime: 'codex' | 'claude_code'; running?: boolean }) {
  const task = {
    taskId: 'runtime-a',
    workspacePath: '/workspace/project-alpha',
    title: 'Runtime A',
    ...options,
  }
  return createRuntimeWork({
    projects: [singleWorkspaceProject({ workspace: { tasks: [task] } })],
    totalTasks: 1,
  })
}
