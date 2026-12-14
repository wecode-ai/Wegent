import { waitFor } from '@testing-library/react'
import { createInstance } from 'i18next'
import { expect, test } from 'vitest'
import {
  SELECTED_TEXT_CHANGED_EVENT,
  type SelectedTextChangedDetail,
} from '@/lib/selected-text-drag'
import type { WorkspaceFileEntry, WorkspaceTextFileResponse } from '@/types/workspace-files'
import { createFileWorkspacePanelState } from './fileWorkspacePanelState'

function file(path: string, content = path): WorkspaceTextFileResponse {
  return {
    path,
    name: path.split('/').at(-1)!,
    content,
    size: content.length,
    revision: content,
    truncated: false,
    editable: true,
  }
}

function entry(path: string): WorkspaceFileEntry {
  return { path, name: file(path).name, isDirectory: false, size: path.length }
}

test('refresh only keeps the current document for a known, unchanged revision', async () => {
  const path = '/repo/preview.txt'
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { common: {} } } })
  let response = { ...file(path, 'one'), editable: false, revision: '' }
  const source = createFileWorkspacePanelState(
    { deviceId: 'device', path: '/repo', source: 'project' },
    {
      listWorkspaceEntries: async (_device, path) => ({ path, entries: [] }),
      readWorkspaceTextFile: async () => response,
    }
  )
  const unsubscribe = source.subscribe(() => {}, { t: i18n.getFixedT('en', 'common') })
  const refresh = async (next: WorkspaceTextFileResponse) => {
    response = next
    source.refreshFile()
    await waitFor(() => expect(source.getSnapshot().previewLoading).toBe(false))
  }
  const cleared = new Set<string>()
  const onSelection = (event: Event) => {
    const { source, text } = (event as CustomEvent<SelectedTextChangedDetail>).detail
    if (text === null) cleared.add(source)
  }
  window.addEventListener(SELECTED_TEXT_CHANGED_EVENT, onSelection)
  try {
    source.selectFile(entry(path))
    await waitFor(() => expect(source.getSnapshot().preview?.content).toBe('one'))
    await refresh({ ...response, content: 'two' })
    expect(source.getSnapshot().editedContent).toBe('two')
    await refresh({ ...response, revision: 'v2' })
    cleared.clear()
    await refresh({ ...response, revision: 'v3', content: 'three' })
    expect(source.getSnapshot().editedContent).toBe('three')
    expect(cleared).toContain(`workspace-preview:${path}`)
    expect(cleared).toContain(`workspace-editor:${path}`)
    cleared.clear()
    const version = source.getSnapshot().loadVersion
    await refresh({ ...response, modifiedAt: '2026-12-12T00:00:00Z' })
    expect(source.getSnapshot().loadVersion).toBe(version)
    expect(cleared.size).toBe(0)
  } finally {
    window.removeEventListener(SELECTED_TEXT_CHANGED_EVENT, onSelection)
    unsubscribe()
  }
})

test('opens the latest selection after saving while an earlier read finishes', async () => {
  const first = '/repo/first.txt'
  const earlier = '/repo/earlier.txt'
  const latest = '/repo/latest.txt'
  const earlierRead = Promise.withResolvers<WorkspaceTextFileResponse>()
  const save = Promise.withResolvers<WorkspaceTextFileResponse>()
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { common: {} } } })

  const source = createFileWorkspacePanelState(
    { deviceId: 'device', path: '/repo', source: 'project' },
    {
      listWorkspaceEntries: async (_device, path) => ({ path, entries: [] }),
      readWorkspaceTextFile: async (_device, path) =>
        path === earlier ? earlierRead.promise : file(path),
      writeWorkspaceTextFile: () => save.promise,
    }
  )
  const unsubscribe = source.subscribe(() => {}, { t: i18n.getFixedT('en', 'common') })
  try {
    source.selectFile(entry(first))
    await waitFor(() => expect(source.getSnapshot().preview?.path).toBe(first))
    source.selectFile(entry(earlier))
    source.edit('edited')
    source.selectFile(entry(latest))
    expect(source.getSnapshot().saving).toBe(true)

    earlierRead.resolve(file(earlier))
    await waitFor(() => expect(source.getSnapshot().previewLoading).toBe(false))
    expect(source.getSnapshot().preview?.path).toBe(first)

    save.resolve(file(first, 'edited'))
    await waitFor(() => expect(source.getSnapshot().preview?.path).toBe(latest))
  } finally {
    unsubscribe()
  }
})

