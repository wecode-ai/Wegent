import { isAbsoluteWorkspacePath } from '@/lib/workspace-paths'
import { findProjectMetadataDeviceWorkspace } from './workbenchRuntimeHelpers'
import { InvalidServiceInput, type ServiceRequest } from '@/desktop/workbenchService'
import { getLocalRuntimeStateDeviceId } from '@/lib/runtime-project-state'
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
import { findWorkbenchDevice } from '@/lib/workbench-device'
import type { ProjectControlInput } from './projectSource'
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
type Read = () => ProjectControlInput
function resolve(read: Read, target: string) {
  const { devices, runtimeWork } = read().state
  const id = getLocalRuntimeStateDeviceId(devices)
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
  return { project, device, schema, settings }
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
  { target, patch }: ServiceRequest,
  read: Read,
  verify: () => Promise<void>,
  confirm: (input: { name: string; roots: string[]; editing?: boolean }) => Promise<boolean>
) {
  if (target === undefined) {
    const deviceId = getLocalRuntimeStateDeviceId(read().state.devices)
    if (!deviceId) invalid()
    if (!patch) return { schema: create, settings: { deviceId } }
    const name = nameOf(patch.name)
    if (Object.keys(patch).length !== 2) invalid()
    const roots = directories(patch.roots)
    await verify()
    if (!(await confirm({ name, roots }))) return { schema: create, settings: { cancelled: true } }
    await verify()
    if (getLocalRuntimeStateDeviceId(read().state.devices) !== deviceId) invalid()
    const saved = await read().createLocalRuntimeProject({ deviceId, name, roots })
    return {
      schema: edit,
      settings: { project_id: saved.runtimeProjectKey, name: saved.name, roots },
    }
  }
  if (patch) await verify()
  const { project, device, schema, settings } = resolve(read, target)
  if (!patch) return { schema, settings }
  if (Object.keys(patch).length !== 1 || !Object.hasOwn(schema, Object.keys(patch)[0])) invalid()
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
  const name = nameOf(patch.name)
  await read().updateProjectName(id, name)
  return { schema, settings: { ...settings, name } }
}
