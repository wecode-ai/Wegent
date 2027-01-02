// A snapshot keeps its front page separate: only its first turn can be
// replaced by the next history response. Older snapshots stay immutable.
type Chunk<T> =
  | { size: number; level: number; rows: T[]; start: number }
  | { size: number; level: number; left: Chunk<T>; right: Chunk<T> }

interface Pages<T> {
  front: T[]
  suffix: Chunk<T>[]
  offset: number
}

const snapshots = new WeakMap<unknown[], Pages<unknown>>()
// Retain the shared pages, not the prior view. A chain of views would keep
// obsolete projections and every intermediate append alive.
const appends = new WeakMap<unknown[], { base: Pages<unknown> | unknown[]; tail: unknown[] }>()
const stableViews = new WeakMap<Pages<unknown>, unknown[]>()
const identities = new WeakMap<object, object>()

/** A live view and its sealed prefix share an identity without retaining either view. */
export function historyIdentity(rows: unknown[]): object {
  const key = snapshots.get(rows) ?? rows
  let identity = identities.get(key)
  if (!identity) {
    identity = {}
    identities.set(key, identity)
  }
  return identity
}

/** Net shift of retained rows from prepends, independent of live appends.
 * A rebuilt projection can start a new origin, so callers must verify row identity.
 */
export function historyPrependOffset(rows: unknown[]): number {
  return snapshots.get(rows)?.offset ?? 0
}

// Merge equal-size groups of pages like carries in a binary counter. At
// most one tree per level is retained. No individual row changes owners.
function retainSuffix<T>(rows: T[], replaced: number): Chunk<T>[] {
  const previous = snapshots.get(rows) as Pages<T> | undefined
  const front = previous?.front ?? rows
  const suffix = previous?.suffix.slice() ?? []
  if (front.length === replaced) return suffix
  // Appending a live turn can leave the entire initial transcript in front.
  // Keep only the visible range, even when a suffix already exists.
  let chunk: Chunk<T> = { rows: front, start: replaced, size: front.length - replaced, level: 0 }
  while (suffix.at(-1)?.level === chunk.level) {
    const right = suffix.pop()!
    chunk = { left: chunk, right, size: chunk.size + right.size, level: chunk.level + 1 }
  }
  suffix.push(chunk)
  return suffix
}

function* leaves<T>(pages: Pages<T>) {
  yield { rows: pages.front, start: 0, size: pages.front.length }
  const stack = pages.suffix.slice()
  while (stack.length) {
    const chunk = stack.pop()!
    if ('rows' in chunk) yield chunk
    else stack.push(chunk.right, chunk.left)
  }
}

function* values<T>(pages: Pages<T>): Generator<T> {
  for (const { rows, start, size } of leaves(pages))
    for (let i = start; i < start + size; i++) yield rows[i]
}

function readRow<T>({ front, suffix }: Pages<T>, index: number): T | undefined {
  if (index < front.length) return front[index]
  index -= front.length
  for (let i = suffix.length - 1; i >= 0; i--) {
    let chunk = suffix[i]
    if (index >= chunk.size) {
      index -= chunk.size
      continue
    }
    while ('left' in chunk) {
      if (index < chunk.left.size) chunk = chunk.left
      else {
        index -= chunk.left.size
        chunk = chunk.right
      }
    }
    return chunk.rows[chunk.start + index]
  }
}

