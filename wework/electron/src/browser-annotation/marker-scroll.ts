type Point = { x: number; y: number }
type Shift = {
  origin: Point
  read: () => Point
  movement: MarkerMovement
  scope: PinScope
}
type Position = {
  box: Shift
  contents: Shift
  absolute: Shift
  matrix?: DOMMatrixReadOnly
  slotted: boolean
}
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

// A static body may be reported as offsetParent even when it does not
// position the element. Slots may also hide a block in a shadow tree.
function establishesContainingBlock(style: CSSStyleDeclaration) {
  if (style.display === 'contents') return false
  if (style.position !== 'static') return true
  return (
    style.transform !== 'none' ||
    style.translate !== 'none' ||
    style.rotate !== 'none' ||
    style.scale !== 'none' ||
    style.perspective !== 'none' ||
    style.filter !== 'none' ||
    style.backdropFilter !== 'none' ||
    style.transformStyle === 'preserve-3d' ||
    style.contentVisibility === 'auto' ||
    /\b(layout|paint|strict|content)\b/.test(style.contain) ||
    /(?:^|,\s*)(?:transform|translate|rotate|scale|perspective|filter|backdrop-filter|transform-style|contain)(?:,|$)/.test(
      style.willChange
    )
  )
}

// Mirror the scroll hierarchy. Each layer contributes only its local offset.
// Left/top clamping drops the corresponding axis throughout the parent chain.
export class MarkerMovement {
  private readonly children: MarkerMovement[] = []
  private readonly layers: HTMLElement[] = []
  private readonly markers: Marker[] = []
  private readonly offset = { x: 0, y: 0 }
  private start = 0
  private end = 0

  constructor(
    private readonly root: HTMLElement,
    private readonly takeLayer: () => HTMLElement,
    private readonly parent?: MarkerMovement
  ) {
    parent?.children.push(this)
  }

  private layer(index: number): HTMLElement {
    if (index === 3) return this.root
    if (!this.layers[index]) {
      const parent = this.parent?.layer(index) ?? this.root
      const node = this.takeLayer()
      this.layers[index] = node
      this.translate(node, index)
      if (node.parentNode !== parent) parent.append(node)
    }
    return this.layers[index]
  }

  private translate(layer: HTMLElement, index: number) {
    const x = index & 1 ? 0 : this.offset.x
    const y = index & 2 ? 0 : this.offset.y
    layer.style.transform = `translate3d(${x}px, ${y}px, 0)`
  }

  add(outlines: HTMLElement, marker?: Marker) {
    if (outlines.hasChildNodes() && outlines.parentNode !== this.layer(0))
      this.layer(0).append(outlines)
    if (marker) this.markers.push(marker)
  }

  place({ button, x, y }: Marker, left: boolean, top: boolean) {
    const layer = this.layer(Number(left) + 2 * Number(top))
    button.style.left = (left ? EDGE : x) + 'px'
    button.style.top = (top ? EDGE : y) + 'px'
    if (button.parentNode !== layer) layer.append(button)
  }

  // Depth-first order gives the buttons below each scroller a single interval.
  prepare(buttons: Button[]) {
    this.start = buttons.length
    for (const marker of this.markers) buttons.push({ marker, movement: this })
    this.markers.length = 0
    for (const child of this.children) child.prepare(buttons)
    this.end = buttons.length
  }

  shift(x: number, y: number, edges: Edges[]) {
    this.offset.x += x
    this.offset.y += y
    this.layers.forEach((layer, index) => this.translate(layer, index))
    if (this.start === this.end) return
    edges[this.start].change(x, y)
    edges[this.end]?.change(-x, -y)
  }
}

type Button = { marker: Marker; movement: MarkerMovement }

// Track the closest button on either side of each edge in a balanced tree.
// Queue only interval endpoints. A single prefix sum then combines overlapping
// scrolls, skipping entire subtrees when no button crosses an edge.
class Edges {
  private readonly left?: Edges
  private readonly right?: Edges
  private readonly button?: Button
  private readonly delta = { x: 0, y: 0 }
  private readonly offset = { x: 0, y: 0 }
  private readonly clipped = { x: -Infinity, y: -Infinity }
  private readonly free = { x: Infinity, y: Infinity }
  private dirty = false

