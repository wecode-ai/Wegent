import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { WorkspaceFileApi, WorkspaceTarget } from '@/types/workspace-files'
import {
  createFileWorkspacePanelState,
  type FileWorkspaceCallbacks,
} from './fileWorkspacePanelState'
import { readUnsavedWorkspaceFile, saveClosingWorkspaceFile } from './unsavedWorkspaceFiles'

const target: WorkspaceTarget = { deviceId: 'local', path: '/work', source: 'project' }
const callbacks = { t: ((key: string) => key) as unknown as FileWorkspaceCallbacks['t'] }

const WRITE_MS = 20

/** A disk that enforces revisions the way the executor does. */
function createDisk(name: string, initial: string, writeMs = WRITE_MS) {
  const path = `/work/${name}`
  let content = initial
  const file = () => ({
    path,
    name,
    content,
    editable: true,
    revision: `rev:${content}`,
    truncated: false,
    size: content.length,
    modifiedAt: null,
  })
  const api = {
    listWorkspaceEntries: async () => ({ path: '/work', entries: [] }),
    readWorkspaceTextFile: async () => file(),
    writeWorkspaceTextFile: async (
      _device: string,
      _path: string,
      next: string,
      revision: string
    ) => {
      await new Promise(resolve => setTimeout(resolve, writeMs))
      if (revision !== `rev:${content}`) throw new Error('Workspace file has changed on disk')
      content = next
      return file()
    },
  } as unknown as WorkspaceFileApi
  return {
    api,
    path,
    read: () => content,
    changeElsewhere: (next: string) => {
      content = next
    },
  }
}