// Full reads use dense leaves. Avoid thousands of index traps on a render.
function readers<T>(pages: Pages<T>, view: T[]) {
  type Visit<R> = (value: T, index: number, array: T[]) => R
  const bind = <R>(fn: Visit<R>, receiver: unknown) =>
    receiver === undefined ? fn : fn.bind(receiver)
  function forEach(fn: Visit<void>, receiver?: unknown) {
    const visit = bind(fn, receiver)
    let index = 0
    for (const { rows, start, size } of leaves(pages))
      for (let i = start; i < start + size; i++, index++) visit(rows[i], index, view)
  }
  function findIndex(test: Visit<unknown>, receiver?: unknown) {
    const visit = bind(test, receiver)
    let index = 0
    for (const { rows, start, size } of leaves(pages)) {
      for (let i = start; i < start + size; i++, index++)
        if (visit(rows[i], index, view)) return index
    }
    return -1
  }
  return {
    [Symbol.iterator]: () => values(pages),
    forEach,
    findIndex,
    find(test: Visit<unknown>, receiver?: unknown) {
      const index = findIndex(test, receiver)
      return index < 0 ? undefined : readRow(pages, index)
    },
    some: (test: Visit<unknown>, receiver?: unknown) => findIndex(test, receiver) >= 0,
    map<U>(fn: Visit<U>, receiver?: unknown) {
      const visit = bind(fn, receiver)
      const result = new Array<U>(view.length)
      let index = 0
      for (const { rows, start, size } of leaves(pages))
        for (let i = start; i < start + size; i++, index++)
          result[index] = visit(rows[i], index, view)
      return result
    },
    flatMap<U>(fn: Visit<U | U[]>, receiver?: unknown) {
      const visit = bind(fn, receiver)
      const result: U[] = []
      let index = 0
      for (const { rows, start, size } of leaves(pages)) {
        for (let i = start; i < start + size; i++, index++) {
          const mapped = visit(rows[i], index, view)
          if (Array.isArray(mapped)) {
            for (let j = 0; j < mapped.length; j++) if (j in mapped) result.push(mapped[j])
          } else result.push(mapped)
        }
      }
      return result
    },
    filter(fn: Visit<unknown>, receiver?: unknown) {
      const visit = bind(fn, receiver)
      const result: T[] = []
      let index = 0
      for (const { rows, start, size } of leaves(pages))
        for (let i = start; i < start + size; i++, index++)
          if (visit(rows[i], index, view)) result.push(rows[i])
      return result
    },
  }
}

// Materialize a writable array when an edit cannot reuse the page structure.
export function copyHistory<T>(items: T[]): T[] {
  return snapshots.has(items) ? items.map(item => item) : items.slice()
}

export function lastHistoryIndex<T>(
  items: T[],
  matches: (item: T, index: number) => boolean
): number {
  const pages = snapshots.get(items) as Pages<T> | undefined
  if (!pages) {
    for (let i = items.length - 1; i >= 0; i--) if (matches(items[i], i)) return i
    return -1
  }
  const stack = pages.suffix.slice().reverse()
  let index = items.length
  while (stack.length) {
    const chunk = stack.pop()!
    if ('rows' in chunk) {
      for (let i = chunk.start + chunk.size - 1; i >= chunk.start; i--)
        if (matches(chunk.rows[i], --index)) return index
    } else stack.push(chunk.left, chunk.right)
  }
  return lastHistoryIndex(pages.front, matches)
}

function indexOfKey(key: string | symbol): number {
  if (typeof key !== 'string') return -1
  const index = Number(key)
  return Number.isInteger(index) && index >= 0 && String(index) === key ? index : -1
}

/**
 * The first turn's rows always fit in the front page. All other rows are shared.
 * Keep the immutable view local to the renderer. Use copyHistory for a writable
 * array or when a boundary needs a structured clone.
 */
export function prependHistory<T>(front: T[], previous: T[], replaced: number): T[] {
  if (previous.length === replaced) return front
  const offset = historyPrependOffset(previous) + front.length - replaced
  return historyView(
    { front, suffix: retainSuffix(previous, replaced), offset },
    front.length + previous.length - replaced
  )
}

// Bound the copy on a carry while keeping full list reads on dense arrays.
const MAX_DENSE_ROWS = 32

