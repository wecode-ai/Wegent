// Distances are measured between the centers of the regular thumb and the ∞ button.
const radius = 14
const restingGap = 35
const travel = 26
const contactGap = 32
const closestGap = restingGap - travel * (1 - 0.44)

export function pullGap(progress: number) {
  return restingGap - travel * progress * (1 - 0.44 * progress)
}

export function pullContact(gap: number) {
  return Math.min(1, Math.max(0, (contactGap - gap) / (contactGap - closestGap)))
}

function circle(x: number, r: number) {
  return `M${x} ${-r}a${r} ${r} 0 1 1 0 ${2 * r}a${r} ${r} 0 1 1 0 ${-2 * r}Z`
}

// Draw the two outside arcs and join their tangents with a curved neck.
// Keeping the same segment types through the merge lets CSS interpolate the last stretch.
export function pullLensPath(gap: number) {
  const blend = pullContact(gap) * Math.min(1, gap / (closestGap - 1))
  const left = radius * (1 + 0.12 * blend)
  const right = radius * (1 - 0.095 * blend)
  if (gap >= left + right) return circle(-gap, left) + circle(0, right)

  const sin = (gap / (left + right)) ** 2
  const cos = Math.sqrt(1 - sin * sin)
  const x1 = -gap + left * sin
  const x2 = -right * sin
  const y1 = left * cos
  const y2 = right * cos
  const dx = (x2 - x1) / 2
  const dy = (dx * sin) / cos
  return [
    `M${x1} ${-y1}`,
    `C${x1 + dx} ${-y1 + dy} ${x2 - dx} ${-y2 + dy} ${x2} ${-y2}`,
    `A${right} ${right} 0 1 1 ${x2} ${y2}`,
    `C${x2 - dx} ${y2 - dy} ${x1 + dx} ${y1 - dy} ${x1} ${y1}`,
    `A${left} ${left} 0 1 1 ${x1} ${-y1}Z`,
  ].join(' ')
}
