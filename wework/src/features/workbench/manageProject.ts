import { isAbsoluteWorkspacePath } from '@/lib/workspace-paths'
import { findProjectMetadataDeviceWorkspace } from './workbenchRuntimeHelpers'
import { InvalidServiceInput, type ServiceRequest } from '@/desktop/workbenchService'
import { getLocalRuntimeStateDeviceId } from '@/lib/runtime-project-state'
import { runtimeProjectUiId } from '@/lib/runtime-project'
import { findOwnedRuntimeProject } from '@/lib/project-editing-save'
import { findWorkbenchDevice } from '@/lib/workbench-device'
import type { ProjectControlInput } from './ProjectControl'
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
  return work.project
}
export async function manageProject(
  { target, patch }: ServiceRequest,
  read: Read,
  verify: () => Promise<void>,
  confirm: (name: string, roots: string[]) => Promise<boolean>
) {
  if (target === undefined) {
    const deviceId = getLocalRuntimeStateDeviceId(read().state.devices)
    if (!deviceId) invalid()
    if (!patch) return { schema: create, settings: { deviceId } }
    const name = nameOf(patch.name)
    if (Object.keys(patch).length !== 2 || !Array.isArray(patch.roots) || !patch.roots.length)
      invalid()
    const roots = [...new Set(patch.roots.map(nameOf))]
    if (
      roots.some(root => !isAbsoluteWorkspacePath(root) || /[\p{Cc}\p{Bidi_Control}]/u.test(root))
    )
      invalid()
    await verify()
    if (!(await confirm(name, roots))) return { schema: create, settings: { cancelled: true } }
    await verify()
    if (getLocalRuntimeStateDeviceId(read().state.devices) !== deviceId) invalid()
    const saved = await read().createLocalRuntimeProject({ deviceId, name, roots })
    return {
      schema: edit,
      settings: { project_id: saved.runtimeProjectKey, name: saved.name, roots },
    }
  }
  if (patch) await verify()
  const project = resolve(read, target)
  const settings = {
    project_id: target,
    name: project.name,
    roots: project.roots?.map(item => item.path),
  }
  if (!patch) return { schema: edit, settings }
  if (Object.keys(patch).length !== 1) invalid()
  const id = runtimeProjectUiId(project)
  if (patch.remove === true) {
    await read().removeProject(id)
    return { schema: edit, settings: { project_id: target, removed: true } }
  }
  const name = nameOf(patch.name)
  await read().updateProjectName(id, name)
  return { schema: edit, settings: { ...settings, name } }
}