  constructor(
    buttons: Button[],
    edges: Edges[],
    start = 0,
    end = buttons.length,
    private readonly parent?: Edges
  ) {
    if (end - start === 1) {
      this.button = buttons[start]
      edges.push(this)
      this.place(this.button)
    } else {
      const mid = (start + end) >>> 1
      this.left = new Edges(buttons, edges, start, mid, this)
      this.right = new Edges(buttons, edges, mid, end, this)
      this.merge(this.left, this.right)
    }
  }

  private place({ marker, movement }: Button) {
    for (const axis of ['x', 'y'] as const) {
      const value = marker[axis] + this.offset[axis]
      this.clipped[axis] = value < EDGE ? value : -Infinity
      this.free[axis] = value < EDGE ? Infinity : value
    }
    movement.place(marker, this.free.x === Infinity, this.free.y === Infinity)
  }

  private merge(left: Edges, right: Edges) {
    for (const axis of ['x', 'y'] as const) {
      this.clipped[axis] = Math.max(left.clipped[axis], right.clipped[axis])
      this.free[axis] = Math.min(left.free[axis], right.free[axis])
      this.offset[axis] = 0
    }
  }

  change(x: number, y: number) {
    this.delta.x += x
    this.delta.y += y
    if (this.dirty) return
    this.dirty = true
    for (let node = this.parent; node && !node.dirty; node = node.parent) node.dirty = true
  }

  apply(cursor = { x: 0, y: 0 }, inheritedX = 0, inheritedY = 0) {
    if (this.button && this.dirty) {
      cursor.x += this.delta.x
      cursor.y += this.delta.y
      this.delta.x = this.delta.y = 0
    }
    // A pending endpoint changes the prefix during traversal. Only apply
    // that prefix where it is constant, never again at an ancestor.
    const deferredX = this.offset.x + inheritedX
    const deferredY = this.offset.y + inheritedY
    const uniform = !this.dirty || this.button !== undefined
    let changed = false
    for (const axis of ['x', 'y'] as const) {
      const shift = (uniform ? cursor[axis] : 0) + (axis === 'x' ? inheritedX : inheritedY)
      this.offset[axis] += shift
      this.clipped[axis] += shift
      this.free[axis] += shift
      if (this.clipped[axis] >= EDGE || this.free[axis] < EDGE) changed = true
    }
    if (this.left && this.right && (this.dirty || changed)) {
      this.left.apply(cursor, deferredX, deferredY)
      this.right.apply(cursor, deferredX, deferredY)
      this.merge(this.left, this.right)
    } else if (this.button && changed) this.place(this.button)
    this.dirty = false
  }
}

// Store each visible pin only at its nearest scroller. Link a nested scope
// into its parent only while it has visible pins anywhere below it.
class PinScope {
  readonly visible = new Set<Shift | PinScope>()

  constructor(private readonly parent?: PinScope) {}

  show(item: Shift | PinScope) {
    if (!this.visible.size) this.parent?.show(this)
    this.visible.add(item)
  }

  hide(item: Shift | PinScope) {
    if (!this.visible.delete(item)) return false
    if (!this.visible.size) this.parent?.hide(this)
    return true
  }
}

// A scroll moves every marker in the same coordinate space by the same amount.
// Accumulate related displacements before writing the shared transforms.
export class MarkerScroll {
  private readonly sources = new Map<EventTarget, Shift>()
  private readonly positions = new Map<Element, Position>()
  private readonly pinned = new Map<Element, Shift>()
  private readonly scrolled = new Set<PinScope>()
  private readonly pending = new Set<Shift>()
  private readonly roots: MarkerMovement[] = []
  private readonly layers: HTMLElement[]
  private used = 0
  private readonly edges: Edges[] = []
  private tree?: Edges
  private readonly shadowRoots = new Set<ShadowRoot>()
  private readonly assignments = new Map<Element, HTMLSlotElement | null>()
  private readonly slots = new Map<HTMLSlotElement, Set<Element>>()
  private readonly waiting = new Map<ShadowRoot, Map<string, Element>>()
  private readonly waitingNames = new Map<Element, string>()
  private readonly manualChanges = new Set<HTMLSlotElement>()
  private readonly checked = new Set<Element>()
  private readonly onSlotChange = (event: Event) => {
    const slot = event.target
    if (!(slot instanceof HTMLSlotElement)) return
    const root = slot.getRootNode()
    if (root instanceof ShadowRoot && root.slotAssignment === 'manual') {
      // Manual assignments have no name lookup. Collapse changes for each
      // slot before checking the final assignments for this frame.
      this.manualChanges.add(slot)
      this.schedule()
      return
    }
    if (event.currentTarget instanceof ShadowRoot) {
      const waiting = this.waiting.get(event.currentTarget)?.get(slot.name)
      if (waiting?.assignedSlot === slot) this.reflow()
    } else if (this.membersChanged(slot)) this.reflow()
  }

