import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { customToolCall, toolOutputText } from './response-protocol.mjs'
import {
  ACTIVE_WORKBENCH_SELECTOR,
  ASSISTANT_CONTENT_SELECTOR,
  COMPOSER_SELECTOR,
  SCROLLER_SELECTOR,
  assistantMessage,
  latestModelInputText,
  openNewChatWithE2EModel,
  responseCompleted,
  responseCreated,
  sse,
  streamingEvents,
  textDeltaEvents,
  waitForProjectBranch,
  waitForRuntimePaneReadyToSend,
} from './streaming-text-fixture.mjs'

const execFileAsync = promisify(execFile)
const LONG_WORK_BAR_BRANCH = 'feature/composer-work-bar-single-line-overflow-regression'
const WORK_BAR_SELECTOR = `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="project-work-bar"]`
const WORK_BAR_TRACK_SELECTOR = `${WORK_BAR_SELECTOR} [data-testid="project-work-bar-track"]`
const WORK_BAR_CONTROL_IDS = [
  'project-work-button',
  'project-space-context-pill',
  'execution-mode-button',
  'project-branch-button',
]
const WORK_BAR_METRICS_SELECTOR = [
  WORK_BAR_SELECTOR,
  WORK_BAR_TRACK_SELECTOR,
  `${WORK_BAR_SELECTOR} [data-testid="workbench-harness-selector"]`,
  ...WORK_BAR_CONTROL_IDS.map(id => `${WORK_BAR_SELECTOR} [data-testid="${id}"]`),
].join(', ')

async function readWorkBarState(control) {
  // The bar moves during resize. Compare it with its controls in the same frame.
  const metrics = JSON.parse(
    await control.command('getElementMetrics', WORK_BAR_METRICS_SELECTOR, {
      value: JSON.stringify({ attributeNames: ['data-testid', 'data-horizontal-scroll-overflow'] }),
    })
  )
  const byId = new Map()
  for (const item of metrics) {
    const id = item.attributes['data-testid']
    if (!byId.has(id)) byId.set(id, item)
  }
  assert.ok(
    !byId.has('workbench-harness-selector'),
    'Executor selection belongs in the composer footer'
  )
  const bar = byId.get('project-work-bar')
  const track = byId.get('project-work-bar-track')
  assert.ok(bar, 'The composer work bar was not rendered')
  assert.ok(track, 'The composer work bar track was not rendered')
  const barStyle = property =>
    control.command('getComputedStyleValue', WORK_BAR_SELECTOR, { value: property })
  const trackStyle = property =>
    control.command('getComputedStyleValue', WORK_BAR_TRACK_SELECTOR, { value: property })
  return {
    bar,
    track,
    controls: WORK_BAR_CONTROL_IDS.map(id => byId.get(id)).filter(Boolean),
    viewportWidth: bar.viewportWidth,
    barMask: await barStyle('mask-image'),
    flexWrap: await trackStyle('flex-wrap'),
    overflowAttr: track.attributes['data-horizontal-scroll-overflow'],
    trackMask: await trackStyle('mask-image'),
  }
}

async function waitForWorkBarState(control, timeoutMs, predicate, description) {
  const deadline = Date.now() + timeoutMs
  let observed
  while (Date.now() < deadline) {
    observed = await readWorkBarState(control)
    if (predicate(observed)) return observed
    await new Promise(resolve => setTimeout(resolve, 100))
  }
  throw new Error(`${description}: ${JSON.stringify(observed)}`)
}

function workBarControls({ controls }) {
  assert.ok(
    controls.length >= 3,
    `Expected project, execution mode, and branch controls in the work bar: ${JSON.stringify(controls)}`
  )
  return controls
}

