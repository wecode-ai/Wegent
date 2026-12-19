import { discardSkillPreview, type SkillPreview } from '@/api/local/capabilities'

/** Own the executor staging token until it is installed, replaced, or released. */
export function createSkillPreviewResource() {
  let preview: SkillPreview | null = null
  const listeners = new Set<() => void>()
  const publish = (next: SkillPreview | null) => {
    preview = next
    listeners.forEach(listener => listener())
  }
  const release = (token: string) => {
    void discardSkillPreview(token).catch(error => {
      console.error('[Skills] Failed to release installation preview', error)
    })
  }
  return {
    getSnapshot: () => preview,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => {
        listeners.delete(listener)
        if (!listeners.size && preview) {
          const token = preview.token
          preview = null
          release(token)
        }
      }
    },
    accept(next: SkillPreview) {
      if (!listeners.size) {
        release(next.token)
        return false
      }
      if (preview) release(preview.token)
      publish(next)
      return true
    },
    installed() {
      publish(null)
    },
    async discard() {
      if (!preview) return
      const current = preview
      await discardSkillPreview(current.token)
      if (preview === current) publish(null)
    },
  }
}
