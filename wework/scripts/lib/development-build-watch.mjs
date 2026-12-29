import { fork } from 'node:child_process'
import { existsSync, realpathSync } from 'node:fs'
import { once } from 'node:events'
import path from 'node:path'
import chokidar from 'chokidar'
import { developmentBuildInputs } from './development-build-inputs.mjs'

// Vite and its native plugins retain build state even after bundle.close().
// Wait for process exit so no generation overlaps the next or outlives publication.
export async function buildDevelopmentApp(root, output) {
  const child = fork(new URL('../dev-wework-app-build.mjs', import.meta.url), [output], {
    cwd: root,
    env: { ...process.env, VITE_APP_BASE_PATH: '/wework/app/' },
    execArgv: [],
    windowsHide: true,
  })
  const [code, signal] = await once(child, 'exit')
  if (code !== 0) throw new Error(`Wework Vite build failed (${signal ?? 'exit ' + code})`)
}

export function watchDevelopmentDirectory(
  directory,
  { recursive, ignored },
  notify,
  createWatcher = chokidar.watch
) {
  const roots = [directory, realpathSync(directory)]
  const watcher = createWatcher(directory, {
    ignoreInitial: true,
    depth: recursive ? undefined : 0,
    ignored,
    // macOS directory events can stop arriving after atomic editor saves.
    // Set both options: Chokidar 3 selects FSEvents before reading its polling env override.
    ...(process.platform === 'darwin'
      ? { useFsEvents: false, usePolling: true, interval: 1000, binaryInterval: 1000 }
      : {}),
  })
  watcher.on('all', (event, filename) => notify(event, path.relative(directory, filename)))
  // Node-backed normalized change events are throttled for 50 ms. Preserve
  // raw edits as well; the input snapshot deduplicates repeated notifications.
  watcher.on('raw', (event, filename, details) => {
    const changed = rawNotificationPath(filename, details?.watchedPath)
    if (!changed) return
    const relative = roots
      .map(root => path.relative(root, changed))
      .find(
        value => value !== '..' && !value.startsWith(`..${path.sep}`) && !path.isAbsolute(value)
      )
    if (relative !== undefined)
      notify(event, filename ? relative || path.basename(directory) : undefined)
  })
  return {
    ready: once(watcher, 'ready'),
    on: (...args) => watcher.on(...args),
    close: () => watcher.close(),
  }
}

function rawNotificationPath(filename, watched) {
  const name = filename == null ? undefined : String(filename)
  if (!watched) return name && path.isAbsolute(name) ? name : undefined
  if (!name || path.basename(watched) === name) return watched
  return path.resolve(watched, name)
}

/** Serialize fresh builds so emitted asset references never cross build generations. */
export async function watchDevelopmentBuild({
  directories,
  files,
  ignored = [],
  build,
  onError,
  debounceMs = 350,
  watchDirectory = watchDevelopmentDirectory,
}) {
  const watchers = []
  let closed = false
  let pending = false
  let timer
  let running
  const excluded = (filename, directory) =>
    ignored.some(root => filename === root || filename.startsWith(`${root}${path.sep}`)) ||
    path
      .relative(directory, filename)
      .split(path.sep)
      .some(part => ['node_modules', '.git', 'dist'].includes(part))
  let inputChanged
  const drain = async () => {
    do {
      pending = false
      try {
        await build()
      } catch (error) {
        onError(error)
      }
    } while (pending && !closed)
  }
  // The parent rename can arrive before the new directory is populated and
  // before its recursive subscription exists. Snapshot once the burst settles.
  const notified = new Map()
  let forceBuild = false
  let deadline
  const flush = () => {
    deadline = undefined
    let changed = forceBuild || pending
    forceBuild = false
    for (const [filename, directory] of notified) {
      try {
        if (inputChanged(filename, directory)) changed = true
      } catch (error) {
        onError(error)
      }
    }
    notified.clear()
    if (!changed) return
    if (running) {
      pending = true
      return
    }
    running = drain().finally(() => {
      running = undefined
    })
  }
  const schedule = () => {
    if (closed) return
    clearTimeout(timer)
    // Bound both path storage and latency during sustained edits.
    const now = performance.now()
    deadline ??= now + debounceMs * 4
    if (notified.size >= 256) return flush()
    timer = setTimeout(flush, Math.max(0, Math.min(debounceMs, deadline - now)))
  }
  const observe = (directory, recursive, accept) => {
    if (!existsSync(directory)) return
    const watcher = watchDirectory(
      directory,
      {
        recursive,
        ignored: filename => excluded(path.resolve(filename), directory),
      },
      (_event, filename) => {
        // The initial build reads all inputs after subscriptions become ready.
        if (closed || !inputChanged) return
        if (!filename) {
          forceBuild = true
          return schedule()
        }
        const name = String(filename)
        const resolved =
          recursive && name === path.basename(directory) ? directory : path.resolve(directory, name)
        if (excluded(resolved, directory) || !accept(resolved)) return
        notified.set(resolved, directory)
        schedule()
      }
    )
    watcher.on('error', onError)
    watchers.push(watcher)
  }
  for (const directory of directories) observe(directory, true, () => true)
  const parents = new Map()
  for (const file of files) {
    const parent = path.dirname(file)
    const names = parents.get(parent) ?? new Set()
    names.add(file)
    parents.set(parent, names)
  }
  for (const [parent, names] of parents) observe(parent, false, filename => names.has(filename))
  try {
    await Promise.all(watchers.map(watcher => watcher.ready))
    inputChanged = developmentBuildInputs({ directories, files, excluded })
    running = build()
    await running
  } catch (error) {
    await Promise.all(watchers.map(watcher => watcher.close()))
    throw error
  } finally {
    running = undefined
  }
  if (pending) schedule()
  return {
    async close() {
      closed = true
      notified.clear()
      clearTimeout(timer)
      await Promise.all(watchers.map(watcher => watcher.close()))
      await running
    },
  }
}
