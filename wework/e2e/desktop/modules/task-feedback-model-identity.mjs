import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { openAssistantDashboard } from './collaboration-exp-assistant-entry.mjs'
import { ACTIVE_WORKBENCH_SELECTOR, CLOUD_PUBLIC_MODEL_NAME, fetchJson } from './shared.mjs'
import { extractZipFixture } from './zip-fixtures.mjs'

const REMOTE_SELECT = '[data-testid="task-feedback-remote-device-select"]'
const REMOTE_LOCAL_ONLY = '[data-testid="task-feedback-remote-device-select-option-__local_only__"]'

async function feedbackActions(control, primary) {
  const selector = ['back', primary]
    .map(action => `[data-testid="task-feedback-${action}-button"]`)
    .join(', ')
  const buttons = JSON.parse(await control.command('getElementMetrics', selector))
  assert.equal(buttons.length, 2)
  return buttons.map(({ left, top, width, height }) => [left, top, width, height])
}

export async function assertFeedbackModelSnapshot(control, identity, expectedModelName) {
  assert.equal(
    JSON.parse(
      await control.command('activateApplicationMenu', 'body', {
        value: JSON.stringify({ id: 'help.issues' }),
      })
    ),
    true,
    'The loaded feedback plugin must expose the native Help menu action'
  )
  await control.command('waitFor', '[data-testid="task-feedback-dialog-overlay"]', {
    visible: true,
  })
  await control.command('clickWhenEnabled', '[data-testid="task-feedback-close-button"]')
  await control.command('clickWhenEnabled', '[data-testid="topnav-feedback-button"]')
  try {
    await control.command('clickWhenEnabled', '[data-testid="task-feedback-manual-button"]')
    await control.command('waitFor', '[data-testid="task-feedback-note"]', { visible: true })
    await control.command('fill', '[data-testid="task-feedback-note"]', {
      value: `Inspect the saved and restored task model identities.\n/logs/${'a'.repeat(160)}.log`,
    })
    await control.command(
      'clickWhenEnabled',
      '[data-testid="task-feedback-group-full-task-checkbox"]'
    )
    const configureActions = await feedbackActions(control, 'export')
    await control.command('clickWhenEnabled', '[data-testid="task-feedback-export-button"]')
    await control.command('waitFor', '[data-testid="task-feedback-preview-list"]')
    await control.command('waitFor', '[data-testid="task-feedback-preview-category-screenshot"]', {
      timeoutMs: 2000,
    })
    await control.command(
      'waitFor',
      '[data-testid="task-feedback-destination"], [data-testid="task-feedback-channel-unavailable"]',
      { visible: true, timeoutMs: 12000 }
    )
    await control.command('waitFor', '[data-testid="task-feedback-confirm-button"]', {
      visible: true,
      timeoutMs: 2000,
    })
    const primary = Number(
      await control.command('getElementCount', '[data-testid="task-feedback-submit-button"]')
    )
      ? 'submit'
      : 'confirm'
    assert.equal(
      Number(await control.command('getElementCount', '[data-testid="task-feedback-destination"]')),
      primary === 'submit' ? 1 : 0,
      'Only a reviewed destination may offer online submission'
    )
    assert.deepEqual(
      await feedbackActions(control, primary),
      configureActions,
      'Back and the primary action must stay in place when preview opens'
    )
    await control.command(
      'clickWhenEnabled',
      '[data-testid="task-feedback-preview-category-report"]'
    )
    await control.command(
      'clickWhenEnabled',
      '[data-testid="task-feedback-preview-entry-report.md"]'
    )
    await control.command('waitFor', '[data-testid="task-feedback-preview-content"]', {
      visible: true,
      timeoutMs: 2000,
    })
    for (const id of ['task-feedback-preview-scroll', 'task-feedback-preview-content']) {
      const [box] = JSON.parse(await control.command('getElementMetrics', `[data-testid="${id}"]`))
      assert.ok(
        box.scrollWidth <= box.clientWidth + 1,
        `${id} must wrap long paths without scrolling sideways`
      )
    }
    await control.command('clickWhenEnabled', '[data-testid="task-feedback-preview-category-task"]')
    await control.command(
      'clickWhenEnabled',
      '[data-testid="task-feedback-preview-entry-context/task.json"]'
    )
    await control.command('waitFor', '[data-testid="task-feedback-preview-content"]')
    assert.deepEqual(
      await feedbackActions(control, primary),
      configureActions,
      'Expanding the task context must not move the feedback actions'
    )
    const context = JSON.parse(
      await control.command('getText', '[data-testid="task-feedback-preview-content"]')
    )
    assert.equal(context.task.taskId, identity.taskId)
    assert.equal(typeof context.modelSelection?.scopeFingerprint, 'number')
    for (const source of ['configured', 'effective', 'selected']) {
      assert.equal(
        context.modelSelection[source]?.modelName,
        expectedModelName,
        `The feedback preview omitted the ${source} task model identity`
      )
      assert.equal(Object.hasOwn(context.modelSelection[source], 'options'), false)
    }
  } finally {
    await control.command('clickWhenEnabled', '[data-testid="task-feedback-close-button"]')
    await control.command('waitFor', '[data-testid="task-feedback-dialog-overlay"]', {
      visible: false,
    })
  }
}

