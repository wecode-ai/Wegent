import { useState } from 'react'

// Activity pre-renders hidden children. Defer the list until its first visit.
export function useSidebarActivity(visible: boolean, retain = true) {
  const [visited, setVisited] = useState(visible)
  if (visible && !visited) setVisited(true)
  if (visible) return 'visible'
  return retain && visited ? 'hidden' : null
}
