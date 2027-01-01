import { createContext, useContext, useMemo, useSyncExternalStore } from 'react'

type Edit = {
  draft?: string
  later?: boolean
  delivery?: 'sending' | 'submitted' | 'failed'
  error?: unknown
}

const idle: Edit = {}

// Only edited or deferred tasks need session state. Virtual message rows and
// expanded report rows can unmount independently, including during a send.
export function createHandoffSession() {
  const tasks = new Map<string, { end: number; edit: Edit; restoreLater: boolean }>()
  const listeners = new Map<string, Set<() => void>>()
  return (key: string, end: number) => {
    const current = () => {
      const task = tasks.get(key)
      return task?.end === end ? task : undefined
    }
    const getSnapshot = () => current()?.edit ?? idle
    const update = (edit: Edit) => {
      const task = tasks.get(key)
      if (task && task.end > end) return
      const previous = task?.end === end ? task : undefined
      const delivery = previous?.edit.delivery
      const result = edit.delivery === 'submitted' || edit.delivery === 'failed'
      // Only the run that owns an in-flight send may finish it, even after a newer edit is cancelled.
      if (delivery === 'submitted' || result !== (delivery === 'sending')) return

      const restoreLater = Boolean(previous?.edit.later || previous?.restoreLater)
      if (edit.draft == null && !edit.later && !edit.delivery) tasks.delete(key)
      else tasks.set(key, { end, edit, restoreLater })
      listeners.get(key)?.forEach(notify => notify())
    }
    return {
      getSnapshot,
      update,
      beginEdit(draft: string) {
        update({ draft })
      },
      cancelEdit() {
        const task = current()
        if (task) update(task.restoreLater ? { later: true } : idle)
      },
      submit() {
        const { draft, delivery } = getSnapshot()
        if (!draft?.trim() || delivery === 'sending' || delivery === 'submitted') return
        update({ draft, delivery: 'sending' })
        return draft.trim()
      },
      subscribe(notify: () => void) {
        const group = listeners.get(key) ?? new Set()
        group.add(notify)
        listeners.set(key, group)
        return () => {
          group.delete(notify)
          if (!group.size) listeners.delete(key)
        }
      },
    }
  }
}

export const HandoffContext = createContext<ReturnType<typeof createHandoffSession> | null>(null)

export function useHandoffEdit(key: string, end: number) {
  const session = useContext(HandoffContext)
  const source = useMemo(() => (session ?? createHandoffSession())(key, end), [session, key, end])
  const edit = useSyncExternalStore(source.subscribe, source.getSnapshot, source.getSnapshot)
  return {
    ...edit,
    update: source.update,
    beginEdit: source.beginEdit,
    cancelEdit: source.cancelEdit,
    submit: source.submit,
  }
}
