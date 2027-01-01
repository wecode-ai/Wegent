import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { waitForValue } from './wait.mjs'
import { assertWorkbenchLauncher } from './workbench-navigation.mjs'

const PRIMARY = process.platform === 'win32' ? 'Control' : 'Meta'
const NATIVE_PRIMARY = process.platform === 'darwin' ? 'Meta' : 'Control'
const DRAFT = 'Conversation shortcut regression draft'
const PANEL_MOTION_TEST_IDS = new Set([
  'desktop-workbench-scroll-frame',
  'right-workspace-panel-motion-host',
  'right-workspace-panel-shell',
  'right-workspace-panel-motion',
])
const MAX_PANEL_MOTION_FRAMES = 1024

async function writePanelMotionEvidence(resultDir, sample) {
  const frames =
    sample.frames.length <= MAX_PANEL_MOTION_FRAMES
      ? sample.frames
      : [
          ...sample.frames.slice(0, MAX_PANEL_MOTION_FRAMES / 2),
          ...sample.frames.slice(-MAX_PANEL_MOTION_FRAMES / 2),
        ]
  const flag = value => (value === 'true' || value === 'false' ? value : null)
  const evidence = {
    schemaVersion: 1,
    expired: sample.expired,
    totalFrames: sample.frames.length,
    omittedFrames: sample.frames.length - frames.length,
    frames: frames.map(frame => ({
      time: frame.time,
      elementCount: frame.elements.length,
      elements: frame.elements
        .slice(0, PANEL_MOTION_TEST_IDS.size)
        .filter(element => PANEL_MOTION_TEST_IDS.has(element.testId))
        .map(element => ({
          testId: element.testId,
          identity: element.identity,
          ariaHidden: flag(element.ariaHidden),
          panelPresent: flag(element.panelPresent),
          panelSettled: flag(element.panelSettled),
          reducedMotion: element.reducedMotion,
          left: element.left,
          right: element.right,
          top: element.top,
          bottom: element.bottom,
          width: element.width,
          height: element.height,
          animationCount: element.animations.length,
          animations: element.animations.slice(0, 8).map(animation => ({
            time: typeof animation.time === 'number' ? animation.time : null,
            state: animation.state,
          })),
        })),
    })),
  }
  await writeFile(
    join(resultDir, 'conversation-browser-panel-motion.json'),
    `${JSON.stringify(evidence)}\n`,
    'utf8'
  )
}

