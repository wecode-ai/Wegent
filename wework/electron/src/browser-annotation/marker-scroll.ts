type Point = { x: number; y: number }
type Shift = {
  origin: Point
  read: () => Point
  parent?: Shift
  movement?: MarkerMovement
  affected: Set<MarkerMovement>
}
type Position = { box: Shift; contents: Shift; matrix?: DOMMatrixReadOnly }
export type Marker = Point & { button: HTMLButtonElement }

// Scroll offsets are local CSS pixels. Compose the linear parts in CSS order,
// ignoring translations and transform origins because we project a displacement.
function viewportMatrix(style: CSSStyleDeclaration, parent?: DOMMatrixReadOnly) {
  const { rotate, scale, transform } = style
  if (rotate === 'none' && scale === 'none' && transform === 'none') return parent
  const local = new DOMMatrix()
  if (rotate !== 'none') {
    const parts = rotate.split(' ')
    const degrees = Number.parseFloat(parts.pop()!)
    if (parts.length === 3) local.rotateAxisAngleSelf(+parts[0], +parts[1], +parts[2], degrees)
    else if (parts[0] === 'x') local.rotateSelf(degrees, 0, 0)
    else if (parts[0] === 'y') local.rotateSelf(0, degrees, 0)
    else local.rotateSelf(degrees)
  }
  if (scale !== 'none') {
    const [x, y = x, z = 1] = scale.split(' ').map(Number)
    local.scaleSelf(x, y, z)
  }
  if (transform !== 'none') local.multiplySelf(new DOMMatrixReadOnly(transform))
  return parent ? parent.multiply(local) : local
}

const EDGE = 4

// Outlines always follow both axes. Buttons can stop at the top, left or
// corner, so share a translation for each combination. Only buttons crossing
// an edge change layers, even when a selection spans hundreds of lines.
export class MarkerMovement {
  private readonly layers: HTMLElement[] = []
  private readonly sorted = { x: [] as Marker[], y: [] as Marker[] }
  private readonly clipped = { x: 0, y: 0 }
  private readonly delta = { x: 0, y: 0 }

  constructor(readonly root: Element) {}

  private layer(index: number) {
    if (!this.layers[index]) {
      while (this.root.childElementCount <= index) {
        const node = document.createElement('div')
        node.style.cssText = 'position:absolute;inset:0;contain:layout'
        this.root.append(node)
      }
      this.layers[index] = this.root.children[index] as HTMLElement
    }
    return this.layers[index]
  }

  add(outlines: HTMLElement, marker?: Marker) {
    if (outlines.hasChildNodes()) {
      const layer = this.layer(0)
      if (outlines.parentNode !== layer) layer.append(outlines)
    }
    if (!marker) return
    this.sorted.x.push(marker)
    this.sorted.y.push(marker)
    if (marker.x < EDGE) this.clipped.x++
    if (marker.y < EDGE) this.clipped.y++
    this.place(marker)
  }

  private place({ button, x, y }: Marker) {
    const left = x + this.delta.x < EDGE
    const top = y + this.delta.y < EDGE
    const layer = this.layer(Number(left) + 2 * Number(top))
    button.style.left = (left ? EDGE : x) + 'px'
    button.style.top = (top ? EDGE : y) + 'px'
    if (button.parentNode !== layer) layer.append(button)
  }

  prepare() {
    this.sorted.x.sort((a, b) => a.x - b.x)
    this.sorted.y.sort((a, b) => a.y - b.y)
    this.apply()
  }

  shift(x: number, y: number) {
    this.delta.x += x
    this.delta.y += y
  }

  apply() {
    for (const axis of ['x', 'y'] as const) {
      const markers = this.sorted[axis]
      const limit = EDGE - this.delta[axis]
      let index = this.clipped[axis]
      while (index && markers[index - 1][axis] >= limit) this.place(markers[--index])
      while (index < markers.length && markers[index][axis] < limit) this.place(markers[index++])
      this.clipped[axis] = index
    }
    this.layers.forEach((layer, index) => {
      const x = index & 1 ? 0 : this.delta.x
      const y = index & 2 ? 0 : this.delta.y
      layer.style.transform = `translate3d(${x}px, ${y}px, 0)`
    })
  }
}

