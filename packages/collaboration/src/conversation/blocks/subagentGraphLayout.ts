interface Point {
  x: number
  y: number
}

// Offset the quadratic control point along the normal. The midpoint bows
// by 10% of the link length, capped at 24px to stay within the canvas padding.
function edgePath(x1: number, y1: number, x2: number, y2: number) {
  const dx = x2 - x1
  const dy = y2 - y1
  const bend = Math.min(0.2, 48 / Math.hypot(dx, dy))
  const cx = (x1 + x2) / 2 - dy * bend
  const cy = (y1 + y2) / 2 + dx * bend
  return `M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}`
}

// The collector inserts parents before their children. Reserve a contiguous
// arc for each branch so descendants stay together, even after a resume.
export function subagentGraphLayout(count: number, parents?: ReadonlyMap<number, number>) {
  const leaves = new Map<number, number>()
  let total = count
  if (parents) {
    for (const [child, parent] of Array.from(parents).reverse()) {
      if (!leaves.has(parent)) total--
      leaves.set(parent, (leaves.get(parent) ?? 0) + (leaves.get(child) ?? 1))
    }
  }

  const roots = count - (parents?.size ?? 0)
  const step = (roots === 1 ? Math.PI * 0.75 : 2 * Math.PI) / total
  const radius = Math.max(132, 52 / Math.sin(step / 2))
  const hub = { x: 0, y: 0, depth: 0, next: 0 }
  const points: (Point & { depth: number; next: number })[] = []
  let left = 0
  let right = 0
  let top = 0
  let bottom = 0

  for (let i = 0; i < count; i++) {
    const parent = parents?.get(i)
    const origin = parent === undefined ? hub : points[parent]
    const depth = origin.depth + 1
    const start = origin.next
    const span = leaves.get(i) ?? 1
    origin.next += span
    const angle =
      roots === 1
        ? (start + (span - total) / 2) * step
        : (start + (span - 1) / 2) * step + (count <= 2 ? Math.PI / 2 : 0)
    const distance = radius + (depth - 1) * 112
    const x = count === 1 ? distance : distance * Math.sin(angle)
    const y = count === 1 ? 0 : -distance * Math.cos(angle)
    points.push({ x, y, depth, next: start })
    left = Math.min(left, x)
    right = Math.max(right, x)
    top = Math.min(top, y)
    bottom = Math.max(bottom, y)
  }
  const centerX = 48 - left
  const centerY = 48 - top
  return {
    points: points.map((point, index) => {
      const parent = parents?.get(index)
      const origin = parent === undefined ? hub : points[parent]
      const x = centerX + point.x
      const y = centerY + point.y
      return {
        parent,
        left: x,
        top: y,
        path: edgePath(centerX + origin.x, centerY + origin.y, x, y),
      }
    }),
    width: right - left + 96,
    height: bottom - top + 96,
    centerX,
    centerY,
  }
}