  private membersChanged(slot: HTMLSlotElement) {
    const members = this.slots.get(slot)
    if (members) {
      for (const member of members) if (this.slotChanged(member)) return true
    }
    return false
  }

  private checkManualChanges() {
    for (const slot of this.manualChanges) {
      if (this.membersChanged(slot)) return this.reflow()
      const root = slot.getRootNode()
      if (
        root instanceof ShadowRoot &&
        this.waiting.has(root) &&
        slot.assignedElements().some(member => this.assignments.get(member) === null)
      )
        return this.reflow()
    }
  }
  private readonly onScroll = (event: Event) => this.scroll(event.target)
  private observer?: IntersectionObserver
  private frame?: number

  constructor(
    private readonly layer: HTMLElement,
    previous: MarkerScroll | undefined,
    private readonly reflow: () => void
  ) {
    this.layers = previous?.layer === layer ? previous.layers : []
  }

  // An unassigned text range has no geometry. Only follow paths of comments
  // that are still present and unresolved, never an abandoned wrapper.
  readonly waitForSlot = (target: Element) => {
    let member: Element | null = target
    while (member && !this.checked.has(member)) {
      this.checked.add(member)
      const slot: HTMLSlotElement | null = member.assignedSlot
      const root = member.parentElement?.shadowRoot
      if (root && !slot) {
        this.assignments.set(member, null)
        let names = this.waiting.get(root)
        if (!names) {
          this.waiting.set(root, (names = new Map()))
          root.addEventListener('slotchange', this.onSlotChange)
        }
        if (root.slotAssignment !== 'manual') {
          this.waitingNames.set(member, member.slot)
          names.set(member.slot, member)
        }
        return
      }
      const tree: Node | null = member.parentElement ? null : member.getRootNode()
      member = slot ?? member.parentElement ?? (tree instanceof ShadowRoot ? tree.host : null)
    }
  }

  // Reuse the existing overlay on reflow so unchanged buttons retain focus.
  // Parents are assigned first, even if the scroll hierarchy has changed.
  private readonly takeLayer = () => {
    if (this.used === this.layers.length) {
      const node = document.createElement('div')
      node.style.cssText = 'position:absolute;inset:0;contain:layout'
      this.layers.push(node)
    }
    return this.layers[this.used++]
  }

  dispose() {
    for (const root of this.shadowRoots) root.removeEventListener('scroll', this.onScroll, true)
    for (const slot of this.slots.keys()) slot.removeEventListener('slotchange', this.onSlotChange)
    for (const root of this.waiting.keys())
      root.removeEventListener('slotchange', this.onSlotChange)
    this.observer?.disconnect()
    this.observer = undefined
    if (this.frame !== undefined) cancelAnimationFrame(this.frame)
  }

  private shift(read: () => Point, scope: PinScope, parent?: Shift): Shift {
    const movement = new MarkerMovement(this.layer, this.takeLayer, parent?.movement)
    if (!parent) this.roots.push(movement)
    return { origin: read(), read, movement, scope }
  }

  prepare() {
    const buttons: Button[] = []
    for (const root of this.roots) root.prepare(buttons)
    if (buttons.length) this.tree = new Edges(buttons, this.edges)
    while (this.layers.length > this.used) this.layers.pop()!.remove()
  }

