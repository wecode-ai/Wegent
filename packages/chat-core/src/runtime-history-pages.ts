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
  // Drop superseded split turns from bounded front pages. The initial
  // transcript may be arbitrarily long, so retain it as a single range.
  const retained = previous && replaced ? front.slice(replaced) : front
  const start = previous ? 0 : replaced
  let chunk: Chunk<T> = { rows: retained, start, size: retained.length - start, level: 0 }
  while (suffix.at(-1)?.level === chunk.level) {
    const right = suffix.pop()!
    chunk = { left: chunk, right, size: chunk.size + right.size, level: chunk.level + 1 }
  }
  suffix.push(chunk)
  return suffix
}

function* leaves<T>(pages: Pages<T>) {
  yield { rows: pages.front, start: 0 }
  const stack = pages.suffix.slice()
  while (stack.length) {
    const chunk = stack.pop()!
    if ('rows' in chunk) yield chunk
    else stack.push(chunk.right, chunk.left)
  }
}

function* values<T>(pages: Pages<T>): Generator<T> {
  for (const { rows, start } of leaves(pages))
    for (let i = start; i < rows.length; i++) yield rows[i]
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
    for (const { rows, start } of leaves(pages))
      for (let i = start; i < rows.length; i++, index++) visit(rows[i], index, view)
  }
  function findIndex(test: Visit<unknown>, receiver?: unknown) {
    const visit = bind(test, receiver)
    let index = 0
    for (const { rows, start } of leaves(pages)) {
      for (let i = start; i < rows.length; i++, index++)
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
      for (const { rows, start } of leaves(pages))
        for (let i = start; i < rows.length; i++, index++)
          result[index] = visit(rows[i], index, view)
      return result
    },
    flatMap<U>(fn: Visit<U | U[]>, receiver?: unknown) {
      const visit = bind(fn, receiver)
      const result: U[] = []
      let index = 0
      for (const { rows, start } of leaves(pages)) {
        for (let i = start; i < rows.length; i++, index++) {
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
      for (const { rows, start } of leaves(pages))
        for (let i = start; i < rows.length; i++, index++)
          if (visit(rows[i], index, view)) result.push(rows[i])
      return result
    },
  }
}

// Live updates need a writable array. Copy dense leaves once at the transition.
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
      for (let i = chunk.rows.length - 1; i >= chunk.start; i--)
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
  const pages = { front, suffix: retainSuffix(previous, replaced) }
  const length = front.length + previous.length - replaced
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