async function verifyBrowserPanelToggle(control, composerSelector, resultDir) {
  const workbench = '[data-testid="desktop-workbench-main"][data-active-workbench-pane="true"]'
  const motionHost = `${workbench} [data-testid="right-workspace-panel-motion-host"]`
  const shell = `${workbench} [data-testid="right-workspace-panel-shell"]`
  const motion = `${shell} [data-testid="right-workspace-panel-motion"]`
  const chatFrame = `${workbench} [data-testid="desktop-workbench-scroll-frame"]`
  const address = `${workbench} [data-testid="workspace-browser-url-input"]`
  const browserTab = '[role="tab"][data-testid^="right-workspace-browser-tab-"]'
  const selectedBrowserTab = `${browserTab}[aria-selected="true"]`
  const key = `${NATIVE_PRIMARY}+Shift+B`
  const timeoutMs = 5_000
  const shellWidth = () => control.command('getStyle', shell, { value: 'width' })
  const waitForPanel = open =>
    control.command('waitFor', `${shell}[aria-hidden="${!open}"]`, { timeoutMs })
  const selectedTabId = () =>
    control.command('getAttribute', selectedBrowserTab, {
      value: 'data-testid',
      visible: true,
    })

  await control.command('setReducedMotion', 'body', { value: 'no-preference' })
  try {
    await waitForPanel(false)
    await control.command('finishAnimations', 'body')
    assert.equal(await shellWidth(), '0px', 'The hidden panel shell must start collapsed')
    await control.command('startElementMetricsSampling', workbench, {
      target: [chatFrame, motionHost, shell, motion].join(', '),
      value: String(4 * timeoutMs),
    })
    let tabId
    let sample
    let settledOpenWidth
    try {
      await control.command('nativePress', composerSelector, { key })
      await waitForPanel(true)
      await control.command('waitFor', address, { timeoutMs, visible: true })
      await control.command('waitFor', `${shell}[data-panel-settled="true"]`, { timeoutMs })
      // The inner track excludes the shell border. Measure the settled shell
      // directly, using the same geometry as the motion samples.
      const [openPanel] = JSON.parse(await control.command('getElementMetrics', shell))
      settledOpenWidth = openPanel?.width
      assert.ok(settledOpenWidth > 0, 'The opened panel must have non-zero width')
      tabId = await selectedTabId()
      await control.command('nativePress', address, { key })
      await waitForPanel(false)
      await control.command('waitFor', `${shell}[data-panel-present="false"]`, { timeoutMs })
      await waitForValue(
        async () => JSON.parse(await control.command('getElementMetricsSample', workbench)),
        current =>
          current.frames
            .at(-1)
            ?.elements.some(
              element =>
                element.testId === 'right-workspace-panel-shell' && element.panelPresent === 'false'
            ),
        'The final conversation geometry was not painted',
        timeoutMs
      )
    } finally {
      sample = JSON.parse(await control.command('stopElementMetricsSampling', workbench))
      try {
        await writePanelMotionEvidence(resultDir, sample)
      } catch (error) {
        const code =
          typeof error?.code === 'string' && /^[A-Z0-9_]{1,40}$/.test(error.code)
            ? error.code
            : 'UNKNOWN'
        console.warn('[desktop-e2e-panel-motion] Evidence write failed', { code })
      }
    }
    assert.equal(sample.expired, false, 'Panel motion sampling expired')
    const initial = sample.frames[0].elements.find(
      element => element.testId === 'desktop-workbench-scroll-frame'
    )
    let minOpenChatWidth = Infinity
    let opening = false
    let closing = false
    for (const frame of sample.frames) {
      const chat = frame.elements.find(
        element => element.testId === 'desktop-workbench-scroll-frame'
      )
      const host = frame.elements.find(
        element => element.testId === 'right-workspace-panel-motion-host'
      )
      const panel = frame.elements.find(element => element.testId === 'right-workspace-panel-shell')
      const track = frame.elements.find(
        element => element.testId === 'right-workspace-panel-motion'
      )
      assert.ok(initial && chat && panel && track, 'The conversation and panel must remain mounted')
      assert.equal(
        chat.identity,
        initial.identity,
        'The conversation must not remount during panel motion'
      )
      assert.ok(
        Math.abs(chat.left - initial.left) <= 2,
        'The conversation left edge must remain anchored during panel motion'
      )
      if (panel.panelPresent === 'false') {
        assert.ok(
          Math.abs(chat.width - initial.width) <= 1,
          'The closed conversation must restore its full width'
        )
        continue
      }
      minOpenChatWidth = Math.min(minOpenChatWidth, chat.width)
      assert.ok(chat.right <= panel.left + 2, 'The moving panel must never cover the conversation')
      const slideAnimations = host?.animations.length ? host.animations : panel.animations
      if (
        panel.width > 1 &&
        panel.width < settledOpenWidth - 1 &&
        slideAnimations.some(animation => animation.state === 'running')
      ) {
        if (panel.ariaHidden === 'true') closing = true
        else opening = true
      }
    }
    assert.ok(
      initial.width - minOpenChatWidth > 80,
      'Opening the panel must narrow the conversation column'
    )
    assert.ok(opening && closing, 'The panel must have intermediate frames in both directions')

    await control.command('setReducedMotion', 'body', { value: 'reduce' })
    await control.command('nativePress', composerSelector, { key })
    await waitForPanel(true)
    await control.command('waitFor', address, { timeoutMs, visible: true })
    assert.equal(await selectedTabId(), tabId, 'Reopening must preserve the browser tab')
    assert.equal(Number(await control.command('getElementCount', browserTab, { visible: true })), 1)
    assert.equal(
      await control.command('getStyle', motionHost, { value: 'transition-property' }),
      'none',
      'Reduced motion must disable the panel reveal'
    )
    assert.equal(
      await control.command('getAttribute', shell, { value: 'data-panel-settled' }),
      'true',
      'Reduced motion must settle the panel immediately'
    )
    assert.notEqual(await shellWidth(), '0px')
    await control.command('nativePress', address, { key: `${PRIMARY}+Alt+B` })
    await waitForPanel(false)
    await control.command('nativePress', composerSelector, { key: `${PRIMARY}+Alt+B` })
    await waitForPanel(true)
    assert.equal(await selectedTabId(), tabId)
    await control.command('click', `[data-testid="${tabId}-close-button"]`)
    await waitForPanel(false)
  } finally {
    await control.command('setReducedMotion', 'body', { value: 'system' })
  }
}

export async function verifyEmptyConversationFind(control, composerSelector, resultDir) {
  await control.command('waitFor', '[data-testid="desktop-empty-composer-frame"]')
  const draft = await control.command('getValue', composerSelector)
  const input = '[data-testid="conversation-find-input"]'
  await control.command('nativePress', composerSelector, { key: `${NATIVE_PRIMARY}+F` })
  await control.command('waitFor', input)
  await control.command('fill', input, { value: 'WEWORK_EMPTY_CHAT_FIND_SENTINEL' })
  assert.equal(
    await control.command('getAttribute', '[data-testid="conversation-find-next-button"]', {
      value: 'disabled',
    }),
    ''
  )
  await control.command('nativePress', input, { key: 'Escape' })
  assert.equal(Number(await control.command('getElementCount', input)), 0)
  assert.equal(await control.command('getValue', composerSelector), draft)
  await verifyBrowserPanelToggle(control, composerSelector, resultDir)
  assert.equal(await control.command('getValue', composerSelector), draft)
}

