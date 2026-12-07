import { summarizeMessages } from './runtimePaneMessageSummary'
import { RuntimeTaskLifecycleStore } from '@/features/workbench/runtimeTaskLifecycle'
import { EMPTY_CLOUD_WORK_STATUS } from '@/features/workbench/workbenchCloudStatus'
import { createWorkbenchDebugPublisher } from '@/features/workbench/workbenchDebugPublisher'
import { initialWorkbenchState } from '@/features/workbench/workbenchReducer'
import { deriveRuntimePaneStatus } from '@/features/workbench/runtimePaneStatus'
import { describe, expect, it } from 'vitest'
import {
  compareMessageStyles,
  getWorkbenchDebugSnapshot,
  recordRuntimePaneLifecycleTransition,
  registerRuntimePaneDebugSnapshotProvider,
  summarizeRuntimePaneMemory,
  unregisterRuntimePaneDebugSnapshotProvider,
  updateWorkbenchDebugSnapshot,
  type RuntimePaneDebugSnapshotInput,
} from './debugPanel'
import type { WorkbenchMessage } from '@/types/workbench'

describe('device debug snapshot security', () => {
  it('distinguishes image payload loss without recording file references or generated content', () => {
    const message = {
      id: 'image-message',
      role: 'assistant',
      status: 'streaming',
      content: 'private-transcript',
      blocks: [
        {
          id: 'image',
          type: 'tool',
          toolName: 'image_generation',
          status: 'done',
          renderPayload: {
            kind: 'image_generation',
            mimeType: 'image/png',
            imageBase64: 'private-image',
            source: {
              type: 'workspace_file',
              deviceId: 'private-device',
              workspacePath: '/private-workspace',
              path: 'private-image.png',
            },
          },
        },
      ],
    } as WorkbenchMessage
    const full = summarizeMessages([message])
    expect(full.lastMessage?.generatedImages).toEqual([
      {
        id: 'image',
        status: 'done',
        hasPayload: true,
        hasWorkspaceSource: true,
        hasInlineData: true,
        hasMimeType: true,
      },
    ])
    expect(JSON.stringify(full)).not.toContain('private-')
    const status = {
      ...deriveRuntimePaneStatus({
        messages: [message],
        currentRuntimeTask: null,
        lifecycle: null,
      }),
      activeAssistantMessage: message,
      isAssistantStreaming: true,
      isBusy: true,
    }
    const input: RuntimePaneDebugSnapshotInput = {
      currentRuntimeTask: null,
      status,
      messageSummary: full,
      messageStyleComparison: compareMessageStyles([message]),
      memory: summarizeRuntimePaneMemory({
        messages: [message],
        currentRuntimeTask: null,
        loadedRanges: [],
      }),
      queuedMessages: [],
      guidanceMessages: [],
      codeCommentContextCount: 0,
      inputLength: 0,
      transcript: {
        loading: false,
        hasMoreBefore: false,
        loadingMoreBefore: false,
        beforeCursor: null,
        turnNavigationCount: 0,
        loadedRanges: [],
      },
      subagentStatuses: [],
      goal: null,
      goalDraftActive: false,
    }
    const provideSnapshot = () => input
    registerRuntimePaneDebugSnapshotProvider(provideSnapshot)
    try {
      expect(getWorkbenchDebugSnapshot().pane?.status.activeAssistantMessage).toBe(
        full.activeAssistantMessage
      )
      expect(JSON.stringify(getWorkbenchDebugSnapshot().pane?.status)).not.toContain('private-')
      input.status = {
        ...status,
        activeAssistantMessage: { ...message, id: 'other-image-message' },
      }
      expect(getWorkbenchDebugSnapshot().pane?.status.activeAssistantMessage?.id).toBe(
        'other-image-message'
      )
      expect(JSON.stringify(getWorkbenchDebugSnapshot().pane?.status)).not.toContain('private-')
      input.status = { ...status, activeAssistantMessage: null }
      expect(getWorkbenchDebugSnapshot().pane?.status.activeAssistantMessage).toBeNull()
      recordRuntimePaneLifecycleTransition(null, status, [message])
      const transition = getWorkbenchDebugSnapshot().paneTransitions?.at(-1)
      expect(transition?.messages.activeAssistantMessage?.id).toBe(message.id)
      expect(transition?.streaming).toBe(true)
      expect(JSON.stringify(transition)).not.toContain('private-')
    } finally {
      unregisterRuntimePaneDebugSnapshotProvider(provideSnapshot)
    }
    message.blocks![0] = {
      ...message.blocks![0],
      renderPayload: { kind: 'image_generation' },
    } as (typeof message.blocks)[number]
    expect(summarizeMessages([message]).lastMessage?.generatedImages).toEqual([
      {
        id: 'image',
        status: 'done',
        hasPayload: true,
        hasWorkspaceSource: false,
        hasInlineData: false,
        hasMimeType: false,
      },
    ])
  })
  it('exports device diagnostics without raw connection configuration', () => {
    const device = {
      id: 1,
      device_id: 'device-1',
      name: 'Device',
      status: 'online' as const,
      is_default: true,
      cloud_config: { ubuntuInitialPassword: 'secret-cloud-value' },
      remote_config: { password: 'secret-remote-value' },
    }
    updateWorkbenchDebugSnapshot({
      state: { ...initialWorkbenchState, devices: [device] },
      lifecycle: new RuntimeTaskLifecycleStore('device-debug-test').getSnapshot(),
      taskReminders: { unreadCount: 0 },
      cloudWorkStatus: EMPTY_CLOUD_WORK_STATUS,
    })
    const devices = getWorkbenchDebugSnapshot().workbench?.devices
    expect(devices?.[0]).toMatchObject({ device_id: 'device-1', status: 'online' })
    expect(JSON.stringify(devices)).not.toContain('secret-')
    expect(devices?.[0]).not.toHaveProperty('cloud_config')
    expect(devices?.[0]).not.toHaveProperty('remote_config')
  })

  it('reuses sanitized workspace diagnostics until the work list replaces the workspace', () => {
    const address = { deviceId: 'device-1', taskId: 'task-1' }
    const task = {
      taskId: address.taskId,
      workspacePath: '/workspace',
      runtime: 'codex' as const,
      title: 'Original',
      runtimeHandle: { opaque: 'private-runtime-value' },
    }
    const workspace = {
      deviceId: address.deviceId,
      workspacePath: task.workspacePath,
      available: true,
      tasks: [task],
    }
    const lifecycle = new RuntimeTaskLifecycleStore('workspace-debug-test').getSnapshot()
    const publish = (activeWorkspace: typeof workspace) => {
      updateWorkbenchDebugSnapshot({
        state: {
          ...initialWorkbenchState,
          currentRuntimeTask: address,
          runtimeWork: { projects: [], chats: [activeWorkspace], totalTasks: 1 },
        },
        lifecycle,
        taskReminders: { unreadCount: 0 },
        cloudWorkStatus: EMPTY_CLOUD_WORK_STATUS,
      })
      return getWorkbenchDebugSnapshot().workbench?.activeWorkspace
    }
    const first = publish(workspace)
    expect(first?.tasks[0]?.title).toBe('Original')
    expect(JSON.stringify(first)).not.toContain('private-runtime-value')
    expect(publish(workspace)).toBe(first)
    expect(
      publish({ ...workspace, tasks: [{ ...task, title: 'Refreshed' }] })?.tasks[0]?.title
    ).toBe('Refreshed')
  })

  it('retains the last committed workbench snapshot when a lazy publisher suspends', () => {
    const lifecycle = new RuntimeTaskLifecycleStore('lazy-suspend-test').getSnapshot()
    const first = createWorkbenchDebugPublisher()
    const second = createWorkbenchDebugPublisher()

    first.update({
      state: {
        ...initialWorkbenchState,
        devices: [
          {
            id: 1,
            device_id: 'cloud-device-1',
            name: 'Cloud Device',
            status: 'online',
            is_default: false,
            executor_version: '998.0.0',
          },
        ],
      },
      lifecycle,
      taskReminders: { unreadCount: 0 },
      cloudWorkStatus: EMPTY_CLOUD_WORK_STATUS,
    })

    // Navigating to an auxiliary route suspends the active publisher without clearing the last snapshot.
    first.update(null)
    expect(getWorkbenchDebugSnapshot().workbench?.devices).toEqual([
      expect.objectContaining({
        device_id: 'cloud-device-1',
        status: 'online',
        executor_version: '998.0.0',
      }),
    ])

    // A stale publisher suspending after a newer active publisher registers must not overwrite it.
    first.update({
      state: { ...initialWorkbenchState, devices: [] },
      lifecycle,
      taskReminders: { unreadCount: 0 },
      cloudWorkStatus: EMPTY_CLOUD_WORK_STATUS,
    })
    second.update({
      state: {
        ...initialWorkbenchState,
        devices: [
          {
            id: 2,
            device_id: 'cloud-device-2',
            name: 'Active Tab Device',
            status: 'online',
            is_default: true,
          },
        ],
      },
      lifecycle,
      taskReminders: { unreadCount: 0 },
      cloudWorkStatus: EMPTY_CLOUD_WORK_STATUS,
    })
    first.suspend()
    expect(getWorkbenchDebugSnapshot().workbench?.devices).toEqual([
      expect.objectContaining({ device_id: 'cloud-device-2', status: 'online' }),
    ])
    second.suspend()
  })
})