test('refreshes a clean document after a failed save and reverted edit', async () => {
  const path = '/repo/preview.html'
  const save = Promise.withResolvers<WorkspaceTextFileResponse>()
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { common: {} } } })
  let content = 'original'
  const source = createFileWorkspacePanelState(
    { deviceId: 'device', path: '/repo', source: 'project' },
    {
      listWorkspaceEntries: async (_device, path) => ({ path, entries: [] }),
      readWorkspaceTextFile: async (_device, path) => file(path, content),
      writeWorkspaceTextFile: () => save.promise,
    }
  )
  const unsubscribe = source.subscribe(() => {}, { t: i18n.getFixedT('en', 'common') })
  try {
    source.selectFile(entry(path))
    await waitFor(() => expect(source.getSnapshot().preview?.content).toBe('original'))
    source.setPreviewMode('source')
    source.edit('unsaved')
    source.refreshFile()
    expect(source.getSnapshot().saving).toBe(true)
    save.reject(new Error('revision conflict'))
    await waitFor(() => expect(source.getSnapshot().saving).toBe(false))
    expect(source.getSnapshot().saveError).toBeTruthy()
    source.edit('original')
    expect(source.getSnapshot().dirty).toBe(false)
    content = 'updated externally'
    source.refreshFile()
    await waitFor(() => expect(source.getSnapshot().previewLoading).toBe(false))
    expect(source.getSnapshot().preview?.content).toBe(content)
    expect(source.getSnapshot().previewMode).toBe('source')
    expect(source.getSnapshot().saveError).toBeNull()
  } finally {
    unsubscribe()
  }
})

test('decodes truncated HTML across chunk boundaries without making it writable', async () => {
  const path = '/repo/preview.html'
  const content = ' '.repeat(512 * 1024 - 1) + '界<script>render()</script>'
  let bytes = Buffer.from(content)
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { common: {} } } })
  const source = createFileWorkspacePanelState(
    { deviceId: 'device', path: '/repo', source: 'project' },
    {
      listWorkspaceEntries: async (_device, path) => ({ path, entries: [] }),
      readWorkspaceTextFile: async () => ({
        ...file(path, content.slice(0, 256 * 1024)),
        size: bytes.length,
        truncated: true,
        editable: false,
      }),
      readWorkspaceFileChunk: async (_device, path, offset) => ({
        path,
        name: 'preview.html',
        offset,
        size: bytes.length,
        contentBase64: bytes.subarray(offset, offset + 512 * 1024).toString('base64'),
        eof: offset + 512 * 1024 >= bytes.length,
      }),
    }
  )
  const unsubscribe = source.subscribe(() => {}, { t: i18n.getFixedT('en', 'common') })
  try {
    source.selectFile(entry(path))
    await waitFor(() => expect(source.getSnapshot().preview?.path).toBe(path))
    expect(source.getSnapshot().preview).toMatchObject({
      htmlContent: content,
      truncated: true,
      editable: false,
    })
    const version = source.getSnapshot().loadVersion
    const updated = content.replace('render()', 'update()')
    bytes = Buffer.from(updated)
    source.refreshFile()
    await waitFor(() => expect(source.getSnapshot().previewLoading).toBe(false))
    expect(source.getSnapshot().preview?.htmlContent).toBe(updated)
    expect(source.getSnapshot().loadVersion).toBe(version)
  } finally {
    unsubscribe()
  }
})