// The rail owns the sidebar toggle. Pane controls hidden by the unified header
// still exist in the DOM while the sidebar is collapsed.
const rail = '[data-testid="workspace-rail-header"]'
const railToggle = id => `${rail} [data-testid="${id}"]`

async function assertCollapsedConversationToolbar(control) {
  const header = '[data-testid="workbench-main-header"]:not([inert] *, [aria-hidden="true"] *)'
  const buttons = [
    'conversation-project-button',
    'toggle-bottom-workspace-panel-button',
    'toggle-right-workspace-panel-button',
  ]
  const toggle = railToggle('expand-sidebar-button')
  const selectors = [
    toggle,
    `${toggle} svg`,
    railToggle('workbench-launcher'),
    '[data-testid="workspace-tab-strip-container"] [data-testid="workspace-tab-add"]',
    header,
  ]
  for (const id of buttons) {
    const button = `${header} [data-testid="${id}"]`
    selectors.push(button, `${button} svg`)
  }
  selectors.push(
    '[data-testid="titlebar-notifications"] [data-testid="wework-notifications-button"]'
  )
  const boxes = JSON.parse(await control.command('getElementMetrics', selectors.join(', ')))
  assert.equal(boxes.length, selectors.length, 'Expected a single collapsed project toolbar')
  const [
    expand,
    expandIcon,
    launcher,
    addTab,
    bar,
    folder,
    folderIcon,
    bottom,
    bottomIcon,
    right,
    rightIcon,
    bell,
  ] = boxes
  for (const target of [expand, addTab, folder, bottom, right]) {
    assert.equal(target.width, 28, 'Toolbar buttons must be 28px wide')
    assert.equal(target.height, 28, 'Toolbar buttons must be 28px tall')
  }
  assert.equal(expandIcon.left - expand.left, 6, 'Center the sidebar icon in its target')
  assert.equal(folderIcon.left - folder.left, 6, 'Center the project icon in its target')
  assert.equal(expandIcon.top, folderIcon.top, 'Align sidebar and project icons on one row')
  assertWorkbenchLauncher(launcher, expand, addTab)
  assert.equal(addTab.top, expand.top, 'Center New tab on the collapsed toolbar')
  assert.ok(
    addTab.hitTestVisible && addTab.right <= bar.left,
    'Keep New tab clear of the project header'
  )
  assert.ok(folder.left >= expand.right + 4, 'Separate the project target from the sidebar toggle')
  assert.ok(right.bottom + 4 <= bell.top, 'Keep panel controls above status bar notifications')
  assert.equal(folderIcon.left - bar.left, 8, 'Inset the project icon in the collapsed pane header')
  assert.equal(right.left - bottom.right, 4, 'Separate panel toggles by 4px')
  assert.equal(rightIcon.left - bottomIcon.right, 16, 'Keep 16px between peer icons')
  assert.equal(bar.right - rightIcon.right, 12, 'Inset the last panel icon by 12px')
}