async function verifyResponsiveWorkBar(control, workspacePath, uiTimeoutMs) {
  const { stdout: branchOutput } = await execFileAsync('git', [
    '-C',
    workspacePath,
    'rev-parse',
    '--abbrev-ref',
    'HEAD',
  ])
  const originalBranch = branchOutput.trim()
  const branchButton = `${WORK_BAR_SELECTOR} [data-testid="project-branch-button"]`
  let createdLongBranch = false
  try {
    await waitForProjectBranch(control, uiTimeoutMs)
    await control.command('click', branchButton)
    await control.command('clickWhenEnabled', '[data-testid="project-open-new-branch-button"]', {
      timeoutMs: uiTimeoutMs,
    })
    await control.command('fill', '[data-testid="project-new-branch-input"]', {
      value: LONG_WORK_BAR_BRANCH,
    })
    await control.command('clickWhenEnabled', '[data-testid="project-confirm-new-branch-button"]', {
      timeoutMs: uiTimeoutMs,
    })
    createdLongBranch = true
    await control.command('waitFor', branchButton, {
      text: LONG_WORK_BAR_BRANCH,
      timeoutMs: uiTimeoutMs,
    })

    const wide = await waitForWorkBarState(
      control,
      uiTimeoutMs,
      state =>
        state.viewportWidth >= 1400 &&
        state.flexWrap === 'nowrap' &&
        state.barMask === 'none' &&
        state.track.scrollWidth <= state.track.clientWidth + 1,
      'A wide composer work bar must stay on a single unmasked row without horizontal overflow'
    )
    assert.ok(
      wide.bar.height <= 64,
      `The wide composer work bar wrapped beyond a single row: ${JSON.stringify(wide)}`
    )

    const wideControls = workBarControls(wide)
    const [wideBaseline] = wideControls
    for (const item of wideControls) {
      assert.ok(
        Math.abs(item.top - wideBaseline.top) <= 2 &&
          Math.abs(item.bottom - wideBaseline.bottom) <= 2 &&
          Math.abs(item.height - wideBaseline.height) <= 2,
        `Wide work bar controls did not stay aligned on one row: ${JSON.stringify({ wideBaseline, item })}`
      )
    }

    const [wideBranchLabel] = JSON.parse(
      await control.command('getElementMetrics', `${branchButton} span`)
    )
    assert.ok(
      wideBranchLabel && wideBranchLabel.scrollWidth > wideBranchLabel.clientWidth + 1,
      `The long branch label did not truncate in the wide work bar: ${JSON.stringify(wideBranchLabel)}`
    )

    await control.command('hover', branchButton)
    await control.command('waitFor', '[role="tooltip"]', {
      text: LONG_WORK_BAR_BRANCH,
      timeoutMs: uiTimeoutMs,
    })
    await control.command('pointerLeave', branchButton)

    await control.command('setMainWindowSize', 'body', {
      value: JSON.stringify({ width: 540, height: 900 }),
    })

    const narrow = await waitForWorkBarState(
      control,
      uiTimeoutMs,
      state =>
        state.viewportWidth <= 560 &&
        state.flexWrap === 'wrap' &&
        state.track.scrollWidth <= state.track.clientWidth + 1 &&
        state.overflowAttr === null &&
        state.trackMask === 'none' &&
        state.barMask === 'none',
      'A narrow work bar must wrap cleanly without horizontal clipping or fade masks'
    )

    const narrowControls = workBarControls(narrow)
    const [narrowBaseline] = narrowControls
    const rows = []
    for (const item of narrowControls) {
      assert.ok(
        item.left >= narrow.bar.left - 1 && item.right <= narrow.bar.right + 1,
        `A narrow work bar control clipped outside the visible bar: ${JSON.stringify({ bar: narrow.bar, item })}`
      )
      assert.ok(
        Math.abs(item.height - narrowBaseline.height) <= 2,
        `Wrapped work bar controls had mismatched heights: ${JSON.stringify({ narrowBaseline, item })}`
      )
      const row = rows.find(candidate => Math.abs(candidate.top - item.top) <= 2)
      if (row) {
        assert.ok(
          Math.abs(item.bottom - row.bottom) <= 2,
          `Controls on the same wrapped row were misaligned: ${JSON.stringify({ row, item })}`
        )
      } else {
        rows.push({ top: item.top, bottom: item.bottom })
      }
    }
    rows.sort((left, right) => left.top - right.top)
    for (let index = 1; index < rows.length; index++) {
      assert.ok(
        rows[index].top >= rows[index - 1].bottom - 1,
        `Wrapped work bar rows overlapped vertically: ${JSON.stringify(rows)}`
      )
    }

    const [narrowBranchLabel] = JSON.parse(
      await control.command('getElementMetrics', `${branchButton} span`)
    )
    assert.ok(
      narrowBranchLabel && narrowBranchLabel.scrollWidth > narrowBranchLabel.clientWidth + 1,
      `The long branch label did not truncate in the wrapped work bar: ${JSON.stringify(narrowBranchLabel)}`
    )

    await control.command('hover', branchButton)
    await control.command('waitFor', '[role="tooltip"]', {
      text: LONG_WORK_BAR_BRANCH,
      timeoutMs: uiTimeoutMs,
    })
    await control.command('pointerLeave', branchButton)
  } finally {
    await control.command('setMainWindowSize', 'body', {
      value: JSON.stringify({ width: 1440, height: 900 }),
    })
    await waitForWorkBarState(
      control,
      uiTimeoutMs,
      state => state.viewportWidth >= 1400,
      'The workbench window did not restore after verifying the responsive work bar'
    )
    if (createdLongBranch && originalBranch && originalBranch !== LONG_WORK_BAR_BRANCH) {
      await execFileAsync('git', ['-C', workspacePath, 'checkout', originalBranch])
      await execFileAsync('git', ['-C', workspacePath, 'branch', '-D', LONG_WORK_BAR_BRANCH])
    }
  }
}

const PROMPT = 'WEWORK_COMPOSER_LAYOUT_REGRESSION'
const CALL = 'composer-layout-write-file'
const READY = 'COMPOSER_LAYOUT_READY'
const DONE = 'COMPOSER_LAYOUT_DONE'
const FOLLOW_UP = 'COMPOSER_LAYOUT_FOLLOW_UP_DONE'
const FINAL = [
  '已修复代码，按选择的方式恢复启动：',
  '- 目标目录不存在时，创建目录。\n- 已有数据保持不变。\n- 工具完成后展示文件变更。',
  '消息和输入框应保持正确位置。'.repeat(22),
  DONE,
].join('\n\n')