export async function assertCloudFeedbackDiagnosticsExport(
  control,
  { cloud, deviceId, electronUserDataDirectory, proxy, uiTimeoutMs }
) {
  const remoteArchivePath = `logs/remote/${deviceId}/executor.log`
  const extractionDirectory = await mkdtemp(
    join(electronUserDataDirectory, '.cloud-feedback-export-')
  )
  try {
    // 1. Active cloud task auto-preselects the cloud device and exports real remote executor logs
    //    plus deterministic failed HTTP and frontend runtime error diagnostics.
    await control.command('emitFeedbackDiagnosticFixture', 'body')
    await control.command('clickWhenEnabled', '[data-testid="topnav-feedback-button"]')
    await control.command('clickWhenEnabled', '[data-testid="task-feedback-manual-button"]')
    await control.command('waitFor', REMOTE_SELECT, { visible: true, timeoutMs: uiTimeoutMs })
    assert.equal(
      await control.command('getAttribute', REMOTE_SELECT, { value: 'data-value' }),
      deviceId,
      'Feedback dialog must auto-preselect the active cloud task device'
    )
    await control.command('fill', '[data-testid="task-feedback-note"]', {
      value: 'Cloud feedback diagnostics E2E: export active cloud executor logs.',
    })
    await control.command('clickWhenEnabled', '[data-testid="task-feedback-export-button"]')
    await control.command('waitFor', '[data-testid="task-feedback-preview-list"]', {
      timeoutMs: uiTimeoutMs,
    })
    await control.command('clickWhenEnabled', '[data-testid="task-feedback-preview-category-logs"]')
    await control.command(
      'waitFor',
      `[data-testid="task-feedback-preview-entry-${remoteArchivePath}"]`,
      { timeoutMs: uiTimeoutMs }
    )
    await control.command('clickWhenEnabled', '[data-testid="task-feedback-confirm-button"]')
    await control.command('waitFor', '[data-testid="task-feedback-cancel-button"]', {
      timeoutMs: uiTimeoutMs,
    })
    const exportedPath = (
      await control.command('getText', '[data-testid="task-feedback-dialog-overlay"] p.break-all')
    ).trim()
    await extractZipFixture(exportedPath, extractionDirectory)
    const remoteLog = await readFile(join(extractionDirectory, remoteArchivePath), 'utf8')
    assert.ok(
      remoteLog.startsWith('# remote-device '),
      `Remote log header missing: ${remoteLog.slice(0, 120)}`
    )
    assert.ok(remoteLog.trim().split('\n').length > 1, 'Cloud executor log archive is empty')
    if (cloud.authToken) {
      assert.equal(
        remoteLog.includes(cloud.authToken),
        false,
        'Cloud executor log archive leaked the auth token'
      )
    }
    const networkDiagPath = join(extractionDirectory, 'logs/webview/network-diagnostics.json')
    const rawNetworkDiag = await readFile(networkDiagPath, 'utf8')
    assert.equal(
      rawNetworkDiag.includes('e2e-query-secret-999'),
      false,
      'Cloud network-diagnostics.json leaked query secret'
    )
    const parsedNetworkDiag = JSON.parse(rawNetworkDiag)
    assert.equal(parsedNetworkDiag.schemaVersion, 1)
    assert.ok(Array.isArray(parsedNetworkDiag.events))
    assert.ok(
      parsedNetworkDiag.events.some(event =>
        String(event.path ?? '').includes('/e2e-feedback-diagnostics-probe')
      ),
      `Expected controlled failed HTTP probe in cloud network-diagnostics.json; events=${JSON.stringify(parsedNetworkDiag.events)}`
    )
    for (const event of parsedNetworkDiag.events) {
      assert.equal(
        String(event.path ?? '').includes('?'),
        false,
        `Network diagnostic path leaked query params: ${event.path}`
      )
    }

    const runtimeErrorsPath = join(extractionDirectory, 'logs/webview/runtime-errors.json')
    const rawRuntimeErrors = await readFile(runtimeErrorsPath, 'utf8')
    assert.equal(
      rawRuntimeErrors.includes('e2e-console-secret-888'),
      false,
      'Cloud runtime-errors.json leaked console secret'
    )
    const parsedRuntimeErrors = JSON.parse(rawRuntimeErrors)
    assert.equal(parsedRuntimeErrors.schemaVersion, 1)
    assert.ok(
      parsedRuntimeErrors.events.some(event =>
        String(event.message ?? '').includes('E2E_CONTROLLED_RUNTIME_ERROR_MARKER')
      ),
      `Expected controlled runtime error in cloud runtime-errors.json; events=${JSON.stringify(parsedRuntimeErrors.events)}`
    )
    await control.command('clickWhenEnabled', '[data-testid="task-feedback-cancel-button"]')
    await control.command('waitFor', '[data-testid="task-feedback-dialog-overlay"]', {
      visible: false,
      timeoutMs: uiTimeoutMs,
    })

    // 2. Switching to local-only excludes remote executor logs from the preview.
    await control.command('clickWhenEnabled', '[data-testid="topnav-feedback-button"]')
    await control.command('clickWhenEnabled', '[data-testid="task-feedback-manual-button"]')
    await control.command('waitFor', REMOTE_SELECT, { visible: true, timeoutMs: uiTimeoutMs })
    await control.command('clickWhenEnabled', REMOTE_SELECT)
    await control.command('waitFor', REMOTE_LOCAL_ONLY, { visible: true, timeoutMs: uiTimeoutMs })
    await control.command('clickWhenEnabled', REMOTE_LOCAL_ONLY)
    assert.equal(
      await control.command('getAttribute', REMOTE_SELECT, { value: 'data-value' }),
      '__local_only__'
    )
    await control.command('fill', '[data-testid="task-feedback-note"]', {
      value: 'Cloud feedback diagnostics E2E: local-only mode skips remote device logs.',
    })
    await control.command('clickWhenEnabled', '[data-testid="task-feedback-export-button"]')
    await control.command('waitFor', '[data-testid="task-feedback-preview-list"]', {
      timeoutMs: uiTimeoutMs,
    })
    await control.command('clickWhenEnabled', '[data-testid="task-feedback-preview-category-logs"]')
    assert.equal(
      Number(
        await control.command(
          'getElementCount',
          `[data-testid="task-feedback-preview-entry-${remoteArchivePath}"]`
        )
      ),
      0,
      'Local-only selection must omit remote executor logs'
    )
    await control.command('clickWhenEnabled', '[data-testid="task-feedback-close-button"]')
    await control.command('waitFor', '[data-testid="task-feedback-dialog-overlay"]', {
      visible: false,
      timeoutMs: uiTimeoutMs,
    })

    // 3. Non-task surface (/plugins) defaults to local-only, degrades gracefully when the
    //    selected remote device is offline, and still produces a valid ZIP with the warning.
    await control.command('navigate', 'body', { value: '/plugins' })
    await control.command('waitFor', '[data-testid="topnav-feedback-button"]', {
      timeoutMs: uiTimeoutMs,
    })
    await control.command('clickWhenEnabled', '[data-testid="topnav-feedback-button"]')
    await control.command('clickWhenEnabled', '[data-testid="task-feedback-manual-button"]')
    await control.command('waitFor', REMOTE_SELECT, { visible: true, timeoutMs: uiTimeoutMs })
    assert.equal(
      await control.command('getAttribute', REMOTE_SELECT, { value: 'data-value' }),
      '__local_only__',
      '/plugins must auto-preselect local-only when no remote task or assistant is active'
    )
    const remoteOption = `[data-testid="task-feedback-remote-device-select-option-${deviceId}"]`
    await control.command('clickWhenEnabled', REMOTE_SELECT)
    await control.command('waitFor', remoteOption, { visible: true, timeoutMs: uiTimeoutMs })
    await control.command('clickWhenEnabled', remoteOption)
    await control.command('fill', '[data-testid="task-feedback-note"]', {
      value: 'Cloud feedback diagnostics E2E: unreachable remote device degrades with warning.',
    })

    const offlineExtractionDirectory = await mkdtemp(
      join(electronUserDataDirectory, '.cloud-feedback-offline-export-')
    )
    proxy.disconnectWebSockets(true)
    try {
      await control.command('clickWhenEnabled', '[data-testid="task-feedback-export-button"]')
      await control.command('waitFor', '[data-testid="task-feedback-preview-list"]', {
        timeoutMs: Math.max(uiTimeoutMs, 12_000),
      })
      await control.command('waitFor', '[data-testid="task-feedback-warnings-notice"]', {
        visible: true,
        timeoutMs: uiTimeoutMs,
      })
      const warningsText = await control.command(
        'getText',
        '[data-testid="task-feedback-warnings-notice"]'
      )
      assert.ok(
        warningsText.includes(`Remote device ${deviceId}`),
        `Expected remote device degradation warning; got: ${warningsText}`
      )
      await control.command('clickWhenEnabled', '[data-testid="task-feedback-confirm-button"]')
      await control.command('waitFor', '[data-testid="task-feedback-cancel-button"]', {
        timeoutMs: uiTimeoutMs,
      })
      const offlineExportedPath = (
        await control.command('getText', '[data-testid="task-feedback-dialog-overlay"] p.break-all')
      ).trim()
      await extractZipFixture(offlineExportedPath, offlineExtractionDirectory)
      const offlineManifest = JSON.parse(
        await readFile(join(offlineExtractionDirectory, 'manifest.json'), 'utf8')
      )
      assert.ok(
        Array.isArray(offlineManifest.warnings) &&
          offlineManifest.warnings.some(warning =>
            String(warning).includes(`Remote device ${deviceId}`)
          ),
        `Offline exported ZIP manifest missing remote degradation warning: ${JSON.stringify(offlineManifest.warnings)}`
      )
      const offlineNetworkDiag = JSON.parse(
        await readFile(
          join(offlineExtractionDirectory, 'logs/webview/network-diagnostics.json'),
          'utf8'
        )
      )
      assert.equal(offlineNetworkDiag.schemaVersion, 1)
    } finally {
      proxy.disconnectWebSockets(false)
      await rm(offlineExtractionDirectory, { recursive: true, force: true })
    }

    await control.command('clickWhenEnabled', '[data-testid="task-feedback-cancel-button"]')
    await control.command('waitFor', '[data-testid="task-feedback-dialog-overlay"]', {
      visible: false,
      timeoutMs: uiTimeoutMs,
    })
    await control.command('navigate', 'body', { value: '/' })
    const reconnectDeadline = Date.now() + uiTimeoutMs
    while (proxy.websockets.size === 0 && Date.now() < reconnectDeadline) {
      await new Promise(resolve => setTimeout(resolve, 100))
    }
    assert.ok(proxy.websockets.size > 0, 'Cloud socket did not reconnect after feedback test')
    console.log(
      '[desktop-e2e] PASS cloud feedback diagnostics: auto-preselect, real remote log tail, local-only switch, and offline warning ZIP export'
    )
  } finally {
    await rm(extractionDirectory, { recursive: true, force: true })
  }
}

