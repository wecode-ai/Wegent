import type { CollaborationTranslate } from '../i18n'
import { encodeUriComponentStrict } from '@wegent/chat-core/uri-component'
import { serializeComposerLink } from './composerLinks'

export interface ComposerMentionDevice {
  id: string
  name: string
  type?: string
  status: 'online' | 'busy'
}

export interface ComposerMentionProject {
  id: string
  projectKey: string
  stateDeviceId?: string | null
  workspacePath?: string
  nativeProjectKey?: string | null
  name: string
  device: ComposerMentionDevice
}

export type ExecutionMentionView = 'devices' | 'projects' | { deviceId: string }

export interface ExecutionMentionScope {
  view: ExecutionMentionView
  previous: ExecutionMentionScope | null
  previousQuery: string
  previousIndex: number
  page: number
}

export interface ExecutionMentionOption {
  id: string
  title: string
  description?: string
  status?: ComposerMentionDevice['status']
  icon: 'device' | 'cloud' | 'server' | 'project' | 'back' | 'next'
  action:
    | { view: ExecutionMentionView }
    | { createReference: () => string }
    | { page: number }
    | 'back'
}

const SEARCH_LIMIT = 16

function indexNames<T extends { name: string }>(items: T[]) {
  const entries = items
    .map(item => ({ name: item.name.toLocaleLowerCase(), item }))
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
  return (query: string, limit: number, offset = 0) => {
    if (!query) return items.slice(offset, offset + limit)
    let start = 0
    let end = entries.length
    while (start < end) {
      const middle = Math.floor((start + end) / 2)
      if (entries[middle].name < query) start = middle + 1
      else end = middle
    }
    const matches: T[] = []
    for (
      let index = start + offset;
      matches.length < limit && entries[index]?.name.startsWith(query);
      index++
    ) {
      matches.push(entries[index].item)
    }
    return matches
  }
}

export function createComposerExecutionMentionCatalog(
  devices: ComposerMentionDevice[],
  projects: ComposerMentionProject[]
) {
  const byDevice = new Map<string, ComposerMentionProject[]>()
  for (const project of projects) {
    const existing = byDevice.get(project.device.id)
    if (existing) existing.push(project)
    else byDevice.set(project.device.id, [project])
  }
  return {
    devices: indexNames(devices),
    projects: indexNames(projects),
    device: new Map(devices.map(device => [device.id, device])),
    projectsByDevice: new Map(
      Array.from(byDevice, ([id, items]) => [id, indexNames(items)] as const)
    ),
  }
}

export type ComposerExecutionMentionCatalog = ReturnType<
  typeof createComposerExecutionMentionCatalog
>

function executionMentionReference(
  kind: 'device' | 'project',
  title: string,
  address: {
    deviceId: string
    projectKey?: string
    stateDeviceId?: string | null
    workspacePath?: string
    nativeProjectKey?: string | null
  }
) {
  return serializeComposerLink(
    {
      label: '$' + title.replace(/[\r\n\uFFFC]/g, ' '),
      url: `wework-${kind}://${encodeUriComponentStrict(JSON.stringify(address))}`,
    },
    { inCell: true }
  ).replaceAll('\\](', '\\]\\(')
}

export function executionMentionOptions(
  catalog: ComposerExecutionMentionCatalog,
  scope: ExecutionMentionScope | null,
  rawQuery: string,
  t: CollaborationTranslate
): ExecutionMentionOption[] {
  const query = rawQuery.trim().toLocaleLowerCase()
  const projectOption = (project: ComposerMentionProject): ExecutionMentionOption => ({
    id: project.id,
    title: project.name,
    description: project.device.name,
    icon: 'project',
    action: {
      createReference: () =>
        executionMentionReference('project', `${project.name} · ${project.device.name}`, {
          deviceId: project.device.id,
          projectKey: project.projectKey,
          stateDeviceId: project.stateDeviceId,
          workspacePath: project.workspacePath,
          nativeProjectKey: project.nativeProjectKey,
        }),
    },
  })
  const deviceOption = (device: ComposerMentionDevice, select = false): ExecutionMentionOption => ({
    id: select ? 'use-device' : device.id,
    title: select ? t('workbench.mention_use_device', 'Use this device') : device.name,
    description: select ? device.name : undefined,
    status: device.status,
    icon: device.type === 'cloud' ? 'cloud' : device.type === 'remote' ? 'server' : 'device',
    action: select
      ? {
          createReference: () =>
            executionMentionReference('device', device.name, { deviceId: device.id }),
        }
      : { view: { deviceId: device.id } },
  })
  const back: ExecutionMentionOption = {
    id: 'back',
    icon: 'back',
    title: t('workbench.mention_cloud_back', 'Back'),
    action: 'back',
  }
  if (scope) {
    const { view, page } = scope
    const offset = page * SEARCH_LIMIT
    const limit = SEARCH_LIMIT + 1
    const paging = (options: ExecutionMentionOption[]) => [
      ...(page > 0
        ? [
            {
              id: 'previous-page',
              icon: 'back',
              title: t('workbench.mention_previous_page', 'Previous page'),
              action: { page: page - 1 },
            } as const,
          ]
        : []),
      ...options.slice(0, SEARCH_LIMIT),
      ...(options.length > SEARCH_LIMIT
        ? [
            {
              id: 'next-page',
              icon: 'next',
              title: t('workbench.mention_next_page', 'Next page'),
              action: { page: page + 1 },
            } as const,
          ]
        : []),
    ]
    if (view === 'projects')
      return [back, ...paging(catalog.projects(query, limit, offset).map(projectOption))]
    if (view === 'devices')
      return [
        back,
        ...paging(catalog.devices(query, limit, offset).map(device => deviceOption(device))),
      ]
    const device = catalog.device.get(view.deviceId)
    const projects = catalog.projectsByDevice.get(view.deviceId)?.(query, limit, offset) ?? []
    return [
      back,
      ...(device && !query ? [deviceOption(device, true)] : []),
      ...paging(projects.map(projectOption)),
    ]
  }
  if (query)
    return [
      ...catalog.projects(query, SEARCH_LIMIT).map(projectOption),
      ...catalog.devices(query, SEARCH_LIMIT).map(device => deviceOption(device)),
    ]
  return [
    {
      id: 'projects',
      icon: 'project',
      title: t('workbench.mention_device_projects', 'Device projects'),
      action: { view: 'projects' },
    },
    {
      id: 'devices',
      icon: 'device',
      title: t('workbench.online_devices', 'Online devices'),
      action: { view: 'devices' },
    },
  ]
}