// A scroll moves every marker in the same coordinate space by the same amount.
// Accumulate related displacements before writing the shared transforms.
export class MarkerScroll {
  private readonly sources = new Map<EventTarget, Shift>()
  private readonly positions = new Map<Element, Position>()
  private readonly pinned = new Map<Element, Shift>()
  private readonly visible = new Set<Shift>()
  private readonly pending = new Set<Shift>()
  private readonly movements: MarkerMovement[] = []
  private observer?: IntersectionObserver
  private frame?: number

  constructor(private readonly layer: HTMLElement) {}

  dispose() {
    this.observer?.disconnect()
    this.observer = undefined
    if (this.frame !== undefined) cancelAnimationFrame(this.frame)
  }

  private shift(read: () => Point, parent?: Shift): Shift {
    return { origin: read(), read, parent, affected: new Set() }
  }

  prepare() {
    for (const movement of this.movements) {
      movement.prepare()
      if (!movement.root.parentNode) this.layer.append(movement.root)
    }
    while (this.layer.childElementCount > this.movements.length)
      this.layer.lastElementChild!.remove()
  }

  private position(element: Element): Shift {
    const shift = this.shift(() => element.getBoundingClientRect())
    this.pinned.set(element, shift)
    // Fixed and sticky ancestors can move independently of their scroll roots.
    // Only track those near the viewport, measuring once on either crossing.
    this.observer ??= new IntersectionObserver(entries => {
      if (!this.observer) return
      for (const entry of entries) {
        const target = this.pinned.get(entry.target)!
        if (entry.isIntersecting) this.visible.add(target)
        else if (!this.visible.delete(target)) continue
        this.pending.add(target)
      }
      this.schedule()
    })
    this.observer.observe(element)
    return shift
  }

  private scroller(element: Element | Window, parent?: Shift, matrix?: DOMMatrixReadOnly) {
    let shift = this.sources.get(element)
    if (!shift) {
      const read = () => {
        if (!(element instanceof Element)) return { x: -window.scrollX, y: -window.scrollY }
        const zoom = element.currentCSSZoom
        const x = -element.scrollLeft * zoom
        const y = -element.scrollTop * zoom
        return matrix ? matrix.transformPoint({ x, y, w: 0 }) : { x, y }
      }
      shift = this.shift(read, parent)
      this.sources.set(element, shift)
    }
    return shift
  }

  private coordinates(element: Element): Position {
    let position = this.positions.get(element)
    if (!position) {
      const root = element.parentElement ? null : element.getRootNode()
      const parent =
        element.assignedSlot ??
        element.parentElement ??
        (root instanceof ShadowRoot ? root.host : null)
      const style = getComputedStyle(element)
      const ancestor = parent ? this.coordinates(parent) : undefined
      const matrix = viewportMatrix(style, ancestor?.matrix)
      const box =
        style.position === 'fixed' || style.position === 'sticky'
          ? this.position(element)
          : (ancestor?.contents ?? this.scroller(window))
      const scrollable =
        element !== document.scrollingElement &&
        /auto|scroll|hidden/.test(style.overflowX + style.overflowY)
      position = { box, matrix, contents: scrollable ? this.scroller(element, box, matrix) : box }
      this.positions.set(element, position)
    }
    return position
  }

  movement(element: Element, contents: boolean): MarkerMovement {
    const position = this.coordinates(element)
    const source = contents ? position.contents : position.box
    if (!source.movement) {
      const root = this.layer.children[this.movements.length] ?? document.createElement('div')
      const movement = new MarkerMovement(root)
      this.movements.push(movement)
      source.movement = movement
      for (let shift: Shift | undefined = source; shift; shift = shift.parent)
        shift.affected.add(movement)
    }
    return source.movement
  }

  scroll(target: EventTarget | null) {
    const source = this.sources.get(target instanceof Element ? target : window)
    if (source) this.pending.add(source)
    this.schedule()
  }

  private schedule() {
    if (this.frame !== undefined || !(this.pending.size || this.visible.size)) return
    this.frame = requestAnimationFrame(() => {
      this.frame = undefined
      if (!this.layer.isConnected) return
      for (const shift of this.visible) this.pending.add(shift)
      const updates = new Set<MarkerMovement>()
      for (const shift of this.pending) {
        const point = shift.read()
        const x = point.x - shift.origin.x
        const y = point.y - shift.origin.y
        if (!x && !y) continue
        shift.origin = point
        for (const movement of shift.affected) {
          movement.shift(x, y)
          updates.add(movement)
        }
      }
      this.pending.clear()
      for (const movement of updates) movement.apply()
    })
  }
}
