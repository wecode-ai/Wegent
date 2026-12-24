import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { WorkspaceFileApi, WorkspaceTarget } from '@/types/workspace-files'
import {
  createFileWorkspacePanelState,
  type FileWorkspaceCallbacks,
} from './fileWorkspacePanelState'

const target: WorkspaceTarget = { deviceId: 'local', path: '/work', source: 'project' }
const callbacks = { t: ((key: string) => key) as unknown as FileWorkspaceCallbacks['t'] }

const WRITE_MS = 20

/** A disk that enforces revisions the way the executor does. */
function createDisk(name: string, initial: string) {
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
      await new Promise(resolve => setTimeout(resolve, WRITE_MS))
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
