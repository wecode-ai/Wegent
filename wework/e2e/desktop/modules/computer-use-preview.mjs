import assert from 'node:assert/strict'
import { waitForValue, withTimeout } from './wait.mjs'

const ACTIVITY = '[data-testid="computer-use-activity-indicator"]'
const PROMPT = '[data-testid="computer-use-app-prompt"]'
const REVOKE = '[data-testid="computer-use-app-revoke"]'
const RESUME_CONTROLS = [
  '[data-testid="computer-use-resume-button"]',
  '[data-testid="computer-use-settings-resume"]',
]

async function call(record, name, args, signal = AbortSignal.timeout(10_000)) {
  const response = await fetch(`http://${record.address}/computer`, {
    method: 'POST',
    headers: { authorization: `Bearer ${record.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ action: 'callTool', name, arguments: args }),
    signal,
  })
  assert.equal(response.status, 200)
  return response.json()
}

/** Use the isolated workbench, never another desktop application, as the test subject. */
export async function workbenchWindow(control, record) {
  const target = JSON.parse(await control.command('computerUsePanel', 'body', { value: 'target' }))
  assert.equal(target.pid, record.pid, 'The panel target must belong to this isolated host')
  assert.ok(Number.isSafeInteger(target.window_id) && target.window_id > 0)
  return target
}

export async function verifyComputerUseAppAccess(control, record, timeoutMs, target) {
  await control.command('focusMainWindow', 'body')
  const panel = async value =>
    JSON.parse(await control.command('computerUsePanel', 'body', { value }))
  const observe = signal =>
    call(record, 'verify_state', { ...target, expect: [{ window: { exists: true } }] }, signal)
  const assertObserved = result => {
    assert.equal(result.ok, true, result.error)
    assert.equal(result.data.isError, false, result.data.text)
    assert.deepEqual(JSON.parse(result.data.structuredJson), { ...target, ok: true, exists: true })
  }
  const decide = async choice => {
    const controller = new AbortController()
    const observation = observe(
      AbortSignal.any([controller.signal, AbortSignal.timeout(timeoutMs)])
    ).then(
      value => ({ value }),
      error => ({ error })
    )
    try {
      await control.command('waitFor', PROMPT, { visible: true, text: 'verify_state' })
      if (choice === 'abort') {
        controller.abort()
        assert.equal((await observation).error?.name, 'AbortError')
      } else {
        if (choice === 'deny')
          assert.equal((await panel('inspect')).visible, false, 'Preview started before consent')
        const button = `[data-testid="computer-use-app-${choice}"]`
        await control.command('waitFor', button, { visible: true, enabled: true })
        await control.command('nativePress', button, { key: 'Enter' })
        const { value, error } = await observation
        if (error) throw error
        if (choice === 'deny') {
          assert.equal(value.ok, false, 'The denied observation succeeded')
          assert.match(value.error, /App access declined by user/)
          assert.equal(value.data, undefined, 'The denied observation returned window content')
        } else assertObserved(value)
      }
      await control.command('waitFor', PROMPT, { visible: false })
      await control.command('waitFor', ACTIVITY, { visible: false })
    } finally {
      controller.abort()
      await observation
    }
  }
  await decide('deny')
  await decide('abort')
  await decide('once')
  await decide('always')
  assertObserved(await observe())
  await revokeComputerUseApp(control, timeoutMs)
  await decide('always')
  console.log('[computer-use] Denial, interrupted consent, one-time access and reapproval verified')
}

export async function revokeComputerUseApp(control, timeoutMs) {
  await control.command('scrollIntoView', REVOKE, { visible: true, enabled: true })
  assert.equal(Number(await control.command('getElementCount', REVOKE)), 1)
  await control.command('nativePress', REVOKE, { key: 'Enter' })
  await waitForValue(
    () => control.command('getElementCount', REVOKE),
    count => Number(count) === 0,
    'The remembered application was not removed',
    timeoutMs
  )
}

/** A platform without isolated window pixels must still show the takeover controls. */
async function canPreview(record, target) {
  const result = await call(record, 'get_window_state', {
    ...target,
    display_only: true,
    include_screenshot: true,
    include_accessibility_tree: false,
    max_image_dimension: 512,
  })
  assert.equal(result.ok, true)
  if (result.data.isError) {
    assert.equal(result.data.errorCode, 'capture_unavailable', 'Unexpected window capture failure')
    return false
  }
  const state = JSON.parse(result.data.structuredJson)
  assert.equal(state.pid, target.pid)
  assert.equal(state.window_id, target.window_id)
  return state.screenshot_frame_valid === true && !state.screenshot_composited
}

async function verifyTakeover(control, record, target, expectImage, resume, timeoutMs) {
  const panel = async value =>
    JSON.parse(await control.command('computerUsePanel', 'body', { value }))
  const waitForPanel = expanded =>
    waitForValue(
      () => panel('inspect'),
      state =>
        state.visible &&
        state.activeObservation &&
        state.expanded === expanded &&
        (!expanded || !expectImage || state.hasImage),
      `Computer use preview did not ${expanded ? 'expand' : 'collapse'} during observation`,
      Math.min(timeoutMs, 5_000)
    )
  const controller = new AbortController()
  const observation = call(
    record,
    'verify_state',
    {
      ...target,
      expect: [{ window: { exists: false } }],
      include_screenshot: false,
      timeout_ms: 10_000,
    },
    controller.signal
  ).then(
    value => ({ value }),
    error => ({ error })
  )
  try {
    await control.command('waitFor', ACTIVITY, { text: 'verify_state' })
    const shown = await waitForPanel(true)
    assert.equal(shown.focused, false, 'The preview took keyboard focus')
    assert.equal(JSON.parse(await control.command('getNativeWindowState', 'body')).focused, true)
    await panel('toggle')
    const collapsed = await waitForPanel(false)
    assert.ok(collapsed.height < shown.height, 'Collapse did not shrink the native window')
    assert.equal(collapsed.hasSource, false, 'Collapsed preview retained a screenshot')
    await panel('toggle')
    const expanded = await waitForPanel(true)
    assert.equal(expanded.height, shown.height)
    assert.equal(JSON.parse(await control.command('getNativeWindowState', 'body')).focused, true)
    await panel('take-over')
    const { value, error } = await withTimeout(
      observation,
      5_000,
      'Takeover did not stop verify_state'
    )
    if (error) throw error
    assert.equal(value.ok, false)
    assert.match(value.error, /stopped by user.*outcome is unknown/)
    await control.command('waitFor', resume, { enabled: true, visible: true })
    assert.equal((await panel('inspect')).visible, false, 'Takeover left the preview visible')
    const blocked = await call(record, 'list_windows', { pid: target.pid })
    assert.equal(blocked.ok, false)
    assert.match(blocked.error, /paused/i)
    await control.command('clickWhenEnabled', resume)
    await control.command('waitFor', ACTIVITY, { visible: false })
    const resumed = await call(record, 'list_windows', { pid: target.pid })
    assert.equal(resumed.ok, true)
    assert.equal(resumed.data.isError, false)
    assert.ok(
      JSON.parse(resumed.data.structuredJson).windows.some(
        win => win.pid === target.pid && win.window_id === target.window_id
      ),
      'Resume lost the original target window'
    )
  } finally {
    controller.abort()
    await observation
  }
}

async function verifyWindowsDelivery(control, expectImage) {
  const check = '[data-testid="computer-use-windows-check-button"]'
  const status = '[data-testid="computer-use-windows-check-status"]'
  await control.command('scrollIntoView', check, { visible: true, enabled: true })
  await control.command('click', check)
  const ready = `[data-testid="computer-use-settings-page"]:has(${check}[aria-busy="false"]:enabled)`
  const result = expectImage ? `${status}:not(:empty)` : `:has(> ${status}:empty) + [role="alert"]`
  await control.command('waitFor', `${ready} ${result}`, { visible: true })
  assert.equal(JSON.parse(await control.command('getNativeWindowState', 'body')).focused, true)
  const toggle = '[data-testid="computer-use-background-only-toggle"]'
  const dialog = '[data-testid="computer-use-windows-foreground-dialog"]'
  await control.command('scrollIntoView', toggle)
  for (const choice of ['cancel', 'confirm', 'confirm']) {
    await control.command('clickWhenEnabled', `${toggle}[aria-checked="true"]`)
    await control.command('waitFor', dialog, { visible: true })
    assert.equal(await control.command('getAttribute', toggle, { value: 'aria-checked' }), 'true')
    await control.command(
      'clickWhenEnabled',
      `[data-testid="computer-use-windows-foreground-${choice}"]`,
      {
        visible: true,
      }
    )
    await control.command('waitFor', dialog, { visible: false })
    if (choice === 'confirm')
      await control.command('clickWhenEnabled', `${toggle}[aria-checked="false"]`)
    await control.command('waitFor', `${toggle}[aria-checked="true"]`, { enabled: true })
  }
}

export async function verifyComputerUsePreview(control, record, timeoutMs, platform) {
  for (const setting of ['background-only', 'preview']) {
    await control.command(
      'waitFor',
      `[data-testid="computer-use-${setting}-toggle"][aria-checked="true"]`
    )
  }
  if (!record) {
    // macOS with missing permissions must explain why there is no bridge.
    await control.command(
      'waitFor',
      '[data-testid="computer-use-open-accessibility-settings-button"], [data-testid="computer-use-open-screen-recording-settings-button"]',
      { visible: true }
    )
    return
  }
  await control.command('focusMainWindow', 'body')
  const target = await workbenchWindow(control, record)
  const denied = await call(record, 'bring_to_front', target)
  assert.equal(denied.ok, false)
  assert.match(denied.error, /background/i)
  const expectImage = await canPreview(record, target)
  if (platform === 'win32') await verifyWindowsDelivery(control, expectImage)
  for (const resume of RESUME_CONTROLS) {
    await verifyTakeover(control, record, target, expectImage, resume, timeoutMs)
  }
  console.log('[computer-use] Background-only, preview, takeover and resume verified', {
    expectImage,
  })
}
