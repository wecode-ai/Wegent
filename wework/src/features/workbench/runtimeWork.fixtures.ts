import type {
  RuntimeDeviceWorkspace,
  RuntimeProjectWork,
  RuntimeTaskSummary,
  RuntimeWorkListResponse,
} from '@/types/api'

// Older workspace snapshots can identify a project by numeric ID alone.
type FixtureProject = Omit<RuntimeProjectWork, 'project'> & {
  project: RuntimeProjectWork['project'] | { id: number; name: string }
}

type FixtureWork = Omit<RuntimeWorkListResponse, 'projects'> & { projects: FixtureProject[] }

export type ProjectOptions = Partial<Pick<FixtureProject, 'project' | 'totalTasks'>> & {
  workspace?: Partial<RuntimeDeviceWorkspace>
}

type TaskOptions = Pick<RuntimeTaskSummary, 'runtime'> & Partial<RuntimeTaskSummary>

export function runtimeTask(options: TaskOptions): RuntimeTaskSummary {
  return {
    taskId: 'runtime-a',
    workspacePath: '/workspace/project-alpha',
    title: 'Runtime A',
    ...options,
  }
}

function mappedWorkspace(overrides: Partial<RuntimeDeviceWorkspace>): RuntimeDeviceWorkspace {
  return {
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

export function projectWorkspace(overrides: Partial<RuntimeDeviceWorkspace> = {}) {
  return { id: 22, projectId: 7, ...mappedWorkspace(overrides) }
}

export function singleWorkspaceProject({ workspace, ...overrides }: ProjectOptions = {}) {
  return {
    project: { id: 7, name: 'Wegent' },
    deviceWorkspaces: [projectWorkspace(workspace)],
    ...overrides,
  }
}

function defaultProject() {
  return singleWorkspaceProject({
    totalTasks: 3,
    workspace: {
      tasks: [
        runtimeTask({ runtime: 'claude_code' }),
        runtimeTask({ taskId: 'runtime-b', title: 'Runtime B', runtime: 'claude_code' }),
        runtimeTask({ taskId: 'runtime-restored', title: 'Restored runtime', runtime: 'codex' }),
      ],
    },
  })
}

export function createRuntimeWork({
  projects = [defaultProject()],
  chats = [],
  totalTasks = 3,
  ...options
}: Partial<FixtureWork> = {}): FixtureWork {
  return { projects, chats, totalTasks, ...options }
}

export function createEmptyRuntimeWork(): RuntimeWorkListResponse {
  return { projects: [], chats: [], totalTasks: 0 }
}

export function singleWorkspaceWork(options: ProjectOptions = {}) {
  const totalTasks = options.workspace?.tasks?.length ?? 0
  return createRuntimeWork({ projects: [singleWorkspaceProject(options)], totalTasks })
}

export function singleTaskWork(options: TaskOptions, project: ProjectOptions = {}) {
  return singleWorkspaceWork({
    ...project,
    workspace: { ...project.workspace, tasks: [runtimeTask(options)] },
  })
}

// Simulate mapped workspaces that have no projectId yet.
export function mappedProjectWork({
  workspace = {},
  project = { id: 7, name: 'Wegent' },
}: Omit<ProjectOptions, 'totalTasks'> = {}) {
  const device = mappedWorkspace(workspace)
  return createRuntimeWork({
    projects: [{ project, deviceWorkspaces: [device] }],
    totalTasks: device.tasks.length,
  })
}

export function unmappedTaskWork(options: TaskOptions) {
  const task = runtimeTask(options)
  return createRuntimeWork({
    projects: [
      {
        project: { id: 7, name: 'Wegent' },
        deviceWorkspaces: [
          {
            deviceId: 'device-1',
            available: true,
            workspacePath: task.workspacePath,
            tasks: [task],
          },
        ],
      },
    ],
    totalTasks: 1,
  })
}

export function worktreeWorkspace(
  workspacePath = '/workspace/worktrees/9/project-alpha'
): RuntimeDeviceWorkspace {
  return {
    id: 92,
    projectId: 7,
    deviceId: 'device-1',
    deviceName: 'Project Device',
    deviceStatus: 'online',
    workspacePath,
    workspaceKind: 'worktree',
    worktreeId: '9',
    available: true,
    tasks: [
      runtimeTask({
        taskId: 'runtime-worktree',
        workspacePath: '/workspace/worktrees/9/project-alpha',
        workspaceKind: 'worktree',
        worktreeId: '9',
        title: 'Worktree task',
        runtime: 'codex',
      }),
    ],
  }
}

type RemoteProjectOptions = Pick<
  RuntimeProjectWork['project'],
  'id' | 'key' | 'name' | 'sidebarStateKey' | 'pinned'
> & {
  workspaceId: number
  deviceId: string
  deviceName?: string
  deviceStatus: 'online' | 'offline'
  remoteAccountScope?: string
}

export function remoteProject({
  workspaceId,
  deviceId,
  deviceName = deviceId,
  deviceStatus,
  remoteAccountScope,
  ...project
}: RemoteProjectOptions): RuntimeProjectWork {
  return {
    project: {
      ...project,
      kind: 'remote',
      source: 'remote_project',
      stateDeviceId: 'local-device',
    },
    deviceWorkspaces: [
      {
        id: workspaceId,
        projectId: project.id,
        deviceId,
        remoteHostId: deviceId,
        ...(remoteAccountScope === undefined ? {} : { remoteAccountScope }),
        deviceName,
        deviceStatus,
        workspacePath: project.key,
        workspaceSource: 'remote',
        available: deviceStatus === 'online',
        mapped: true,
        tasks: [],
      },
    ],
    totalTasks: 0,
  }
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

export function chatStartEvent({
  subtaskId = '101',
  shellType = 'Chat',
  taskId = 'runtime-a',
} = {}) {
  return { taskId, subtaskId, shellType, deviceId: 'device-1' }
}

export function chatDoneEvent(subtaskId = '101') {
  return {
    taskId: 'runtime-a',
    subtaskId,
    deviceId: 'device-1',
    result: { value: 'done' },
  }
}

export function initialTranscript(runtime = 'claude_code') {
  return {
    taskId: 'runtime-a',
    workspacePath: '/workspace/project-alpha',
    runtime,
    messages: [{ id: 'runtime-a:user:1', role: 'user', content: 'first message' }],
  }
}

export function streamingTranscript(runtime = 'codex', subtaskId?: string) {
  const transcript = initialTranscript(runtime)
  return {
    ...transcript,
    messages: [
      ...transcript.messages,
      {
        id: 'runtime-a:assistant:1',
        role: 'assistant',
        content: 'working',
        status: 'streaming',
        ...(subtaskId === undefined ? {} : { subtaskId }),
      },
    ],
  }
}

export function remoteTaskWork(): RuntimeWorkListResponse {
  return {
    projects: [
      {
        project: { key: 'remote-project', name: 'Remote Wegent' },
        deviceWorkspaces: [
          {
            deviceId: 'remote-device',
            deviceName: '10.201.3.200',
            deviceStatus: 'online',
            available: true,
            workspacePath: '/srv/Wegent',
            workspaceSource: 'remote',
            remoteHostId: 'remote-device',
            tasks: [
              {
                taskId: 'remote-task',
                workspacePath: '/srv/Wegent',
                title: 'Remote task',
                runtime: 'codex',
              },
            ],
          },
        ],
        totalTasks: 1,
      },
    ],
    chats: [],
    totalTasks: 1,
  }
}

export function createRemoteProjectRuntimeWork(
  name: string,
  workspace: Partial<RuntimeDeviceWorkspace> = { mapped: true }
): RuntimeWorkListResponse {
  return {
    projects: [
      {
        project: {
          id: 7,
          key: '/srv/project-alpha',
          sidebarStateKey: 'remote-project-id',
          name,
          kind: 'remote',
          source: 'remote_project',
          stateDeviceId: 'local-device',
        },
        deviceWorkspaces: [
          {
            id: 22,
            projectId: 7,
            deviceId: 'remote-device',
            remoteHostId: 'remote-device',
            workspacePath: '/srv/project-alpha',
            workspaceSource: 'remote',
            available: true,
            tasks: [],
            ...workspace,
          },
        ],
        totalTasks: 0,
      },
    ],
    chats: [],
    totalTasks: 0,
  }
}
