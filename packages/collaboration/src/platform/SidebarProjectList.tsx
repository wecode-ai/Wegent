import { useMemo, useState } from 'react'
import type { CollaborationProject } from '../types'
import { moveItem, ordered, useSidebarDrag } from './sidebarLayout'
import { sidebarPreferences } from './sidebarPreferences'

export function projectPinKey(project: CollaborationProject) {
  return `${project.project_store}:${project.id}`
}

const prefix = 'collaboration:project-order:'
const empty: { keys: string[] } = { keys: [] }
const useOrder = sidebarPreferences(prefix, empty, raw => {
  if (!raw) return empty
  const saved = JSON.parse(raw)
  if (!Array.isArray(saved?.keys) || !saved.keys.every((key: unknown) => typeof key === 'string'))
    throw new Error('Invalid project order')
  return saved as typeof empty
})

export function SidebarProjectList({
  scope,
  list,
  projects,
  registered,
  register,
  failedLabel,
  renderRow,
}: {
  scope: string
  list: string
  projects: CollaborationProject[]
  registered: boolean
  register: (list: string) => void
  failedLabel: string
  renderRow: (
    project: CollaborationProject,
    drag: ReturnType<ReturnType<typeof useSidebarDrag>>
  ) => React.ReactNode
}) {
  const id = encodeURIComponent(scope) + ':' + list
  const drag = useSidebarDrag()
  const [failed, setFailed] = useState(false)
  // Unsorted lists need neither a storage read nor a subscription.
  const { snapshot, write } = useOrder(registered ? id : null)
  const sorted = useMemo(
    () => ordered(projects, projectPinKey, snapshot?.keys),
    [projects, snapshot]
  )
  function drop(from: string, to: string) {
    const ids = sorted.map(projectPinKey)
    try {
      if (registered) {
        write(data => {
          data.keys = moveItem(ids, from, to, data.keys)
        })
      } else {
        localStorage.setItem(prefix + id, JSON.stringify({ keys: moveItem(ids, from, to) }))
        register(list)
      }
      setFailed(false)
    } catch {
      setFailed(true)
    }
  }
  return (
    <>
      {(failed || !snapshot) && (
        <div role="alert" className="collaboration-navigation-error">
          {failedLabel}
        </div>
      )}
      {sorted.map(project => renderRow(project, drag(id, projectPinKey(project), drop)))}
    </>
  )
}
