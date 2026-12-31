import { selectedToolCall } from './model-tool-calls.mjs'
import assert from 'node:assert/strict'
import { mkdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { createDevtoolsClient, writeDiagnosticFile } from '../../../scripts/ai-verify-devtools.mjs'
import { waitForEmbeddedBrowserVisibility } from './embedded-browser-visibility.mjs'
import { createModelResponseGates } from './model-response-gates.mjs'
import { createZipFixture } from './zip-fixtures.mjs'
import { fetchLocalRuntimeJson } from './runtime-request.mjs'
import { createVisualizationFixtureWriteCommand } from './visualization-fixture-command.mjs'
import { selectWorkbenchTheme } from './appearance-theme.mjs'
import { withTimeout, WORKBENCH_READY_TIMEOUT_MS } from './shared.mjs'
import { requestExecutor } from './executor-rpc.mjs'
import { toolOutputText } from './response-protocol.mjs'
import { waitForValue } from './workspace-agent-setup.mjs'
import {
  ACTIVE_WORKBENCH_SELECTOR,
  ASSISTANT_MARKDOWN_LINK_SELECTOR,
  COMPOSER_SELECTOR,
  functionCall,
  getSingleElementMetrics,
  latestModelInputText,
  openNewChatWithE2EModel,
  requestContainsToolOutputForCall,
  responseCompleted,
  responseCreated,
  selectShellTool,
  sse,
  streamingEvents,
  textDeltaEvents,
  waitForRuntimePaneReadyToSend,
  waitForVisualizationBlob,
} from './streaming-text-fixture.mjs'

const PROMPT = 'WEWORK_INTERACTIVE_VISUALIZATION_PROTOCOL'
const TITLE = 'Interactive interest calculator'
const MAP_TITLE = 'Window message preview fixture'
const ADDITIONAL_VISUALIZATIONS = 5
const LOADED_FRAMES = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="codex-inline-visualization-frame"][src^="blob:"]`
const MAP_PREVIEW = '[data-testid="workspace-xmind-file-preview"]'
const CALL_ID = 'wework-interactive-visualization-write'
const SKILL_CALL_ID = 'wework-interactive-visualization-skill'
const FILE_WRITTEN = 'WEWORK_INTERACTIVE_VISUALIZATION_FILE_WRITTEN'
const CALCULATOR_FRAME = `[data-testid="codex-inline-visualization-frame"][title="${TITLE}"]`
const FRAME = `${ACTIVE_WORKBENCH_SELECTOR} ${CALCULATOR_FRAME}`
const CARD = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="codex-inline-visualization"]:has(${CALCULATOR_FRAME})`
const DIALOG = '[data-testid="codex-inline-visualization-dialog"]'
const HTML = `<section>
  <h2>${TITLE}</h2>
  <label for="principal">Principal</label>
  <input id="principal" type="number" value="100000">
  <label for="rate">Annual rate</label>
  <input id="rate" type="range" min="0" max="10" step="0.5" value="5.5">
  <output id="interest" aria-live="polite"></output>
  <span id="isolation"></span>
</section>
<script>
  const principal = document.querySelector('#principal')
  const rate = document.querySelector('#rate')
  const interest = document.querySelector('#interest')
  const calculate = () => {
    interest.textContent = (Number(principal.value) * Number(rate.value) / 100 * 7 / 365).toFixed(2)
  }
  principal.addEventListener('input', calculate)
  rate.addEventListener('input', calculate)
  try {
    parent.document.body
    document.querySelector('#isolation').textContent = 'parent-accessible'
  } catch {
    document.querySelector('#isolation').textContent = 'isolated'
  }
  calculate()
</script>`