// Keep the active row separate. When the next turn starts, fold the previous
// row into the same balanced chunks used by older pages, from the other end.
export function appendHistory<T>(previous: T[], rows: T[]): T[] {
  if (!rows.length) return previous
  if (!previous.length) return rows
  const pages = snapshots.get(previous) as Pages<T> | undefined
  const suffix: Chunk<T>[] = [{ rows, start: 0, size: rows.length, level: 0 }]
  if (pages?.suffix.length) {
    let right = pages.suffix[0]
    let offset = 1
    while (pages.suffix[offset]?.level === right.level) {
      const left = pages.suffix[offset++]
      const size = left.size + right.size
      const level = right.level + 1
      // Never copy the hidden portion of a page split by a late prompt.
      right =
        size <= MAX_DENSE_ROWS &&
        'rows' in left &&
        'rows' in right &&
        left.size === left.rows.length &&
        right.size === right.rows.length
          ? { rows: left.rows.concat(right.rows), start: 0, size, level }
          : { left, right, size, level }
    }
    suffix.push(right, ...pages.suffix.slice(offset))
  }
  const view = historyView(
    { front: pages?.front ?? previous, suffix, offset: pages?.offset ?? 0 },
    previous.length + rows.length
  )
  appends.set(view, { base: pages ?? previous, tail: rows })
  return view
}

/** Split a renderer snapshot at the immutable boundary shared by successive live updates. */
export function historyParts<T>(rows: T[]): { history: T[]; tail: T[] } {
  const parts = appends.get(rows) as { base: Pages<T> | T[]; tail: T[] } | undefined
  if (!parts) return { history: rows, tail: [] }
  const { base, tail } = parts
  if (Array.isArray(base)) return { history: base, tail }
  let history = stableViews.get(base) as T[] | undefined
  if (!history) {
    history = historyView(base, rows.length - tail.length)
    stableViews.set(base, history)
  }
  return { history, tail }
}

/** Keep both hits and misses for an immutable prefix, including assistant-only pages. */
export function createLastHistoryIndex<T>(matches: (row: T) => boolean) {
  return lastHistoryLookup(matches, new WeakMap())
}

function lastHistoryLookup<T>(
  matches: (row: T) => boolean,
  batches: WeakMap<T[] | Chunk<T>, number>
) {
  // Prepending replaces the front page but retains the suffix. Cache positions
  // relative to each immutable chunk so offsets can change between pages.
  function latestInChunk(chunk: Chunk<T>): number {
    const cached = batches.get(chunk)
    if (cached !== undefined) return cached
    let index = -1
    if ('rows' in chunk) {
      const { rows, start, size } = chunk
      const last = batches.get(rows)
      if (last !== undefined && last < start + size) {
        if (last >= start) index = last - start
      } else {
        for (let i = size - 1; i >= 0; i--) {
          if (matches(rows[start + i])) {
            index = i
            break
          }
        }
      }
    } else {
      const right = latestInChunk(chunk.right)
      index = right >= 0 ? chunk.left.size + right : latestInChunk(chunk.left)
    }
    batches.set(chunk, index)
    return index
  }
  function latestInPages(pages: Pages<T>, length: number): number {
    for (const chunk of pages.suffix) {
      length -= chunk.size
      const index = latestInChunk(chunk)
      if (index >= 0) return length + index
    }
    return latestIn(pages.front)
  }
  function latestIn(rows: T[]): number {
    if (rows.length <= 1) return rows.length && matches(rows[0]) ? 0 : -1
    const cached = batches.get(rows)
    if (cached !== undefined) return cached
    const pages = snapshots.get(rows) as Pages<T> | undefined
    const index = !pages ? lastHistoryIndex(rows, matches)
      : appends.has(rows) ? lookup(rows) : latestInPages(pages, rows.length)
    batches.set(rows, index)
    return index
  }
  const indices = createHistoryFold<T, number>((rows, previous, history) => {
    const latest = latestIn(rows)
    return latest < 0 ? (previous ?? -1) : history.length - rows.length + latest
  })
  return lookup

  function lookup(rows: T[]): number {
    if (rows.length <= 1) return latestIn(rows)
    // A live hit supersedes every older match, even on a cold snapshot.
    const tail = appends.get(rows)?.tail as T[] | undefined
    if (tail) {
      const latest = latestIn(tail)
      if (latest >= 0) return rows.length - tail.length + latest
    }
    return indices(rows).index
  }
}

