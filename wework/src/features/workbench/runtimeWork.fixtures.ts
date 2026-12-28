import type { RuntimeDeviceWorkspace, RuntimeProjectWork } from '@/types/api'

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

type ProjectOptions = Partial<Pick<RuntimeProjectWork, 'project' | 'totalTasks'>> & {
  workspace?: Partial<RuntimeDeviceWorkspace>
}

export function singleWorkspaceProject({ workspace, ...overrides }: ProjectOptions = {}) {
  return {
    project: { id: 7, name: 'Wegent' },
    deviceWorkspaces: [projectWorkspace(workspace)],
    ...overrides,
  }
}