export async function verifyConversationShortcuts(control, composerSelector, searchQuery) {
  const originalDraft = await control.command('getValue', composerSelector)
  await control.command('fill', composerSelector, { value: DRAFT })

  const collapsed =
    Number(await control.command('getElementCount', railToggle('expand-sidebar-button'))) > 0
  const toggledSidebar = collapsed ? 'collapse-sidebar-button' : 'expand-sidebar-button'
  const restoredSidebar = collapsed ? 'expand-sidebar-button' : 'collapse-sidebar-button'
  await control.command('nativePress', composerSelector, { key: `${PRIMARY}+B` })
  await control.command('waitFor', railToggle(toggledSidebar))
  if (!collapsed) await assertCollapsedConversationToolbar(control)
  await control.command('nativePress', composerSelector, { key: `${PRIMARY}+B` })
  await control.command('waitFor', railToggle(restoredSidebar))
  if (collapsed) await assertCollapsedConversationToolbar(control)

  await control.command('nativePress', composerSelector, { key: 'Control+Shift+M' })
  await control.command('waitFor', '[data-testid="model-selector-menu"]')
  await control.command('click', '[data-testid="model-selector-button"]')
  const modelButton = '[data-testid="model-selector-button"]'
  const pickerFocus =
    '[data-model-selector-layer="true"]:focus, [data-model-selector-layer="true"] :focus'
  await control.command('waitFor', `${modelButton}[aria-expanded="false"]`, { timeoutMs: 5_000 })
  await control.command('nativePress', composerSelector, { key: 'Control+Shift+M' })
  await control.command('waitFor', '[data-testid="model-selector-menu"]', {
    visible: true,
    timeoutMs: 5_000,
  })
  await control.command('waitFor', pickerFocus, { timeoutMs: 5_000 })
  await control.command('nativePress', pickerFocus, { key: 'Control+Shift+M' })
  await control.command('waitFor', `${modelButton}[aria-expanded="false"]`, { timeoutMs: 5_000 })

  await control.command('nativePress', composerSelector, { key: `${PRIMARY}+Alt+B` })
  await control.command('waitFor', '[data-testid="right-workspace-launcher"]')
  await control.command('nativePress', composerSelector, { key: `${PRIMARY}+Alt+B` })
  assert.equal(
    await control.command('getAttribute', '[data-testid="right-workspace-panel-shell"]', {
      value: 'aria-hidden',
    }),
    'true'
  )
  assert.equal(await control.command('getValue', composerSelector), DRAFT)

  await control.command('nativePress', composerSelector, { key: `${NATIVE_PRIMARY}+Alt+S` })
  await control.command('waitFor', '[data-testid="right-workspace-chat-panel"]')
  await control.command(
    'waitFor',
    '[data-testid="right-workspace-panel-shell"][data-panel-settled="true"]',
    { timeoutMs: 5_000 }
  )
  assert.equal(
    await control.command('getAttribute', '[data-testid="right-workspace-panel-shell"]', {
      value: 'aria-hidden',
    }),
    'false'
  )
  const sideChatComposer =
    '[data-testid="right-workspace-chat-panel"] [data-testid="chat-message-input"]'
  const sideModelButton =
    '[data-testid="right-workspace-chat-panel"] [data-testid="model-selector-button"]'
  await control.command('waitFor', sideChatComposer, { visible: true, timeoutMs: 5_000 })
  await control.command('nativePress', sideChatComposer, { key: 'Control+Shift+M' })
  await control.command('waitFor', `${sideModelButton}[aria-expanded="true"]`, { timeoutMs: 5_000 })
  await control.command('waitFor', '[data-testid="model-selector-menu"]', {
    visible: true,
    timeoutMs: 5_000,
  })
  await control.command('waitFor', pickerFocus, { timeoutMs: 5_000 })
  assert.equal(
    await control.command('getAttribute', modelButton, { value: 'aria-expanded' }),
    'false',
    'The model shortcut must target the focused side composer rather than the main composer'
  )
  await control.command('nativePress', pickerFocus, { key: 'Control+Shift+M' })
  await control.command('waitFor', `${sideModelButton}[aria-expanded="false"]`, {
    timeoutMs: 5_000,
  })
  assert.equal(await control.command('getValue', composerSelector), DRAFT)
  await control.command('nativePress', composerSelector, { key: `${PRIMARY}+Alt+B` })

  // Native selection and replacement must still belong to the composer.
  await control.command('nativePress', composerSelector, { key: `${NATIVE_PRIMARY}+A` })
  await control.command('nativePress', composerSelector, { key: 'x' })
  assert.equal(await control.command('getValue', composerSelector), 'x')
  await control.command('fill', composerSelector, { value: originalDraft })

  const input = '[data-testid="conversation-find-input"]'
  const count = '[data-testid="conversation-find-count"]'
  await control.command('nativePress', composerSelector, { key: `${NATIVE_PRIMARY}+F` })
  await control.command('waitFor', input)
  await control.command('fill', input, { value: searchQuery })
  await control.command('waitFor', count, { text: '1', timeoutMs: 10_000 })
  await control.command('nativePress', input, { key: 'Enter' })
  await control.command('nativePress', input, { key: 'Shift+Enter' })
  await control.command('nativePress', input, { key: `${NATIVE_PRIMARY}+F` })
  assert.equal(await control.command('getValue', input), searchQuery)
  await control.command('fill', input, { value: 'WEWORK_FIND_NO_MATCH_SENTINEL' })
  assert.equal(
    await control.command('getAttribute', '[data-testid="conversation-find-next-button"]', {
      value: 'disabled',
    }),
    ''
  )
  await control.command('nativePress', input, { key: 'Escape' })
  assert.equal(Number(await control.command('getElementCount', input)), 0)
  assert.equal(await control.command('getValue', composerSelector), originalDraft)
  await control.command('nativePress', composerSelector, { key: `${NATIVE_PRIMARY}+F` })
  await control.command('waitFor', input)
  assert.equal(await control.command('getValue', input), '')
  await control.command('nativePress', input, { key: 'Escape' })
  assert.equal(Number(await control.command('getElementCount', input)), 0)
}