async function detachVisualizationTab(control, uiTimeoutMs) {
  const main = { command: (...args) => control.commandForWindow('main', ...args) }
  const selectedTab =
    '[data-workspace-tab-content][aria-hidden="false"] [data-testid="desktop-views"] [role="tab"][aria-selected="true"]'
  const tabId = await main.command('getAttribute', selectedTab, { value: 'data-testid' })
  assert.ok(tabId?.startsWith('workspace-tab-select-'))
  const tab = `[data-testid="${tabId}"]`
  await main.command('contextMenu', selectedTab)
  const readyCount = control.readyCount
  await main.command('click', '[data-testid="workspace-tab-open-new-window"]')
  const ready = await withTimeout(
    control.awaitReadyAfter(readyCount),
    WORKBENCH_READY_TIMEOUT_MS,
    'The visualization workspace window did not connect'
  )
  assert.ok(ready.windowLabel.startsWith('workspace-'))
  const detached = {
    windowLabel: ready.windowLabel,
    command: (...args) => control.commandForWindow(ready.windowLabel, ...args),
  }
  await detached.command('waitFor', FRAME, { timeoutMs: uiTimeoutMs })
  await waitForVisualizationBlob(detached, FRAME, uiTimeoutMs)
  control.activateWindow('main')
  // Transferring the task can select the interactions tab in the source window.
  // Settings is owned by a task workbench, so establish that owner through the UI.
  await main.command('click', '[data-testid="workspace-tab-add"]')
  await main.command('click', '[data-testid="workspace-tab-add-task"]')
  await main.command('waitFor', COMPOSER_SELECTOR, { visible: true, timeoutMs: uiTimeoutMs })
  return { main, detached, tab }
}

