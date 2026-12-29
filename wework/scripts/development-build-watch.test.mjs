// @vitest-environment node

import { mkdtemp, mkdir, open, writeFile, readFile, realpath, rename, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { fstatSync, statSync, writeFileSync } from 'node:fs'
import chokidar from 'chokidar'
import { test, expect, vi, onTestFinished } from 'vitest'
import {
  buildDevelopmentApp,
  watchDevelopmentBuild,
  watchDevelopmentDirectory,
} from './lib/development-build-watch.mjs'

test('rebuilds input edits reported only as a directory-self notification', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'development-build-self-'))
  const source = path.join(root, 'entry.js')
  await writeFile(source, 'one')
  let notify
  const close = vi.fn()
  const watchDirectory = vi.fn((_directory, _options, callback) => {
    notify = callback
    return { on: vi.fn(), once: vi.fn(), close }
  })
  let published
  const onError = vi.fn()
  const build = vi.fn(async () => {
    published = await readFile(source, 'utf8')
  })
  const watcher = await watchDevelopmentBuild({
    directories: [root],
    files: [],
    build,
    onError,
    debounceMs: 20,
    watchDirectory,
  })
  onTestFinished(async () => {
    await watcher.close()
    await rm(root, { recursive: true, force: true })
  })
  expect(published).toBe('one')
  await writeFile(source, 'two')
  notify('rename', path.basename(root))
  await expect.poll(() => published).toBe('two')
  expect(build).toHaveBeenCalledTimes(2)
  expect(watchDirectory).toHaveBeenCalledTimes(1)
  expect(onError).not.toHaveBeenCalled()
})

const checkouts = ['checkout', 'dist/checkout', '.git/worktrees/checkout', 'node_modules/checkout']
const nativeBuildTimeout = 5_000

