// A box edge belongs to two signed local faces, written in X, Y, Z order.
export const boxEdges = ['+X', '-X', '+Y', '-Y', '+Z', '-Z'].flatMap((face, index, sides) =>
  sides.slice(index - (index % 2) + 2).map(other => face + other)
)

// Before transforms a box is centered at the origin. The varying coordinate
// is zero at the midpoint, and the two fixed coordinates identify the edge.
export function boxEdgeAt(midpoint: number[]) {
  return midpoint
    .map((value, i) => (Math.abs(value) < 1e-7 ? '' : (value > 0 ? '+' : '-') + 'XYZ'[i]))
    .join('')
}