async function openEditor(disk: ReturnType<typeof createDisk>) {
  const state = createFileWorkspacePanelState(target, disk.api)
  const leave = state.subscribe(() => undefined, {
    ...callbacks,
    initialSelection: { path: disk.path, isDirectory: false },
  })
  await vi.advanceTimersByTimeAsync(WRITE_MS * 3)
  return { state, leave }
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

it('saves pending edits when the editor closes before the autosave delay', async () => {
  const disk = createDisk('leave.txt', 'original')
  const { state, leave } = await openEditor(disk)
  state.edit('original plus mine')
  leave()

  const reopened = await openEditor(disk)

  expect(disk.read()).toBe('original plus mine')
  expect(reopened.state.getSnapshot()).toMatchObject({
    editedContent: 'original plus mine',
    dirty: false,
  })
})

it('saves edits typed while an earlier save is still running when the editor closes', async () => {
  const disk = createDisk('in-flight.txt', 'original')
  const { state, leave } = await openEditor(disk)
  state.edit('first')
  void state.saveFile()
  state.edit('first and second')
  leave()
  await vi.advanceTimersByTimeAsync(WRITE_MS * 3)

  expect(disk.read()).toBe('first and second')
})

it('restores conflicting edits after the editor closes and never overwrites the other change', async () => {
  const disk = createDisk('conflict.txt', 'original')
  const { state, leave } = await openEditor(disk)
  state.edit('mine')
  disk.changeElsewhere('theirs')
  leave()

  const reopened = await openEditor(disk)

  expect(disk.read()).toBe('theirs')
  expect(reopened.state.getSnapshot()).toMatchObject({
    editedContent: 'mine',
    dirty: true,
    editing: true,
    saveConflict: true,
  })
})

it('identifies a conflict and lets the user keep their edits or load the other change', async () => {
  const disk = createDisk('resolve.txt', 'original')
  const { state } = await openEditor(disk)
  state.edit('mine')
  disk.changeElsewhere('theirs')
  await vi.advanceTimersByTimeAsync(3_000 + WRITE_MS)
  expect(state.getSnapshot()).toMatchObject({ saveConflict: true, editedContent: 'mine' })

  const overwritten = state.overwriteConflict()
  await vi.advanceTimersByTimeAsync(WRITE_MS)
  await overwritten
  expect(disk.read()).toBe('mine')
  expect(state.getSnapshot()).toMatchObject({ saveError: null, dirty: false })

  state.edit('mine again')
  disk.changeElsewhere('theirs again')
  await vi.advanceTimersByTimeAsync(3_000 + WRITE_MS)
  state.reload()
  await vi.advanceTimersByTimeAsync(0)
  expect(state.getSnapshot()).toMatchObject({
    editedContent: 'theirs again',
    saveError: null,
    dirty: false,
  })
  expect(disk.read()).toBe('theirs again')
})

it('keeps text typed in the current file while waiting for another editor to save', async () => {
  const current = createDisk('current.txt', 'current')
  const other = createDisk('other.txt', 'other')
  const closing = await openEditor(other)
  const { state } = await openEditor({
    ...current,
    api: {
      ...current.api,
      readWorkspaceTextFile: (device, path) =>
        (path === other.path ? other : current).api.readWorkspaceTextFile(device, path),
    },
  })
  closing.state.edit('mine')
  other.changeElsewhere('theirs')
  closing.leave()
  await vi.advanceTimersByTimeAsync(0)

  state.openFilePath(other.path, { isDirectory: false })
  state.edit('current and typed')
  await vi.advanceTimersByTimeAsync(WRITE_MS * 5)

  expect(current.read()).toBe('current and typed')
  expect(state.getSnapshot()).toMatchObject({ editedContent: 'mine', saveConflict: true })
})

it('restores edits of a file without an extension after it was deleted elsewhere', async () => {
  const disk = createDisk('script', 'original')
  const { writeWorkspaceTextFile } = disk.api
  let deleted = false
  const requireFile = () => {
    if (deleted) throw new Error('Workspace file not found')
  }
  disk.api.readWorkspaceFileChunk = async () => {
    requireFile()
    return {
      path: disk.path,
      name: 'script',
      contentBase64: btoa(disk.read()),
      offset: 0,
      size: disk.read().length,
      eof: true,
      modifiedAt: null,
    }
  }
  disk.api.writeWorkspaceTextFile = async (...args) => {
    requireFile()
    return writeWorkspaceTextFile(...args)
  }
  const { state, leave } = await openEditor(disk)
  state.edit('mine')
  deleted = true
  leave()

  const reopened = await openEditor(disk)

  expect(reopened.state.getSnapshot()).toMatchObject({ editedContent: 'mine', dirty: true })
})

it('resumes autosave when the panel was hidden during a save', async () => {
  const disk = createDisk('hidden.txt', 'original')
  const { state, leave } = await openEditor(disk)
  state.edit('first')
  void state.saveFile()
  leave()
  await vi.advanceTimersByTimeAsync(WRITE_MS * 3)

  state.subscribe(() => undefined, callbacks)
  await vi.advanceTimersByTimeAsync(WRITE_MS)
  state.edit('first and second')
  await vi.advanceTimersByTimeAsync(3_000 + WRITE_MS)

  expect(disk.read()).toBe('first and second')
  expect(state.getSnapshot()).toMatchObject({ saving: false, dirty: false })
})

it.each(['saved', 'conflicting'])(
  'keeps typing after a hidden panel returns during a slow save that ends %s',
  async outcome => {
    const disk = createDisk(`slow-${outcome}.txt`, 'original', 10_000)
    const { state, leave } = await openEditor(disk)
    state.edit('first')
    void state.saveFile()
    leave()
    await vi.advanceTimersByTimeAsync(WRITE_MS)
    if (outcome === 'conflicting') disk.changeElsewhere('theirs')

    state.subscribe(() => undefined, callbacks)
    state.edit('first and second')
    await vi.advanceTimersByTimeAsync(60_000)

    const conflict = outcome === 'conflicting'
    expect(disk.read()).toBe(conflict ? 'theirs' : 'first and second')
    expect(state.getSnapshot()).toMatchObject({
      editedContent: 'first and second',
      saveConflict: conflict,
      dirty: conflict,
      saving: false,
    })
    expect(await readUnsavedWorkspaceFile('local', disk.path)).toBeNull()
  }
)

it('waits for every closing editor of a file before restoring its edits', async () => {
  const disk = createDisk('twice.txt', 'original')
  const file = await disk.api.readWorkspaceTextFile('local', disk.path)
  const finishAfter = (ms: number) => async () => {
    await new Promise(resolve => setTimeout(resolve, ms))
    return file
  }
  saveClosingWorkspaceFile('local', file, 'first', null, finishAfter(WRITE_MS))
  const restored = readUnsavedWorkspaceFile('local', disk.path)
  saveClosingWorkspaceFile('local', file, 'second', null, finishAfter(WRITE_MS * 2))
  await vi.advanceTimersByTimeAsync(WRITE_MS * 3)

  expect(await restored).toBeNull()
})

it('never restores edits of a different file whose POSIX name contains a backslash', async () => {
  const file = await createDisk('a\\b.txt', 'original').api.readWorkspaceTextFile('local', '')
  saveClosingWorkspaceFile('local', file, 'mine', null, async () => {
    throw new Error('Write failed')
  })

  expect(await readUnsavedWorkspaceFile('local', '/work/a/b.txt')).toBeNull()
  expect(await readUnsavedWorkspaceFile('local', '/work/a\\b.txt')).toMatchObject({
    content: 'mine',
  })
})

it('navigates within the loaded Markdown revision without rereading a changed file', async () => {
  const disk = createDisk('guide.md', '## 功能演示')
  const { state, leave } = await openEditor(disk)
  disk.changeElsewhere('different revision')
  state.openFilePath(disk.path, { fragment: '功能演示' })
  await vi.runAllTimersAsync()
  expect(state.getSnapshot()).toMatchObject({
    preview: { content: '## 功能演示' },
    previewTarget: { filePath: disk.path, fragment: '功能演示' },
    previewLoading: false,
  })
  leave()
})