// Each projection owns one version per immutable prefix. Replacing a linked
// reply or changing visibility invalidates only the affected portion.
export function createHistoryProjection<T extends object>(
  defaultFilter?: (row: T, original: T) => boolean
) {
  type Filter = (row: T, original: T) => boolean
  type Projection = { edits: ReadonlyMap<number, T>; context?: object; rows?: T[] }
  const projections = new WeakMap<object, Projection>()
  function project(rows: T[], edits: Map<number, T>, visible?: Filter) {
    if (!rows.length || (!visible && !edits.size)) return rows
    const result: T[] = []
    rows.forEach((original, index) => {
      const row = edits.get(index) ?? original
      if (!visible || visible(row, original)) result.push(row)
    })
    return !edits.size && result.length === rows.length ? rows : result
  }
  function prefixFor(history: T[], edits: Map<number, T>, visible?: Filter, context?: object) {
    const key = snapshots.get(history) ?? history
    const cached = projections.get(key)
    if (cached && cached.context === context && cached.edits.size === edits.size) {
      let unchanged = true
      for (const [index, edit] of edits) {
        if (cached.edits.get(index) !== edit) {
          unchanged = false
          break
        }
      }
      if (unchanged) return cached.rows ?? history
    }
    const result = project(history, edits, visible)
    projections.set(key, { edits, context, rows: result === history ? undefined : result })
    return result
  }
  return function apply<U extends T>(
    rows: U[],
    edits: ReadonlyMap<number, U>,
    visibility?: { filter: Filter; context: object; sealedContext: object }
  ): U[] {
    const visible = visibility?.filter ?? defaultFilter
    if (!visible && !edits.size) return rows
    const { history, tail } = historyParts(rows)
    const stable = new Map<number, T>()
    const live = new Map<number, T>()
    for (const [index, edit] of edits) {
      if (index < history.length) stable.set(index, edit)
      else live.set(index - history.length, edit)
    }
    const prefix = prefixFor(history, stable, visible, visibility?.context)
    // Only a context-independent filter can reuse a nested turn's prefix.
    const suffix = !visibility && appends.has(tail)
      ? apply(tail, live)
      : project(tail, live, visible)
    const result = prefix === history && suffix === tail ? rows : appendHistory(prefix, suffix)
    // The next append seals this exact projection, including the tail's context.
    // Store only the identity needed to validate it, never the filter closure.
    if (tail.length) {
      projections.set(snapshots.get(rows)!, {
        edits,
        context: visibility?.sealedContext,
        rows: result === rows ? undefined : result,
      })
    }
    return result as U[]
  }
}

// Keep the visible prefix of a snapshot, splitting only the boundary chunk.
// Older pages replace a whole turn, which can span several projected rows.
export function historyPrefix<T>(rows: T[], count: number, firstTurn?: T[]): T[] {
  if (!count) return []
  if (count === rows.length) return rows
  const pages = snapshots.get(rows) as Pages<T> | undefined
  const front = pages?.front ?? rows
  if (count === front.length) return front
  if (count < front.length) {
    const first = firstTurn ?? [front[0]]
    const start = first.length
    if (count === start) return first
    const chunk = { rows: front, start, size: count - start, level: 0 }
    return historyView({ front: first, suffix: [chunk], offset: pages?.offset ?? 0 }, count)
  }
  const suffix: Chunk<T>[] = []
  let remaining = count - front.length
  const stack = pages!.suffix.slice()
  while (remaining) {
    const chunk = stack.pop()!
    if (remaining >= chunk.size) {
      suffix.push(chunk)
      remaining -= chunk.size
    } else if ('left' in chunk) {
      stack.push(chunk.right, chunk.left)
    } else {
      suffix.push({ ...chunk, size: remaining })
      break
    }
  }
  return historyView({ front, suffix: suffix.reverse(), offset: pages!.offset }, count)
}

