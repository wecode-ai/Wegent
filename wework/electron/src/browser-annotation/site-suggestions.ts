import type { ElementAnchor } from './types.js'

/** Declarative and one-way. No page code ever receives a draft, text selection, or send callback. */
export function siteSuggestion(
  target: Element,
  point?: { x: number; y: number }
): ElementAnchor['siteSuggestion'] {
  const raw = target.getAttribute('data-wework-annotation')
  if (!raw || raw.length > 16384 || !/^https?:$/.test(location.protocol)) return
  try {
    const value = JSON.parse(raw)
    const rect = target.getBoundingClientRect()
    if (!value || typeof value !== 'object' || !rect.width || !rect.height) return
    let chosen = value
    let coords
    if (Array.isArray(value.points)) {
      if (!point) return
      let nearest = 16
      chosen = null
      for (const item of value.points.slice(0, 256)) {
        if (
          !item ||
          !Number.isFinite(item.x) ||
          !Number.isFinite(item.y) ||
          item.x < 0 ||
          item.y < 0 ||
          item.x > 1 ||
          item.y > 1
        )
          continue
        const distance = Math.hypot(
          rect.x + rect.width * item.x - point.x,
          rect.y + rect.height * item.y - point.y
        )
        if (distance < nearest) {
          chosen = item
          nearest = distance
          coords = { x: item.x, y: item.y }
        }
      }
    }
    if (typeof chosen?.label !== 'string' || typeof chosen.suggestion !== 'string') return
    return {
      origin: location.origin,
      label: chosen.label.slice(0, 120),
      suggestion: chosen.suggestion.slice(0, 512),
      point: coords,
    }
  } catch {
    return
  }
}