export async function assertCloudSurfaceFeedbackPreselection(
  control,
  { cloud, deviceId, projectRowSelector, uiTimeoutMs }
) {
  // 1. New-task draft under a cloud project strictly preselects that project's cloud device.
  await control.command(
    'clickWhenEnabled',
    `${projectRowSelector} [data-testid="project-new-conversation-button"]`
  )
  await control.command(
    'waitFor',
    `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="chat-message-input"]`,
    {
      visible: true,
      timeoutMs: uiTimeoutMs,
    }
  )
  await control.command('clickWhenEnabled', '[data-testid="topnav-feedback-button"]')
  await control.command('clickWhenEnabled', '[data-testid="task-feedback-manual-button"]')
  await control.command('waitFor', REMOTE_SELECT, { visible: true, timeoutMs: uiTimeoutMs })
  assert.equal(
    await control.command('getAttribute', REMOTE_SELECT, { value: 'data-value' }),
    deviceId,
    'New-task draft under a cloud project must strictly auto-preselect that cloud device'
  )
  await control.command('clickWhenEnabled', '[data-testid="task-feedback-close-button"]')
  await control.command('waitFor', '[data-testid="task-feedback-dialog-overlay"]', {
    visible: false,
    timeoutMs: uiTimeoutMs,
  })

  // 2. Collaboration AssistantHome bound to a cloud execution device strictly preselects it.
  const { assistant } = await fetchJson(`${cloud.backendUrl}/api/v1/personal-assistant`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${cloud.authToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      definitions: [
        {
          roleId: '@primary',
          name: 'Cloud feedback assistant',
          prompt: 'Reply to the message.',
          executionDeviceId: deviceId,
          settings: {
            model: {
              runtime: 'codex',
              provider: 'openai',
              model_id: CLOUD_PUBLIC_MODEL_NAME,
              source: 'cloud',
              cloud_model: {
                name: CLOUD_PUBLIC_MODEL_NAME,
                type: 'public',
                namespace: 'default',
                resource_user_id: 0,
              },
            },
          },
        },
      ],
    }),
    signal: AbortSignal.timeout(uiTimeoutMs),
  })
  assert.equal(
    assistant.definitions.find(item => item.roleId === '@primary')?.bot?.spec?.execution_policy
      ?.environment_id,
    deviceId,
    'Fixture personal assistant must bind to the cloud device'
  )

  await control.command('setAppPreferences', 'body', {
    value: JSON.stringify({ collaborationExperienceEnabled: true }),
  })
  try {
    await control.command('navigate', 'body', { value: '/stand-in' })
    await openAssistantDashboard(control)
    await control.command('clickWhenEnabled', '[data-testid="topnav-feedback-button"]')
    await control.command('clickWhenEnabled', '[data-testid="task-feedback-manual-button"]')
    await control.command('waitFor', REMOTE_SELECT, { visible: true, timeoutMs: uiTimeoutMs })
    assert.equal(
      await control.command('getAttribute', REMOTE_SELECT, { value: 'data-value' }),
      deviceId,
      'Collaboration AssistantHome must strictly auto-preselect its bound cloud execution device'
    )
    await control.command('clickWhenEnabled', '[data-testid="task-feedback-close-button"]')
    await control.command('waitFor', '[data-testid="task-feedback-dialog-overlay"]', {
      visible: false,
      timeoutMs: uiTimeoutMs,
    })
  } finally {
    await control.command('setAppPreferences', 'body', {
      value: JSON.stringify({ collaborationExperienceEnabled: false }),
    })
  }
  console.log(
    '[desktop-e2e] PASS cloud surface feedback preselection: new-task draft and collaboration AssistantHome'
  )
}
