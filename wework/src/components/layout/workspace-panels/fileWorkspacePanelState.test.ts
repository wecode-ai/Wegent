import { waitFor } from '@testing-library/react'
import { createInstance } from 'i18next'
import { expect, test } from 'vitest'
import type { WorkspaceFileEntry, WorkspaceTextFileResponse } from '@/types/workspace-files'
import { createFileWorkspacePanelState } from './fileWorkspacePanelState'

test('opens the latest selection after saving while an earlier read finishes', async () => {
  const first = '/repo/first.txt'
  const earlier = '/repo/earlier.txt'
  const latest = '/repo/latest.txt'
  const earlierRead = Promise.withResolvers<WorkspaceTextFileResponse>()
  const save = Promise.withResolvers<WorkspaceTextFileResponse>()
  const i18n = createInstance()
  await i18n.init({ lng: 'en', resources: { en: { common: {} } } })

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
