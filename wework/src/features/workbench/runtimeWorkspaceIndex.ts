import type { RuntimeDeviceWorkspace } from '@/types/api'

function qualifiers(workspace: RuntimeDeviceWorkspace) {
  return [
    workspace.workspaceKind || undefined,
    workspace.projectId ?? undefined,
    workspace.worktreeId || undefined,
  ]
}

export function runtimeWorkspaceMatches(a: RuntimeDeviceWorkspace, b: RuntimeDeviceWorkspace) {
  if (a.deviceId !== b.deviceId || a.workspacePath !== b.workspacePath) return false
  const target = qualifiers(b)
  return qualifiers(a).every(
    (field, i) => field === undefined || target[i] === undefined || field === target[i]
  )
}

const ANY_FIELD = Symbol('any')
type Fields = ReturnType<typeof qualifiers>

// A missing field on either side is compatible. Index both the actual value
// and the unrestricted query. Even on a path with many worktrees, a query
// visits at most eight leaves. Prefer input order over a more specific match.
class WorkspaceVariants {
  private children?: Map<Fields[number] | typeof ANY_FIELD, WorkspaceVariants>
  private first = Infinity

  add(fields: Fields, index: number, depth = 0) {
    if (depth === fields.length) {
      this.first = Math.min(this.first, index)
      return
    }
    const children = (this.children ??= new Map())
    for (const key of [fields[depth], ANY_FIELD] as const) {
      let child = children.get(key)
      if (!child) {
        child = new WorkspaceVariants()
        children.set(key, child)
      }
      child.add(fields, index, depth + 1)
    }
  }

  find(fields: Fields, depth = 0): number {
    if (depth === fields.length) return this.first
    const field = fields[depth]
    const children = this.children!
    if (field === undefined) return children.get(ANY_FIELD)!.find(fields, depth + 1)
    return Math.min(
      children.get(field)?.find(fields, depth + 1) ?? Infinity,
      children.get(undefined)?.find(fields, depth + 1) ?? Infinity
    )
  }
}

// A merge owns its output array and can append optimistic workspaces to it.
export function workspaceLookup(workspaces: RuntimeDeviceWorkspace[]) {
  const paths = new Map<string, Map<string, number | WorkspaceVariants>>()
  let indexed = 0
  return (target: RuntimeDeviceWorkspace) => {
    for (; indexed < workspaces.length; indexed++) {
      const workspace = workspaces[indexed]
      const { deviceId, workspacePath } = workspace
      let device = paths.get(deviceId)
      if (!device) {
        device = new Map()
        paths.set(deviceId, device)
      }
      const entry = device.get(workspacePath)
      if (entry === undefined) {
        device.set(workspacePath, indexed)
      } else if (typeof entry === 'number') {
        const variants = new WorkspaceVariants()
        variants.add(qualifiers(workspaces[entry]), entry)
        variants.add(qualifiers(workspace), indexed)
        device.set(workspacePath, variants)
      } else {
        entry.add(qualifiers(workspace), indexed)
      }
    }
    const entry = paths.get(target.deviceId)?.get(target.workspacePath)
    if (entry === undefined) return undefined
    if (typeof entry === 'number') {
      const workspace = workspaces[entry]
      return runtimeWorkspaceMatches(workspace, target) ? workspace : undefined
    }
    const index = entry.find(qualifiers(target))
    return index === Infinity ? undefined : workspaces[index]
  }
}
