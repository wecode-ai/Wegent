import { isAbsoluteWorkspacePath } from '@/lib/workspace-paths'
import { findProjectMetadataDeviceWorkspace } from './workbenchRuntimeHelpers'
import { InvalidServiceInput, type ServiceRequest } from '@/desktop/workbenchService'
import { runtimeProjectUiId } from '@/lib/runtime-project'
import {
  projectEditingCapabilities,
  projectEditingDeviceRevision,
} from '@/lib/project-editing-capabilities'
import {
  isDefaultWorkItemProject,
  projectSpaceRef,
  projectStoreLocation,
} from '@/features/todo/projectSpaceSelection'
import {
  findOwnedRuntimeProject,
  projectSettingEqual,
  projectRoots,
} from '@/lib/project-editing-save'
import { findWorkbenchDevice, workbenchDeviceMatchesId } from '@/lib/workbench-device'
import { projectDeviceId, type ProjectControlInput } from './projectSource'
import { findRuntimeWorkProject } from '@/lib/workspace-target'

const nameRule = { type: 'string', minLength: 1 }
const create = {
  name: nameRule,
  roots: {
    type: 'array',
    minItems: 1,
    items: { type: 'string' },
    description: 'Existing absolute directories on this device. Requires local confirmation.',
  },
}
const spaceRule = {
  description:
    'Use a visible project space or null to clear the default. Submit one change at a time.',
  type: ['object', 'null'],
  properties: {
    projectStore: { enum: ['local', 'backend'] },
    projectId: { type: 'string', minLength: 1 },
  },
  required: ['projectStore', 'projectId'],
  additionalProperties: false,
}
const edit = {
  name: nameRule,
  remove: {
    enum: [true],
    description: 'Use alone to remove this project from the workbench without deleting its files.',
  },
}
function invalid(): never {
  throw new InvalidServiceInput('Invalid project or change')
}
function nameOf(value: unknown) {
  if (typeof value !== 'string' || !value.trim()) invalid()
  return value.trim()
}
function directories(value: unknown) {
  if (!Array.isArray(value) || !value.length) invalid()
  const roots = [...new Set(value.map(nameOf))]
  if (roots.some(root => !isAbsoluteWorkspacePath(root) || /[\p{Cc}\p{Bidi_Control}]/u.test(root)))
    invalid()
  return roots
}
export type ProjectConfirmationDetails = {
  name: string
  roots: string[]
  editing?: boolean
  worktree?: string
  count?: number
}
type Read = () => ProjectControlInput
function resolve(read: Read, target: string) {
  const { devices, runtimeWork } = read().state
  const id = projectDeviceId(devices)
  const device = id && findWorkbenchDevice(devices, id)
  if (!device) invalid()
  const work = findOwnedRuntimeProject(runtimeWork, device, target, devices)
  if (!work || work.project.source !== 'local_project' || !work.deviceWorkspaces.length) invalid()
  if (
    findRuntimeWorkProject(runtimeWork, runtimeProjectUiId(work.project)) !== work ||
    !findProjectMetadataDeviceWorkspace(runtimeWork, runtimeProjectUiId(work.project), null)
  )
    invalid()
  const capabilities = projectEditingCapabilities(device)
  const schema = {
    ...edit,
    ...(read().services.runtimeWorkApi && {
      permanentWorktree: {
        ...nameRule,
        description:
          'Name of a permanent Git worktree created from the first project directory. Requires local confirmation.',
      },
    }),
    archiveConversations: {
      enum: [true],
      description:
        'Archive all conversations in this project after local confirmation. Check status for partial failures.',
    },
    ...(capabilities.multiRoots && { roots: create.roots }),
    ...(capabilities.defaultProjectSpace &&
      read().experimental && { defaultProjectSpace: spaceRule }),
  }
  const project = work.project
  const settings = {
    project_id: target,
    name: project.name,
    roots: project.roots ? projectRoots(project) : work.deviceWorkspaces.map(w => w.workspacePath),
    defaultProjectSpace: project.defaultProjectSpace ?? null,
  }
  return { work, project, device, schema, settings }
}
async function checkedSpace(value: unknown, read: Read) {
  if (value === null) return null
  if (
    !value ||
    typeof value !== 'object' ||
    Object.keys(value).length !== 2 ||
    !('projectStore' in value) ||
    !('projectId' in value)
  )
    invalid()
  const { projectStore, projectId } = value
  if (
    (projectStore !== 'backend' && projectStore !== 'local') ||
    typeof projectId !== 'string' ||
    !projectId.trim()
  )
    invalid()
  const { services } = read()
  const api = services.projectSpaceApis
    ? services.projectSpaceApis[projectStoreLocation(projectStore)]
    : services.deliveryApi
  if (!api) invalid()
  const project = await api.getCloudProject(projectId)
  if (
    project.project_store !== projectStore ||
    project.id !== projectId ||
    isDefaultWorkItemProject(project)
  )
    invalid()
  return projectSpaceRef(project)
}
export async function manageProject(
  { target, patch, approvedArchive }: ServiceRequest,
  read: Read,
  verify: () => Promise<void>,
  confirm: (input: ProjectConfirmationDetails) => Promise<boolean>,
  approveArchive: () => string,
  consumeArchive: (ticket: string) => number
) {
  if (target === undefined) {
    const deviceId = projectDeviceId(read().state.devices)
    if (!deviceId) invalid()
    if (!patch) return { schema: create, settings: { deviceId } }
    const name = nameOf(patch.name)
    if (Object.keys(patch).length !== 2) invalid()
    const roots = directories(patch.roots)
    await verify()
    if (!(await confirm({ name, roots }))) return { schema: create, settings: { cancelled: true } }
    await verify()
    if (projectDeviceId(read().state.devices) !== deviceId) invalid()
    const saved = await read().createLocalRuntimeProject({ deviceId, name, roots })
    return {
      schema: edit,
      settings: { project_id: saved.runtimeProjectKey, name: saved.name, roots },
    }
  }
  if (patch) await verify()
  const { work, project, device, schema, settings } = resolve(read, target)
  if (!patch) return { schema, settings }
  if (Object.keys(patch).length !== 1 || !Object.hasOwn(schema, Object.keys(patch)[0])) invalid()
  if ('permanentWorktree' in patch) {
    const name = nameOf(patch.permanentWorktree)
    const sourcePath = directories(settings.roots)[0]
    const services = read().services
    const check = async () => {
      await verify()
      const latest = resolve(read, target)
      if (
        read().services.runtimeWorkApi !== services.runtimeWorkApi ||
        projectEditingDeviceRevision(latest.device) !== projectEditingDeviceRevision(device) ||
        !projectSettingEqual(latest.settings, settings)
      )
        invalid()
    }
    if (!(await confirm({ name: settings.name, roots: [sourcePath], worktree: name })))
      return { schema, settings: { cancelled: true } }
    await check()
    await read().createWorktree({
      deviceId: device.device_id,
      sourcePath,
      name,
      beforeRegister: check,
    })
    let refreshed = false
    await read()
      .refreshWorkLists({
        syncCloud: false,
        refreshDevices: false,
        onRuntimeWorkRefreshed: () => {
          refreshed = true
        },
      })
      .catch(() => {
        refreshed = false
      })
    return { schema, settings: { project_id: target, permanentWorktree: name, refreshed } }
  }
  if ('archiveConversations' in patch) {
    if (patch.archiveConversations !== true) invalid()
    const tasks = new Map<string, string | null>()
    for (const workspace of work.deviceWorkspaces) {
      if (workspace.remoteHostId || !workbenchDeviceMatchesId(device, workspace.deviceId)) invalid()
      for (const task of workspace.tasks) {
        if (!task.taskId || task.optimistic) invalid()
        tasks.set(task.taskId, task.threadId ?? null)
      }
    }
    if (approvedArchive) {
      if (
        approvedArchive.name !== settings.name ||
        approvedArchive.deviceId !== device.device_id ||
        approvedArchive.tasks.length !== tasks.size ||
        approvedArchive.tasks.some(([id, thread]) => tasks.get(id) !== thread)
      )
        invalid()
      const expiresAt = consumeArchive(approvedArchive.ticket)
      const verifyOwner = () => {
        if (Date.now() >= expiresAt || projectDeviceId(read().state.devices) !== device.device_id)
          invalid()
      }
      const result = await read().archiveProjectConversations(project.key, {
        confirmedProject: { work, verifyOwner, cloudTasks: new Set(approvedArchive.cloudTasks) },
      })
      return {
        schema,
        settings: { project_id: target, status: result.status, requested: tasks.size },
      }
    }
    if (!tasks.size)
      return { schema, settings: { project_id: target, status: 'archived', requested: 0 } }
    if (!(await confirm({ name: settings.name, roots: settings.roots, count: tasks.size })))
      return { schema, settings: { cancelled: true } }
    await verify()
    return {
      schema,
      settings: {
        archiveSelection: {
          ticket: approveArchive(),
          name: settings.name,
          deviceId: device.device_id,
          tasks: [...tasks],
        },
      },
    }
  }
  if ('roots' in patch || 'defaultProjectSpace' in patch) {
    const change =
      'roots' in patch
        ? { roots: directories(patch.roots) }
        : { defaultProjectSpace: await checkedSpace(patch.defaultProjectSpace, read) }
    if (
      'roots' in change &&
      change.roots &&
      !(await confirm({ name: project.name, roots: change.roots, editing: true }))
    )
      return { schema, settings: { cancelled: true } }
    await verify()
    const latest = resolve(read, target)
    if (
      projectEditingDeviceRevision(latest.device) !== projectEditingDeviceRevision(device) ||
      !projectSettingEqual(latest.settings, settings) ||
      !Object.hasOwn(latest.schema, Object.keys(patch)[0])
    )
      invalid()
    let confirmed: typeof settings | undefined
    await read().updateLocalRuntimeProject(
      {
        deviceId: device.device_id,
        projectKey: target,
        name: settings.name,
        roots: settings.roots,
        expectedProject: {
          name: settings.name,
          roots: settings.roots,
          ...('defaultProjectSpace' in patch && {
            defaultProjectSpace: settings.defaultProjectSpace,
          }),
        },
        ...change,
      },
      saved => {
        confirmed = {
          project_id: saved.projectKey,
          name: saved.name,
          roots: saved.roots,
          defaultProjectSpace: saved.defaultProjectSpace,
        }
      }
    )
    if (!confirmed) throw new Error('Missing verified project')
    return { schema, settings: confirmed }
  }
  const id = runtimeProjectUiId(project)
  if (patch.remove === true) {
    await read().removeProject(id)
    return { schema, settings: { project_id: target, removed: true } }
  }
  if (!('name' in patch)) invalid()
  const name = nameOf(patch.name)
  await read().updateProjectName(id, name)
  return { schema, settings: { ...settings, name } }
}