export function replaceHistoryRow<T>(previous: T[], index: number, row: T) {
  if (index === 0 && previous.length === 1) return [row]
  const pages = snapshots.get(previous) as Pages<T> | undefined
  if (!pages && previous.length <= MAX_DENSE_ROWS) {
    const next = previous.slice()
    next[index] = row
    return next
  }
  // Edits before the live tail invalidate the shared prefix. Copy only the
  // affected path and leave the new snapshot without an append boundary.
  if (index !== previous.length - 1) return replaceEarlierRow(previous, index, row, pages)
  const prior = appends.get(previous)
  if (pages && prior?.tail.length === 1) {
    const suffix = pages.suffix.slice()
    suffix[0] = { rows: [row], start: 0, size: 1, level: 0 }
    const view = historyView({ front: pages.front, suffix, offset: pages.offset }, previous.length)
    appends.set(view, { base: prior.base, tail: suffix[0].rows })
    return view
  }
  return appendHistory(historyPrefix(previous, index), [row])
}

// An open processing block can precede thousands of finished items. Copy only
// its path, splitting a dense transcript page lazily on its first edit.
function replaceChunkItem<T>(chunk: Chunk<T>, index: number, item: T): Chunk<T> {
  const { size, level } = chunk
  if ('rows' in chunk) {
    if (size <= MAX_DENSE_ROWS) {
      const rows = chunk.rows.slice(chunk.start, chunk.start + size)
      rows[index] = item
      return { rows, start: 0, size, level }
    }
    const middle = Math.floor(size / 2)
    chunk = {
      size,
      level,
      left: { ...chunk, size: middle },
      right: { ...chunk, start: chunk.start + middle, size: size - middle },
    }
  }
  return index < chunk.left.size
    ? { ...chunk, left: replaceChunkItem(chunk.left, index, item) }
    : { ...chunk, right: replaceChunkItem(chunk.right, index - chunk.left.size, item) }
}

function replaceEarlierRow<T>(items: T[], index: number, item: T, pages?: Pages<T>): T[] {
  let front = pages?.front ?? items
  const suffix = pages?.suffix.slice() ?? []
  if (index < front.length) {
    suffix.push({ rows: front, start: 0, size: front.length, level: 0 })
    front = []
  }
  let offset = index - front.length
  for (let i = suffix.length - 1; i >= 0; i--) {
    const chunk = suffix[i]
    if (offset < chunk.size) {
      suffix[i] = replaceChunkItem(chunk, offset, item)
      return historyView({ front, suffix, offset: pages?.offset ?? 0 }, items.length)
    }
    offset -= chunk.size
  }
  throw new RangeError('History row index out of bounds')
}

function historyView<T>(pages: Pages<T>, length: number): T[] {
  // Most streaming revisions only expose the tail. Allocate bound traversal
  // methods once, and only for views that need a full read.
  let methods: ReturnType<typeof readers<T>> | undefined
  const view: T[] = new Proxy<T[]>([], {
    get(target, key, receiver) {
      if (key === 'length') return length
      if (key === 'at') return Array.prototype.at
      const index = indexOfKey(key)
      if (index >= 0) {
        const tail = pages.suffix[0]
        if (index === length - 1 && tail && 'rows' in tail)
          return tail.rows[tail.start + tail.size - 1]
        return readRow(pages, index)
      }
      methods ??= readers(pages, view)
      if (Object.hasOwn(methods, key)) return methods[key as keyof typeof methods]
      return Reflect.get(target, key, receiver)
    },
    has(target, key) {
      const index = indexOfKey(key)
      return index >= 0 ? index < length : Reflect.has(target, key)
    },
    ownKeys() {
      return [...Array.from({ length }, (_, index) => String(index)), 'length']
    },
    getOwnPropertyDescriptor(target, key) {
      if (key === 'length')
        return { ...Reflect.getOwnPropertyDescriptor(target, key), value: length }
      const index = indexOfKey(key)
      if (index < 0 || index >= length) return undefined
      return { value: readRow(pages, index), enumerable: true, configurable: true }
    },
    set: () => false,
    defineProperty: () => false,
    deleteProperty: () => false,
  })
  snapshots.set(view, pages)
  return view
}

