type Point = { x: number; y: number }
type Shift = { name: string; origin: Point; read: () => Point }
export type MarkerMovement = { x: string; y: string }
type Position = { box: MarkerMovement; contents: MarkerMovement; matrix?: DOMMatrixReadOnly }

const stationary = { x: '0px', y: '0px' }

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

function offset(shift: Shift, parent = stationary): MarkerMovement {
  const axis = (key: keyof Point) => {
    const delta = `var(--${shift.name}-${key})`
    return parent === stationary ? delta : `calc(${parent[key]} + ${delta})`
  }
  return { x: axis('x'), y: axis('y') }
}

// A scroll moves every marker in the same coordinate space by the same amount.
// Share each displacement, including across nested scrollers, until a layout
// change supplies new measured rectangles and scroll origins.
export class MarkerScroll {
  private readonly sources = new Map<EventTarget, Shift>()
  private readonly positions = new Map<Element, Position>()
  private readonly pinned = new Map<Element, Shift>()
  private readonly visible = new Set<Shift>()
  private readonly pending = new Set<Shift>()
  private readonly initial: string[] = []
  private observer?: IntersectionObserver
  private frame?: number

  constructor(private readonly layer: HTMLElement) {}

  dispose() {
    this.observer?.disconnect()
    this.observer = undefined
    if (this.frame !== undefined) cancelAnimationFrame(this.frame)
    this.layer.style.cssText = ''
  }

  private shift(name: string, read: () => Point) {
    this.initial.push(`--${name}-x:0px;--${name}-y:0px;`)
    return { name, origin: read(), read }
  }

  applyOrigins() {
    this.layer.style.cssText = this.initial.join('')
    this.initial.length = 0
  }

  private position(element: Element): MarkerMovement {
    const shift = this.shift('pin-' + this.pinned.size, () => element.getBoundingClientRect())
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
    return offset(shift)
  }

  private scroller(element: Element | Window, parent = stationary, matrix?: DOMMatrixReadOnly) {
    let shift = this.sources.get(element)
    if (!shift) {
      const read = () => {
        if (!(element instanceof Element)) return { x: -window.scrollX, y: -window.scrollY }
        const zoom = element.currentCSSZoom
        const x = -element.scrollLeft * zoom
        const y = -element.scrollTop * zoom
        return matrix ? matrix.transformPoint({ x, y, w: 0 }) : { x, y }
      }
      shift = this.shift('scroll-' + this.sources.size, read)
      this.sources.set(element, shift)
    }
    return offset(shift, parent)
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
    return contents ? position.contents : position.box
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
      const updates = Array.from(this.pending, ({ name, origin, read }) => {
        const point = read()
        return { name, x: point.x - origin.x, y: point.y - origin.y }
      })
      this.pending.clear()
      for (const { name, x, y } of updates) {
        this.layer.style.setProperty(`--${name}-x`, x + 'px')
        this.layer.style.setProperty(`--${name}-y`, y + 'px')
      }
    })
  }
}