test.each(checkouts.flatMap(checkout => ['directory', 'file'].map(input => [checkout, input])))(
  'builds changes under %s with %s inputs, recovers from failure, and ignores output',
  async (checkout, input) => {
    const startedAt = Date.now()
    const phases = []
    const record = (phase, ...details) => {
      phases.push({ phase, elapsedMs: Date.now() - startedAt, details })
    }
    const temporary = await mkdtemp(path.join(tmpdir(), 'development-build-watch-'))
    const root = path.join(temporary, checkout)
    await mkdir(root, { recursive: true })
    const output = path.join(root, 'output')
    await mkdir(output)
    const source = path.join(root, 'entry.js')
    await writeFile(source, 'one')
    // Publish complete fixture versions: in-place writes expose a truncated file
    // before their promise resolves and can legitimately trigger extra builds.
    const saveSource = async value => {
      const staged = path.join(temporary, 'entry.next')
      await writeFile(staged, value)
      await rename(staged, source)
    }
    let nativeWatcher
    const restoreMethodObservers = []
    const observeMethod = (owner, name) => {
      const ownDescriptor = Object.getOwnPropertyDescriptor(owner, name)
      const original = owner[name]
      owner[name] = function (...args) {
        record('native-method', name, args[0])
        return Reflect.apply(original, this, args)
      }
      restoreMethodObservers.push(() => {
        if (ownDescriptor) Object.defineProperty(owner, name, ownDescriptor)
        else delete owner[name]
      })
    }
    const sourceVersion = () => {
      try {
        const stat = statSync(source, { bigint: true })
        return { ino: String(stat.ino), size: String(stat.size), mtimeNs: String(stat.mtimeNs) }
      } catch (error) {
        return { error: error.code }
      }
    }
    let published = ''
    const snapshots = []
    const failedBuild = Promise.withResolvers()
    const recoveredBuild = Promise.withResolvers()
    const onError = vi.fn(error => {
      record('failure-callback', { name: error.name, code: error.code, message: error.message })
      failedBuild.resolve(error)
    })
    const build = vi.fn(async () => {
      record('build-start')
      const snapshot = await readFile(source, 'utf8')
      snapshots.push(snapshot)
      record(`build-read-${['one', 'invalid', 'two', ''].indexOf(snapshot)}`)
      record('build', snapshot)
      if (snapshot === 'invalid') throw new Error('compile failed')
      published = snapshot
      await writeFile(path.join(output, 'bundle.js'), snapshot)
      if (snapshot === 'two') recoveredBuild.resolve()
    })
    const watcher = await watchDevelopmentBuild({
      directories: input === 'directory' ? [root] : [],
      files: input === 'file' ? [source] : [],
      ignored: [output],
      build,
      onError,
      debounceMs: 20,
      watchDirectory: (directory, options, notify) =>
        watchDevelopmentDirectory(
          directory,
          options,
          (...event) => {
            record('file-notification', ...event, sourceVersion())
            notify(...event)
          },
          (directory, options) => {
            nativeWatcher = chokidar.watch(directory, {
              ...options,
              interval: 20,
              binaryInterval: 20,
            })
            observeMethod(nativeWatcher, '_remove')
            observeMethod(nativeWatcher, '_closeFile')
            observeMethod(nativeWatcher._nodeFsHandler, '_watchWithNodeFs')
            nativeWatcher.on('error', error =>
              record('native-error', { name: error.name, code: error.code, message: error.message })
            )
            nativeWatcher.on('raw', (event, filename, details) => {
              record(
                'native-raw',
                event,
                filename,
                {
                  watchedPath: details?.watchedPath,
                  currentInode: details?.curr?.ino,
                  previousInode: details?.prev?.ino,
                },
                sourceVersion()
              )
            })
            nativeWatcher.on('all', (event, filename) =>
              record('native-normalized', event, filename, sourceVersion())
            )
            return nativeWatcher
          }
        ),
    })
    record('watch-ready', nativeWatcher.getWatched())
    onTestFinished(async () => {
      record('watch-close-start')
      try {
        await watcher.close()
      } finally {
        for (const restore of restoreMethodObservers.reverse()) restore()
      }
      await rm(temporary, { recursive: true, force: true })
      console.info(
        '[development-build-watch-phases]',
        JSON.stringify({ checkout, input, phases, snapshots })
      )
    })
    expect(published).toBe('one')
    record('write-invalid')
    await saveSource('invalid')
    record('invalid-write-finished')
    // Await native build callbacks under Vitest's test deadline, with cleanup
    // registered separately so a missing notification cannot leak the watcher.
    expect(await failedBuild.promise).toEqual(new Error('compile failed'))
    record('failure-observed')
    expect(onError).toHaveBeenCalledTimes(1)
    expect(published).toBe('one')
    record('write-recovery-started')
    await saveSource('two')
    record('recovery-write-finished')
    await recoveredBuild.promise
    record('recovery-observed')
    expect(published).toBe('two')
    expect(build).toHaveBeenCalledTimes(3)
    expect(snapshots).toEqual(['one', 'invalid', 'two'])
    await saveSource('three')
    await expect.poll(() => published, { timeout: nativeBuildTimeout }).toBe('three')
    // Use one handle so completing the save does not truncate the file again.
    const handle = await open(source, 'r+')
    try {
      const beforeTruncate = fstatSync(handle.fd)
      record('truncate-start', { handleInode: beforeTruncate.ino, pathInode: statSync(source).ino })
      await handle.truncate(0)
      record('truncate-finished', {
        handleInode: fstatSync(handle.fd).ino,
        pathInode: statSync(source).ino,
        size: statSync(source).size,
        subscriptions: nativeWatcher.getWatched(),
      })
      await expect.poll(() => published, { timeout: nativeBuildTimeout }).toBe('')
      await handle.writeFile('four')
      await expect.poll(() => published, { timeout: nativeBuildTimeout }).toBe('four')
    } finally {
      await handle.close()
    }
    expect(build).toHaveBeenCalledTimes(6)
    expect(snapshots).toEqual(['one', 'invalid', 'two', 'three', '', 'four'])
  },
  // Several real file operations and rebuilds share this test's deadline.
  20_000
)

test('captures files written after the only parent rename but before recursive subscription', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'build-watch-parent-'))
  const nested = path.join(root, 'source', 'nested')
  const source = path.join(nested, 'entry.js')
  let notify
  const snapshots = []
  const watcher = await watchDevelopmentBuild({
    directories: [root],
    files: [],
    debounceMs: 0,
    watchDirectory: (_root, _options, callback) => {
      notify = callback
      return { on: vi.fn(), close: vi.fn() }
    },
    build: async () => snapshots.push(statSync(source, { throwIfNoEntry: false })?.size),
    onError: error => {
      throw error
    },
  })
  onTestFinished(async () => {
    await watcher.close()
    await rm(root, { recursive: true, force: true })
  })
  await mkdir(nested, { recursive: true })
  notify('rename', 'source')
  writeFileSync(source, 'one')
  await expect.poll(() => snapshots).toEqual([undefined, 3])
})