export function createComposerLayoutChecks({ workspacePath, resultDir, uiTimeoutMs }) {
  let releaseFinal
  const final = new Promise(resolve => {
    releaseFinal = resolve
  })
  return {
    async handleModelRequest(body, response, id) {
      if (latestModelInputText(body).includes(`${PROMPT}_FOLLOW_UP`)) {
        const reply = assistantMessage(
          '按选择的方式恢复启动。\n\n- 没有目录时创建目录。\n- 原有数据保持不变。\n\n' + FOLLOW_UP,
          'final_answer'
        )
        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        response.end(sse([responseCreated(id), reply, responseCompleted(id, [reply.item])]))
        return true
      }
      if (toolOutputText(body, CALL) !== null) {
        await final
        const stream = streamingEvents(id, FINAL, 'final_answer')
        response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
        response.end(
          sse([...stream.start, ...textDeltaEvents(stream.itemId, FINAL), ...stream.finish])
        )
        return true
      }
      if (!latestModelInputText(body).includes(PROMPT)) return false
      assert.ok(
        body.tools.some(tool => tool.name === 'apply_patch'),
        'Codex must advertise apply_patch'
      )
      const patch =
        '*** Begin Patch\n*** Add File: composer-layout.ts\n+export const layout = true\n*** End Patch'
      response.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      response.end(
        sse([
          responseCreated(id),
          assistantMessage(READY + '\n\n' + '检查任务消息、代码变更和输入框布局。'.repeat(14)),
          customToolCall(CALL, 'apply_patch', patch),
          responseCompleted(id),
        ])
      )
      return true
    },
    async verify(control) {
      const previous = JSON.parse(
        await control.command('setMainWindowSize', 'body', {
          value: JSON.stringify({ width: 1440, height: 900 }),
        })
      )
      let sampling = false
      let expired = false
      let sample
      try {
        await openNewChatWithE2EModel(control, uiTimeoutMs)
        await verifyResponsiveWorkBar(control, workspacePath, uiTimeoutMs)
        await control.command('fill', COMPOSER_SELECTOR, { value: PROMPT })
        await control.command('press', COMPOSER_SELECTOR, { key: 'Enter' })
        await control.command('waitFor', ACTIVE_WORKBENCH_SELECTOR, { text: READY })
        await control.command('startElementMetricsSampling', SCROLLER_SELECTOR, {
          value: '30000',
          target: '[data-message-row], [data-testid="desktop-floating-composer-card"]',
        })
        sampling = true
        releaseFinal()
        await control.command('waitFor', ASSISTANT_CONTENT_SELECTOR, { text: DONE })
        await waitForRuntimePaneReadyToSend(control, uiTimeoutMs)
        assert.equal(
          await readFile(join(workspacePath, 'composer-layout.ts'), 'utf8'),
          'export const layout = true\n'
        )
        await control.command(
          'waitFor',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="file-changes-card"]`
        )
        await control.command(
          'click',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="review-file-changes-button"]`
        )
        await control.command(
          'waitFor',
          `${ACTIVE_WORKBENCH_SELECTOR} [data-testid="review-view-switcher-button"]`
        )
        await control.command('fill', COMPOSER_SELECTOR, {
          value: `${PROMPT}_FOLLOW_UP 逻辑不要太复杂，没有目录就创建目录。`,
        })
        await control.command('press', COMPOSER_SELECTOR, { key: 'Enter' })
        await control.command('waitFor', ASSISTANT_CONTENT_SELECTOR, { text: FOLLOW_UP })
        await waitForRuntimePaneReadyToSend(control, uiTimeoutMs)
      } finally {
        releaseFinal()
        if (sampling) {
          expired = JSON.parse(
            await control.command('getElementMetricsSample', SCROLLER_SELECTOR)
          ).done
          sample = JSON.parse(
            await control.command('stopElementMetricsSampling', SCROLLER_SELECTOR)
          )
          await writeFile(
            join(resultDir, 'composer-layout-frames.json'),
            JSON.stringify(sample, null, 2)
          )
        }
        await control.command('setMainWindowSize', 'body', { value: JSON.stringify(previous) })
      }
      assert.ok(sample?.frames.length >= 2, 'The layout transition must capture painted frames')
      assert.equal(expired, false, 'Layout sampling expired before the second turn completed')
      for (const frame of sample.frames) {
        const elements = frame.elements ?? []
        const composer = elements.at(-1)
        assert.ok(composer, 'The composer disappeared during message completion')
        const gap = frame.top + frame.height - composer.bottom
        assert.ok(
          gap >= -1 && gap <= 32,
          `The composer moved above the viewport bottom: ${JSON.stringify({ frame, gap })}`
        )
        const rows = elements.slice(0, -1).sort((left, right) => left.top - right.top)
        for (let index = 1; index < rows.length; index++) {
          assert.ok(
            rows[index].top >= rows[index - 1].bottom - 1,
            `Message rows overlap: ${JSON.stringify({ frame, index })}`
          )
        }
      }
    },
  }
}