export function createInteractiveVisualizationChecks({
  workspacePath,
  resultDir,
  uiTimeoutMs,
  captureScreenshot,
}) {
  const directory = join(workspacePath, 'outputs', 'visualizations', 'interactive-e2e')
  const file = join(directory, 'interest-calculator.html')
  const mapFile = join(directory, 'event-budget.xmind')
  const modelGates = createModelResponseGates()
  const additionalFrames = modelGates.pause()
  const visualization = title =>
    `visualize${JSON.stringify({ path: file, title, mode: 'wide' })}`
  const extraVisualizations = Array.from({ length: ADDITIONAL_VISUALIZATIONS }, (_, index) =>
    visualization(`Window message consumer ${index + 1}`)
  )
  let stage = 'initial'
  let skillPath

  async function frameAction(control, action, selector, value) {
    const origin = await control.command('getLocationOrigin', 'body')
    const url = await control.command('getAttribute', FRAME, { value: 'src' })
    const result = await fetchLocalRuntimeJson(
      control,
      `${origin}/wework/electron-host/v1/invoke`,
      {
        timeoutMs: uiTimeoutMs,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          capability: 'e2e.inlineVisualizationFrame',
          params: { url, action, selector, value, windowLabel: control.windowLabel ?? 'main' },
        }),
      }
    )
    assert.equal(result.ok, true, JSON.stringify(result.error))
    return result.result
  }

  async function waitForInterest(control, expected) {
    const deadline = Date.now() + uiTimeoutMs
    let actual
    do {
      actual = await frameAction(control, 'text', '#interest')
      if (actual === expected) return
      await new Promise(resolve => setTimeout(resolve, 100))
    } while (Date.now() < deadline)
    assert.equal(actual, expected, 'The calculator did not execute its input handler')
  }

  async function verifyExpandedCalculator(control) {
    const expand = `${CARD} [data-testid="codex-inline-visualization-expand"]`
    const expanded = `${DIALOG} ${CALCULATOR_FRAME}`
    const button = action => `${DIALOG} [data-testid="codex-inline-visualization-${action}"]`
    const zoom = button('zoom-reset')
    await control.command('scrollIntoViewAsUser', expand, { visible: true })
    const inline = await getSingleElementMetrics(control, FRAME, 'Inline calculator')
    await control.command('clickWhenEnabled', expand, { visible: true })
    await control.command('waitFor', expanded, { visible: true })
    const large = await getSingleElementMetrics(control, expanded, 'Expanded calculator')
    assert.ok(
      large.width > inline.width && large.height > inline.height,
      'The calculator did not expand'
    )
    await control.command('clickWhenEnabled', button('zoom-in'), { visible: true })
    await control.command('waitFor', zoom, { text: '110%', visible: true })
    const magnified = await getSingleElementMetrics(control, expanded, 'Magnified calculator')
    assert.ok(
      Math.abs(magnified.width / magnified.clientWidth - 1.1) < 0.01,
      'Zoom changed the label without magnifying the calculator'
    )
    await control.command('clickWhenEnabled', zoom, { visible: true })
    await control.command('waitFor', zoom, { text: '100%', visible: true })
    await control.command('clickWhenEnabled', button('close'), { visible: true })
    await control.command('waitFor', FRAME, { visible: true })
    assert.equal(await frameAction(control, 'value', '#principal'), '300000')
    await waitForInterest(control, '316.44')
  }

  async function verifyCalculatorBrowser(control) {
    const panel = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="workspace-browser-panel"]`
    const open = `${CARD} [data-testid="codex-inline-visualization-open-browser"]`
    const url = pathToFileURL(file).href
    await control.command('clickWhenEnabled', open, { visible: true })
    await control.command('waitFor', panel, { visible: true })
    const label = await control.command('getAttribute', panel, {
      value: 'data-embedded-browser-label',
      visible: true,
    })
    assert.ok(label, 'The right browser panel has no browser label')
    try {
      await waitForEmbeddedBrowserVisibility(
        control,
        label,
        true,
        uiTimeoutMs,
        'The calculator browser tab did not open'
      )
      const page = await waitForValue(
        async () =>
          JSON.parse(
            await control.command('getEmbeddedBrowserDocumentState', 'body', { value: label })
          ),
        state => state.href === url && state.readyState === 'complete',
        'The right browser did not load the calculator HTML file',
        uiTimeoutMs
      )
      assert.ok(
        page.bodyText.includes(TITLE) && page.bodyText.includes('105.48'),
        'The browser did not render the original interactive calculator'
      )
    } finally {
      await control.command(
        'clickWhenEnabled',
        '[role="tab"][aria-selected="true"][data-testid^="right-workspace-browser-tab-"] [data-testid$="-close-button"]',
        { visible: true }
      )
      await control.command('waitFor', `${panel}[data-embedded-browser-label="${label}"]`, {
        visible: false,
      })
    }
  }

  async function measureWindowMessageBudget(client, target) {
    const { result, exceptionDetails } = await client({
      action: 'command',
      target,
      method: 'Runtime.evaluate',
      params: {
        includeCommandLineAPI: true,
        returnByValue: true,
        awaitPromise: true,
        expression: `new Promise((resolve, reject) => {
          const nativeListeners = (getEventListeners(window).message ?? []).length
          const probe = crypto.randomUUID()
          const frames = document.querySelectorAll(${JSON.stringify(LOADED_FRAMES)}).length
          let polyfillPosts = 0
          const cleanup = () => {
            clearTimeout(deadline)
            window.removeEventListener('message', observe, true)
          }
          const observe = event => {
            if (event.source !== window || typeof event.data !== 'string') return
            if (event.data.startsWith('setImmediate$')) polyfillPosts++
            if (event.data !== probe) return
            cleanup()
            resolve({ nativeListeners, frames, polyfillPosts })
          }
          if (typeof window.setImmediate !== 'function') {
            reject(new Error('The file preview setImmediate transport was not installed'))
            return
          }
          const deadline = setTimeout(() => {
            cleanup()
            reject(new Error('The setImmediate task did not deliver an unrelated window message'))
          }, ${uiTimeoutMs})
          window.addEventListener('message', observe, true)
          window.setImmediate(() => window.postMessage(probe, location.origin))
        })`,
      },
    })
    assert.ok(
      !exceptionDetails,
      `The workbench could not dispatch the preview scheduling probe: ${exceptionDetails?.exception?.description ?? ''}`
    )
    return result.value
  }

  async function verifyWindowMessageBudget(control) {
    await control.command('clickElementWithText', ASSISTANT_MARKDOWN_LINK_SELECTOR, {
      text: MAP_TITLE,
      visible: true,
    })
    await control.command('waitFor', MAP_PREVIEW, {
      text: MAP_TITLE,
      visible: true,
      timeoutMs: uiTimeoutMs,
    })

    const client = await createDevtoolsClient(resultDir, uiTimeoutMs)
    const origin = await control.command('getLocationOrigin', 'body')
    const target = (await client({ action: 'targets' })).find(
      entry => entry.type === 'window' && entry.url.startsWith(origin + '/wework/app/')
    )?.id
    assert.ok(target, 'The workbench renderer is required for the window message budget')

    try {
      const single = await measureWindowMessageBudget(client, target)
      assert.equal(single.frames, 1, 'The comparison requires one mounted visualization first')
      additionalFrames.resolve()
      await waitForValue(
        () => control.command('getElementCount', LOADED_FRAMES),
        count => Number(count) === ADDITIONAL_VISUALIZATIONS + 1,
        'All window-message consumers must finish mounting',
        uiTimeoutMs
      )
      await waitForRuntimePaneReadyToSend(control, uiTimeoutMs)
      await control.command('waitFor', MAP_PREVIEW, { visible: true, timeoutMs: uiTimeoutMs })
      const multiple = await measureWindowMessageBudget(client, target)
      await writeDiagnosticFile(join(resultDir, 'window-message-budget.json'), { single, multiple })
      assert.equal(multiple.frames, ADDITIONAL_VISUALIZATIONS + 1)
      assert.equal(
        multiple.nativeListeners,
        single.nativeListeners,
        'Unrelated window-message listener count grew with mounted visualization consumers'
      )
      assert.deepEqual(
        [single.polyfillPosts, multiple.polyfillPosts],
        [0, 0],
        'setImmediate emitted scheduler traffic on the window message bus'
      )
    } finally {
      await client({ action: 'detach', target })
    }
  }

  return {
    async handleModelRequest(body, response, id) {
      if (
        !latestModelInputText(body).includes(PROMPT) &&
        !(
          ['awaiting-skill-output', 'awaiting-tool-output'].includes(stage) &&
          requestContainsToolOutputForCall(
            body,
            stage === 'awaiting-skill-output' ? SKILL_CALL_ID : CALL_ID
          )
        )
      )
        return false
      if (stage === 'initial') {
        const developerInstructions = (body.input ?? [])
          .filter(item => item?.role === 'developer')
          .flatMap(item => item.content ?? [])
          .map(content => content?.text ?? '')
          .join('\n')
        assert.ok(
          developerInstructions.includes('Wework host workflows:') &&
            developerInstructions.includes('relevant skill'),
          'The real model request did not receive progressive host skill routing'
        )
        assert.ok(
          JSON.stringify(body.input).includes('wework-runtime:visualize'),
          'The real model request did not advertise the visualization skill'
        )
        const encodedPath = Buffer.from(skillPath, 'utf8').toString('base64')
        const tool = selectShellTool(
          body,
          workspacePath,
          `node -e "const fs=require('node:fs');console.log(fs.readFileSync(Buffer.from(process.argv[1],'base64').toString('utf8'),'utf8'))" ${encodedPath}`,
          10_000
        )
        stage = 'awaiting-skill-output'
        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        response.end(
          sse([
            responseCreated(id),
            ...selectedToolCall(SKILL_CALL_ID, tool),
            responseCompleted(id),
          ])
        )
        return true
      }

      if (stage === 'awaiting-skill-output') {
        const instructions = toolOutputText(body, SKILL_CALL_ID)
        assert.ok(
          instructions?.includes('Wework inline visualizations:'),
          'The real skill read did not return the visualization capability instructions'
        )
        assert.ok(
          instructions.includes('visualize'),
          'The visualization instructions did not teach the supported content-reference protocol'
        )
        const tool = selectShellTool(
          body,
          workspacePath,
          createVisualizationFixtureWriteCommand({
            file,
            html: `${HTML}\n`,
            marker: FILE_WRITTEN,
          }),
          10_000
        )
        stage = 'awaiting-tool-output'
        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        response.end(
          sse([responseCreated(id), ...selectedToolCall(CALL_ID, tool), responseCompleted(id)])
        )
        return true
      }

      assert.equal(stage, 'awaiting-tool-output')
      assert.ok(
        requestContainsToolOutputForCall(body, CALL_ID),
        'The real shell tool did not return its visualization write result'
      )
      const output = body.input.find(
        item =>
          ['function_call_output', 'custom_tool_call_output'].includes(item?.type) &&
          item.call_id === CALL_ID
      )
      assert.ok(JSON.stringify(output.output).includes(FILE_WRITTEN))
      assert.equal(await readFile(file, 'utf8'), `${HTML}\n`)
      stage = 'complete'
      const initial = `[${MAP_TITLE}](<${mapFile}>)\n\n${visualization(TITLE)}\n\n`
      const tail = extraVisualizations.join('\n\n')
      const answer = streamingEvents(id, initial + tail)
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      response.write(sse([...answer.start, ...textDeltaEvents(answer.itemId, initial)]))
      await additionalFrames.promise
      const [textDone, itemDone] = answer.finish
      response.end(
        sse([
          ...textDeltaEvents(answer.itemId, tail, Array.from(initial).length),
          textDone,
          itemDone,
          responseCompleted(id, [itemDone.item]),
        ])
      )
      return true
    },

    async verify(control) {
      await openNewChatWithE2EModel(control, uiTimeoutMs)
      const catalog = await requestExecutor(
        control,
        'runtime.codex.app_server.request',
        { method: 'skills/list', params: { cwds: [workspacePath], forceReload: false } },
        uiTimeoutMs
      )
      const skills = catalog.data
        .flatMap(entry => entry.skills)
        .filter(skill => skill.name === 'wework-runtime:visualize' && skill.enabled)
      assert.equal(
        skills.length,
        1,
        'The native catalog must expose one enabled visualization skill'
      )
      skillPath = skills[0].path
      await mkdir(directory, { recursive: true })
      await createZipFixture(mapFile, {
        'content.json': JSON.stringify([{ rootTopic: { title: MAP_TITLE } }]),
      })
      await control.command('fill', COMPOSER_SELECTOR, { value: PROMPT })
      await control.command(
        'waitFor',
        `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="send-message-button"]`,
        {
          enabled: true,
          timeoutMs: uiTimeoutMs,
          visible: true,
        }
      )
      await control.command('press', COMPOSER_SELECTOR, { key: 'Enter' })
      try {
        await control.command('waitFor', FRAME, { timeoutMs: uiTimeoutMs })
        await waitForVisualizationBlob(control, FRAME, uiTimeoutMs)
        await verifyWindowMessageBudget(control)
      } finally {
        modelGates.cleanup()
      }
      // Settings hides the conversation and may unmount virtualized messages.
      // Keep the calculator visible in its real workspace window while changing
      // themes through the main window, so this measures a live palette update.
      const { main, detached, tab } = await detachVisualizationTab(control, uiTimeoutMs)
      await waitForInterest(detached, '105.48')
      assert.equal(await frameAction(detached, 'text', '#isolation'), 'isolated')
      await frameAction(detached, 'fill', '#principal', '200000')
      await waitForInterest(detached, '210.96')
      await frameAction(detached, 'fill', '#rate', '6.5')
      await waitForInterest(detached, '249.32')

      const originalSource = await detached.command('getAttribute', FRAME, { value: 'src' })
      for (const themeId of ['tokyo-night', 'matrix']) {
        await selectWorkbenchTheme(main, { themeId, timeoutMs: uiTimeoutMs })
        await detached.command('waitFor', `html[data-appearance-theme="${themeId}"]`)
        await detached.command('waitFor', FRAME, { timeoutMs: uiTimeoutMs })
        assert.equal(
          await detached.command('getAttribute', FRAME, { value: 'src' }),
          originalSource,
          'A named theme change reloaded the interactive visualization'
        )
        await waitForInterest(detached, '249.32')
        assert.equal(await frameAction(detached, 'value', '#principal'), '200000')
        assert.equal(await frameAction(detached, 'value', '#rate'), '6.5')
        const expected = themeId === 'tokyo-night' ? 'rgb(26 27 38)' : 'rgb(4 8 5)'
        const deadline = Date.now() + uiTimeoutMs
        let background
        do {
          const style = await frameAction(detached, 'attribute', 'html', 'style')
          background = style?.match(/--background:\s*([^;]+)/)?.[1]?.trim()
          if (background === expected) break
          await new Promise(resolve => setTimeout(resolve, 50))
        } while (Date.now() < deadline)
        assert.equal(background, expected, 'The live iframe did not receive the selected palette')
        await captureScreenshot(
          detached,
          `appearance-${themeId}-interactive-visualization.png`,
          'body'
        )
      }
      await selectWorkbenchTheme(main, { timeoutMs: uiTimeoutMs })
      await detached.command('contextMenu', tab)
      await detached.command('click', '[data-testid="workspace-tab-return-to-main"]')
      control.activateWindow('main')
      await main.command('waitFor', FRAME, { timeoutMs: uiTimeoutMs })

      const readyCount = control.readyCount
      await main.command('reloadMainWindow', 'body')
      await control.awaitReadyAfter(readyCount)
      await control.command('waitFor', FRAME, { timeoutMs: uiTimeoutMs })
      await waitForVisualizationBlob(control, FRAME, uiTimeoutMs)
      await waitForInterest(control, '105.48')
      assert.equal(await frameAction(control, 'text', '#isolation'), 'isolated')
      await frameAction(control, 'fill', '#principal', '300000')
      await waitForInterest(control, '316.44')
      await verifyExpandedCalculator(control)
      await verifyCalculatorBrowser(control)
      assert.equal(stage, 'complete')
    },
  }
}