  private position(element: Element, scope: PinScope): Shift {
    const shift = this.shift(() => element.getBoundingClientRect(), scope)
    this.pinned.set(element, shift)
    // Fixed and sticky ancestors can move independently of their scroll roots.
    // Only track those near the viewport, measuring once on either crossing.
    this.observer ??= new IntersectionObserver(entries => {
      if (!this.observer) return
      for (const entry of entries) {
        const target = this.pinned.get(entry.target)!
        if (entry.isIntersecting) target.scope.show(target)
        else if (!target.scope.hide(target)) continue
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
      shift = this.shift(read, new PinScope(parent?.scope), parent)
      this.sources.set(element, shift)
      // Element scroll events do not cross a shadow boundary.
      if (element instanceof Element) {
        const root = element.getRootNode()
        if (root instanceof ShadowRoot && !this.shadowRoots.has(root)) {
          this.shadowRoots.add(root)
          root.addEventListener('scroll', this.onScroll, true)
        }
      }
    }
    return shift
  }

  slotChanged(element: Element) {
    const previous = this.assignments.get(element)
    if (previous === undefined) return false
    const name = this.waitingNames.get(element)
    return previous !== element.assignedSlot || (name !== undefined && name !== element.slot)
  }

  private coordinates(element: Element): Position {
    let position = this.positions.get(element)
    if (!position) {
      const root = element.parentElement ? null : element.getRootNode()
      const slot = element.assignedSlot
      if (slot) {
        this.assignments.set(element, slot)
        // A slot rename reassigns the whole named group. Individual light
        // DOM changes are checked by the page's attribute observer.
        const members = this.slots.get(slot)
        if (!members) {
          this.slots.set(slot, new Set([element]))
          slot.addEventListener('slotchange', this.onSlotChange)
        } else if (element.parentElement?.shadowRoot?.slotAssignment === 'manual')
          members.add(element)
      }
      const parent =
        slot ?? element.parentElement ?? (root instanceof ShadowRoot ? root.host : null)
      const style = getComputedStyle(element)
      const ancestor = parent ? this.coordinates(parent) : undefined
      const matrix = viewportMatrix(style, ancestor?.matrix)
      const inherited = ancestor?.contents ?? this.scroller(window)
      const slotted = Boolean(slot || ancestor?.slotted)
      const absolute = ancestor?.absolute ?? this.scroller(window)
      let box = inherited
      if (style.position === 'absolute') {
        // Follow the containing block, skipping intervening static scrollers.
        box = absolute
      } else if (style.position === 'sticky' || style.position === 'fixed') {
        let scope = inherited.scope
        if (style.position === 'fixed' && !slotted && element instanceof HTMLElement) {
          const block = element.offsetParent
          scope = block ? this.coordinates(block).contents.scope : new PinScope()
        }
        box = this.position(element, scope)
      }
      const scrollable =
        element !== document.scrollingElement &&
        /auto|scroll|hidden/.test(style.overflowX + style.overflowY)
      const contents = scrollable ? this.scroller(element, box, matrix) : box
      position = {
        box,
        matrix,
        contents,
        slotted,
        absolute: contents === absolute || establishesContainingBlock(style) ? contents : absolute,
      }
      this.positions.set(element, position)
    }
    return position
  }

  movement(element: Element, contents: boolean): MarkerMovement {
    const position = this.coordinates(element)
    const source = contents ? position.contents : position.box
    return source.movement
  }

  scroll(target: EventTarget | null) {
    const source = this.sources.get(target instanceof Element ? target : window)
    if (!source) return
    this.pending.add(source)
    this.scrolled.add(source.scope)
    this.schedule()
  }

  private schedule() {
    if (this.frame !== undefined || (!this.pending.size && !this.manualChanges.size)) return
    this.frame = requestAnimationFrame(() => {
      this.frame = undefined
      if (!this.layer.isConnected) return
      if (this.manualChanges.size) {
        this.checkManualChanges()
        this.manualChanges.clear()
      }
      // Set iteration visits added scopes once, even for overlapping scrolls.
      for (const scope of this.scrolled) {
        for (const item of scope.visible) {
          if (item instanceof PinScope) this.scrolled.add(item)
          else this.pending.add(item)
        }
      }
      this.scrolled.clear()
      const updates: Array<() => void> = []
      for (const shift of this.pending) {
        const point = shift.read()
        const x = point.x - shift.origin.x
        const y = point.y - shift.origin.y
        if (!x && !y) continue
        shift.origin = point
        updates.push(() => shift.movement.shift(x, y, this.edges))
      }
      this.pending.clear()
      for (const update of updates) update()
      if (updates.length) this.tree?.apply()
    })
  }
}
