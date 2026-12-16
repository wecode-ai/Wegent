import { DEFAULT_WORK_ITEM_PROJECT_ID } from '@/api/deliveries'
import type { LocalProjectSpaceApi } from '@/features/workbench/workbenchServices'
import { vi } from 'vitest'

export function projectRecords<T extends { id: string }>({ items }: { items: T[] }) {
  const byId = new Map(items.map(project => [project.id, project]))
  return {
    listCloudProjects: vi.fn(async () => ({ items })),
    getCloudProject: vi.fn(async (id: string) => {
      const project = byId.get(id)
      if (!project) throw new Error(`Project ${id} was not found`)
      return project
    }),
  }
}

export function createLocalDeliveryApi() {
  return {
    ...projectRecords({
      items: [
        {
          id: DEFAULT_WORK_ITEM_PROJECT_ID,
          project_key: 'WORK',
          name: 'My Tasks',
          project_store: 'local',
          metadata: { system_kind: 'default_work_items' },
          collaboration_groups: [],
        },
        {
          id: 'local-project',
          name: 'Local project',
          project_store: 'local',
          metadata: { code_project_key: 'runtime-project' },
        },
      ],
    }),
    getBoardSnapshot: vi.fn().mockResolvedValue({
      items: [],
      task_bindings: [],
      members: [],
      agents: [],
    }),
    importLocalCodeProject: vi.fn().mockResolvedValue({
      id: 'local-project',
      name: 'Local project',
      project_store: 'local',
      metadata: {
        code_project_key: 'runtime-project',
        workspace_roots: ['/workspace/imported'],
      },
    }),
  } as unknown as LocalProjectSpaceApi
}