test('observes new nested directories and their recreation', async () => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'build-watch-directories-')))
  const nested = path.join(root, 'source', 'nested')
  const source = path.join(nested, 'entry.js')
  const snapshots = []
  const first = Promise.withResolvers()
  const removed = Promise.withResolvers()
  const restored = Promise.withResolvers()
  const onError = vi.fn()
  let watcher
  onTestFinished(async () => {
    await watcher?.close()
    await rm(root, { recursive: true, force: true })
  })
  watcher = await watchDevelopmentBuild({
    directories: [root],
    files: [],
    debounceMs: 20,
    onError,
    build: async () => {
      let snapshot
      try {
        snapshot = await readFile(source, 'utf8')
      } catch (error) {
        if (error.code !== 'ENOENT') throw error
        snapshot = 'missing'
      }
      snapshots.push(snapshot)
      if (snapshot === 'one') first.resolve()
      if (snapshot === 'missing' && snapshots.length > 1) removed.resolve()
      if (snapshot === 'two') restored.resolve()
    },
  })
  await mkdir(nested, { recursive: true })
  await writeFile(source, 'one')
  await first.promise
  await rm(path.join(root, 'source'), { recursive: true })
  await removed.promise
  await mkdir(nested, { recursive: true })
  await writeFile(source, 'two')
  await restored.promise
  expect(snapshots).toEqual(['missing', 'one', 'missing', 'two'])
  expect(onError).not.toHaveBeenCalled()
})

test('starts the initial build only after directory subscriptions are ready', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'development-build-ready-'))
  const readiness = Promise.withResolvers()
  const build = vi.fn()
  const close = vi.fn()
  const onError = vi.fn()
  let notify
  const starting = watchDevelopmentBuild({
    directories: [root],
    files: [],
    build,
    onError,
    watchDirectory: (_directory, _options, callback) => {
      notify = callback
      return { ready: readiness.promise, on: vi.fn(), close }
    },
  })
  notify('change', 'entry.js')
  notify('change', undefined)
  expect(build).not.toHaveBeenCalled()
  expect(onError).not.toHaveBeenCalled()
  readiness.resolve()
  const watcher = await starting
  try {
    expect(build).toHaveBeenCalledTimes(1)
  } finally {
    await watcher.close()
    await rm(root, { recursive: true, force: true })
  }
  expect(close).toHaveBeenCalledTimes(1)
})

test.each(['directory', 'file', 'fsevents'])(
  'preserves a rapid recovery edit omitted by normalized events from a watched %s',
  async watchedKind => {
    const root = await mkdtemp(path.join(tmpdir(), 'development-build-raw-'))
    const source = path.join(root, 'entry.js')
    await writeFile(source, 'one')
    const native = new EventEmitter()
    native.close = vi.fn()
    const failed = Promise.withResolvers()
    let published
    const onError = vi.fn(error => failed.resolve(error))
    const build = vi.fn(async () => {
      const value = await readFile(source, 'utf8')
      if (value === 'invalid') throw new Error('compile failed')
      published = value
    })
    const watcher = await watchDevelopmentBuild({
      directories: [root],
      files: [],
      build,
      onError,
      debounceMs: 0,
      watchDirectory: (directory, options, notify) =>
        watchDevelopmentDirectory(directory, options, notify, () => {
          queueMicrotask(() => native.emit('ready'))
          return native
        }),
    })
    onTestFinished(async () => {
      await watcher.close()
      await rm(root, { recursive: true, force: true })
    })
    const details =
      watchedKind === 'fsevents' ? {} : { watchedPath: watchedKind === 'file' ? source : root }
    const filename = watchedKind === 'fsevents' ? await realpath(source) : 'entry.js'
    await writeFile(source, 'invalid')
    native.emit('all', 'change', source)
    native.emit('raw', 'change', filename, details)
    expect(await failed.promise).toEqual(new Error('compile failed'))
    await writeFile(source, 'two')
    // The second normalized change is suppressed by the Node backend's throttle.
    native.emit('raw', 'change', filename, details)
    native.emit('raw', 'change', filename, details)
    await expect.poll(() => published).toBe('two')
    expect(build).toHaveBeenCalledTimes(3)
    expect(onError).toHaveBeenCalledTimes(1)
  }
)

