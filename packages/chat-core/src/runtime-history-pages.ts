// A snapshot keeps its front page separate: only its first turn can be
// replaced by the next history response. Older snapshots stay immutable.
type Chunk<T> =
  | { size: number; level: number; rows: T[]; start: number }
  | { size: number; level: number; left: Chunk<T>; right: Chunk<T> }

interface Pages<T> {
  front: T[]
  suffix: Chunk<T>[]
}

const snapshots = new WeakMap<unknown[], Pages<unknown>>()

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
  return historyView(
    { front, suffix: retainSuffix(previous, replaced) },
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
  return historyView({ front: pages?.front ?? previous, suffix }, previous.length + rows.length)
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
    return historyView({ front: first, suffix: [chunk] }, count)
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
  return historyView({ front, suffix: suffix.reverse() }, count)
}

export function replaceHistoryRow<T>(previous: T[], index: number, row: T) {
  const pages = snapshots.get(previous) as Pages<T> | undefined
  if (!pages && previous.length <= MAX_DENSE_ROWS) {
    const next = previous.slice()
    next[index] = row
    return next
  }
  if (index === previous.length - 1 && pages?.suffix[0]?.size === 1) {
    const suffix = pages.suffix.slice()
    suffix[0] = { rows: [row], start: 0, size: 1, level: 0 }
    return historyView({ front: pages.front, suffix }, previous.length)
  }
  const rows = previous.slice(index)
  rows[0] = row
  return appendHistory(historyPrefix(previous, index), rows)
}

function historyView<T>(pages: Pages<T>, length: number): T[] {
  const view: T[] = new Proxy<T[]>([], {
    get(target, key, receiver) {
      if (key === 'length') return length
      if (Object.hasOwn(methods, key)) return methods[key as keyof typeof methods]
      const index = indexOfKey(key)
      return index >= 0 ? readRow(pages, index) : Reflect.get(target, key, receiver)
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
  const methods = readers(pages, view)
  snapshots.set(view, pages)
  return view
}

/** Reuse immutable page selections when a streaming update replaces only the live tail. */
export function createHistorySelection<T>(matches: (row: T) => boolean) {
  const selected = new WeakMap<T[], number[]>()
  const empty = new WeakSet<Chunk<T>>()

  function indices(rows: T[]) {
    const cached = selected.get(rows)
    if (cached) return cached
    const result: number[] = []
    rows.forEach((row, index) => {
      if (matches(row)) result.push(index)
    })
    selected.set(rows, result)
    return result
  }

  return function visit<U extends T>(rows: U[], callback: (row: U, index: number) => void) {
    const pages = snapshots.get(rows) as Pages<U> | undefined
    const front = pages?.front ?? rows
    for (const index of indices(front)) callback(front[index], index)
    if (!pages) return

    function visitChunk(chunk: Chunk<U>, offset: number): boolean {
      if (empty.has(chunk)) return false
      let found = false
      if ('rows' in chunk) {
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

    let offset = front.length
    for (let i = pages.suffix.length - 1; i >= 0; i--) {
      visitChunk(pages.suffix[i], offset)
      offset += pages.suffix[i].size
    }
  }
}
