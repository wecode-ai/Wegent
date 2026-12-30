import { describe, expect, it, vi } from 'vitest'
import type { DesktopHostEvent } from '@/api/dsh/desktopHost'
import { createDesktopDownloadNoticeSource } from './desktopDownloadNoticeSource'

describe('createDesktopDownloadNoticeSource', () => {
  it('delivers matching window download events and ignores other windows or stale replays', () => {
    let emitHostEvent: ((event: DesktopHostEvent) => void) | null = null
    const unsubscribeHost = vi.fn()
    let nowMs = 100_000

    const source = createDesktopDownloadNoticeSource({
      subscribeEvents: listener => {
        emitHostEvent = listener
        return unsubscribeHost
      },
      currentWindowLabel: () => 'main',
      now: () => nowMs,
    })

    const onChange = vi.fn()
    const unsubscribe = source.subscribe(onChange)

    emitHostEvent?.({
      sequence: 1,
      type: 'desktopDownload.completed',
      payload: {
        savePath: '/tmp/other.zip',
        filename: 'other.zip',
        windowLabel: 'workspace-2',
        completedAtMs: nowMs,
      },
    })
    expect(source.getSnapshot()).toBeNull()

    emitHostEvent?.({
      sequence: 2,
      type: 'desktopDownload.completed',
      payload: {
        savePath: '/tmp/stale.zip',
        filename: 'stale.zip',
        windowLabel: 'main',
        completedAtMs: nowMs - 31_000,
      },
    })
    expect(source.getSnapshot()).toBeNull()

    emitHostEvent?.({
      sequence: 3,
      type: 'desktopDownload.completed',
      payload: {
        savePath: '/tmp/report.zip',
        filename: 'report.zip',
        windowLabel: 'main',
        completedAtMs: nowMs - 500,
      },
    })
    expect(source.getSnapshot()).toEqual({
      sequence: 3,
      savePath: '/tmp/report.zip',
      filename: 'report.zip',
    })
    expect(onChange).toHaveBeenCalledTimes(1)

    // Duplicate or older sequences are ignored.
    emitHostEvent?.({
      sequence: 3,
      type: 'desktopDownload.completed',
      payload: {
        savePath: '/tmp/report-dup.zip',
        filename: 'report-dup.zip',
        windowLabel: 'main',
        completedAtMs: nowMs,
      },
    })
    expect(source.getSnapshot()?.savePath).toBe('/tmp/report.zip')

    // Clearing resets snapshot and notifies listeners once.
    source.clear()
    expect(source.getSnapshot()).toBeNull()
    expect(onChange).toHaveBeenCalledTimes(2)
    source.clear()
    expect(onChange).toHaveBeenCalledTimes(2)

    // Malformed payloads are ignored.
    nowMs += 100
    emitHostEvent?.({
      sequence: 4,
      type: 'desktopDownload.completed',
      payload: { savePath: '   ', filename: '', windowLabel: 'main', completedAtMs: nowMs },
    })
    expect(source.getSnapshot()).toBeNull()

    // Exact paths and filenames with surrounding spaces are preserved verbatim.
    emitHostEvent?.({
      sequence: 5,
      type: 'desktopDownload.completed',
      payload: {
        savePath: '/tmp/report.zip ',
        filename: 'report.zip ',
        windowLabel: 'main',
        completedAtMs: nowMs,
      },
    })
    expect(source.getSnapshot()).toEqual({
      sequence: 5,
      savePath: '/tmp/report.zip ',
      filename: 'report.zip ',
    })

    unsubscribe()
    expect(unsubscribeHost).toHaveBeenCalledTimes(1)
  })
})