test('rebuilds a subscribed file when a raw directory notification omits its filename', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'development-build-unknown-'))
  const source = path.join(root, 'config.json')
  await writeFile(source, 'one')
  const native = new EventEmitter()
  native.close = vi.fn()
  let published
  const onError = vi.fn()
  const watcher = await watchDevelopmentBuild({
    directories: [],
    files: [source],
    build: async () => {
      published = await readFile(source, 'utf8')
    },
    onError,
    debounceMs: 0,
    watchDirectory: (directory, options, notify) =>
      watchDevelopmentDirectory(directory, options, notify, () => {
        queueMicrotask(() => native.emit('ready'))
        return native
      }),
  })
  onTestFinished(async () => {
    await watcher.close()
    await rm(root, { recursive: true, force: true })
  })
  await writeFile(source, 'two')
  native.emit('raw', 'change', undefined, { watchedPath: root })
  await expect.poll(() => published).toBe('two')
  expect(onError).not.toHaveBeenCalled()
})

test('accepts canonical raw paths only inside the subscribed directory', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'development-build-boundary-'))
  const native = new EventEmitter()
  native.close = vi.fn()
  const notify = vi.fn()
  const watcher = watchDevelopmentDirectory(root, { recursive: true }, notify, () => native)
  native.emit('ready')
  await watcher.ready
  try {
    const outside = path.join(`${root}-outside`, 'entry.js')
    native.emit('raw', 'change', outside, {})
    native.emit('raw', 'change', 'entry.js', { watchedPath: path.dirname(outside) })
    native.emit('raw', 'change', 'entry.js', {})
    native.emit('raw', 'change', undefined, { watchedPath: path.dirname(outside) })
    expect(notify).not.toHaveBeenCalled()
    native.emit('raw', 'change', path.join(await realpath(root), 'entry.js'), {})
    expect(notify).toHaveBeenCalledExactlyOnceWith('change', 'entry.js')
  } finally {
    await watcher.close()
    await rm(root, { recursive: true, force: true })
  }
})

test('rebuilds CSS assets and exits each Vite process before publishing edits', async () => {
  const { readdir } = await import('node:fs/promises')
  const temporary = await realpath(await mkdtemp(path.join(tmpdir(), 'wework-css-build-')))
  const root = path.join(temporary, 'source')
  await mkdir(root)
  const saveInput = async (filename, contents) => {
    const staged = path.join(temporary, filename)
    await writeFile(staged, contents)
    await rename(staged, path.join(root, filename))
  }
  const output = path.join(root, 'output')
  await writeFile(
    path.join(root, 'vite.config.ts'),
    `export default {
      build: { assetsInlineLimit: 0 },
      plugins: [{
        name: 'build-process',
        generateBundle() {
          this.emitFile({ type: 'asset', fileName: 'pid.txt', source: String(process.pid) })
        },
      }],
    }`
  )
  await writeFile(path.join(root, 'index.html'), '<script type="module" src="/entry.js"></script>')
  await writeFile(path.join(root, 'entry.js'), 'import "./style.css"; console.log("one")')
  await writeFile(path.join(root, 'style.css'), 'body { background: url("./image.svg") }')
  const svg = color =>
    `<svg xmlns="http://www.w3.org/2000/svg"><rect fill="${color}" width="10" height="10"/></svg>`
  await writeFile(path.join(root, 'image.svg'), svg('red'))
  let completed = 0
  const expectBuildExited = async () => {
    const pid = Number(await readFile(path.join(output, 'pid.txt'), 'utf8'))
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
  }
  const onError = vi.fn()
  const watcher = await watchDevelopmentBuild({
    directories: [root],
    files: [],
    ignored: [output],
    debounceMs: 20,
    onError,
    build: async () => {
      await buildDevelopmentApp(root, output)
      completed += 1
    },
  })
  try {
    await expectBuildExited()
    // Publish one complete input revision for each expected build.
    await saveInput('entry.js', 'import "./style.css"; console.log("two")')
    await expect.poll(() => completed, { timeout: 10000 }).toBe(2)
    await expectBuildExited()
    await saveInput('image.svg', svg('blue'))
    await expect.poll(() => completed, { timeout: 10000 }).toBe(3)
    await expectBuildExited()
    expect(onError).not.toHaveBeenCalled()
    await expect
      .poll(
        async () =>
          (await readdir(path.join(output, 'assets'))).filter(file => file.endsWith('.svg')),
        { timeout: 10000 }
      )
      .toHaveLength(2)
  } finally {
    await watcher.close()
    await rm(temporary, { recursive: true, force: true })
  }
}, 30000)