/** Reuse immutable page selections when a streaming update replaces only the live tail. */
export function createHistorySelection<T>(
  matches: (row: T) => boolean,
  trackLast?: (row: T) => boolean
) {
  // Seed hits and misses while visiting each immutable batch. The last-match
  // lookup can then reuse the same chunk offsets without another row scan.
  const batches = trackLast && new WeakMap<T[] | Chunk<T>, number>()
  const lastIndex = trackLast && batches && lastHistoryLookup(trackLast, batches)
  const selected = new WeakMap<T[], number[]>()
  const empty = new WeakSet<Chunk<T>>()

  function indices(rows: T[]) {
    const cached = selected.get(rows)
    if (cached) return cached
    const result: number[] = []
    let last = -1
    rows.forEach((row, index) => {
      if (matches(row)) result.push(index)
      if (trackLast?.(row)) last = index
    })
    batches?.set(rows, last)
    selected.set(rows, result)
    return result
  }

  return function visit<U extends T>(rows: U[], callback: (row: U, index: number) => void) {
    function visitRows(source: U[], offset: number): boolean {
      const pages = snapshots.get(source) as Pages<U> | undefined
      const front = pages?.front ?? source
      const hits = indices(front)
      for (const index of hits) callback(front[index], offset + index)
      let found = hits.length > 0
      if (!pages) return found
      offset += front.length
      for (let i = pages.suffix.length - 1; i >= 0; i--) {
        const chunk = pages.suffix[i]
        if (visitChunk(chunk, offset)) found = true
        offset += chunk.size
      }
      return found
    }

    function visitChunk(chunk: Chunk<U>, offset: number): boolean {
      if (empty.has(chunk)) return false
      let found = false
      // A complete turn may itself share pages across live updates.
      if ('rows' in chunk && chunk.start === 0 && chunk.size === chunk.rows.length) {
        found = visitRows(chunk.rows, offset)
      } else if ('rows' in chunk) {
        for (const index of indices(chunk.rows)) {
          if (index < chunk.start || index >= chunk.start + chunk.size) continue
          callback(chunk.rows[index], offset + index - chunk.start)
          found = true
        }
      } else {
        const left = visitChunk(chunk.left, offset)
        found = visitChunk(chunk.right, offset + chunk.left.size) || left
      }
      if (!found) empty.add(chunk)
      return found
    }

    visitRows(rows, 0)
    return lastIndex?.(rows) ?? -1
  }
}

/** Extend a derived index only when a live tail becomes shared history.
 * Keep the sealed index, never a chain of previous snapshots or pending folds.
 */
export function createHistoryFold<T, I>(
  extend: (rows: T[], previous: I | undefined, history: T[]) => I
) {
  const pages = new WeakMap<object, { index: I; pending?: T[] }>()
  return (rows: T[]) => {
    const { history, tail } = historyParts(rows)
    const base = snapshots.get(history) ?? history
    const cached = pages.get(base)
    let index: I
    if (!cached) index = extend(history, undefined, history)
    else if (cached.pending) index = extend(cached.pending, cached.index, history)
    else index = cached.index
    if (!cached || cached.pending) pages.set(base, { index })
    const snapshot = snapshots.get(rows)
    if (tail.length && snapshot && !pages.has(snapshot))
      pages.set(snapshot, { index, pending: tail })
    return { index, history, tail }
  }
}
