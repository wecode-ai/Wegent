import assert from 'node:assert/strict'
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createDevtoolsClient } from '../../../scripts/ai-verify-devtools.mjs'
import { getSingleElementMetrics } from './conversation-layout.mjs'
import { waitForValue } from './workspace-agent-setup.mjs'
import { DEFAULT_STEP_TIMEOUT_MS, resultDir } from './shared.mjs'

const readMetrics = (control, selector) => getSingleElementMetrics(control, selector, selector)

export async function waitForProjectCreateViewport(control, width = 1024, height = 768) {
  return waitForValue(
    () => readMetrics(control, 'body'),
    metrics => metrics?.viewportWidth === width && metrics.viewportHeight === height,
    `Project creation viewport did not resize to ${width}x${height}`,
    DEFAULT_STEP_TIMEOUT_MS
  )
}

export async function assertProjectCreateActionHit(control, selector) {
  await control.command('waitFor', selector, { visible: true })
  const metrics = await readMetrics(control, selector)
  if (!metrics?.hitTestVisible)
    await saveProjectCreateFocusEvidence('project-create-hit-failure', selector)
  assert.ok(
    metrics?.hitTestVisible,
    `Project creation action is covered: ${selector}; metrics=${JSON.stringify(metrics)}`
  )
  assert.ok(metrics.top >= 0 && metrics.bottom <= metrics.viewportHeight)
  assert.ok(metrics.left >= 0 && metrics.right <= metrics.viewportWidth)
}

export async function saveProjectCreateFocusEvidence(name, selector) {
  try {
    await collectProjectCreateFocusEvidence(name, selector)
  } catch (error) {
    console.error('Unable to capture project creation failure evidence', error)
  }
}

async function collectProjectCreateFocusEvidence(name, selector) {
  return withProjectRenderer(async (client, target) => {
    const evidence = await client({
      action: 'command',
      target,
      method: 'Runtime.evaluate',
      params: {
        returnByValue: true,
        expression: `(() => {
        const describe = element => {
          if (!(element instanceof HTMLElement)) return null
          const style = getComputedStyle(element)
          return { tag: element.tagName, testId: element.dataset.testid, className: element.className,
            tabIndex: element.tabIndex, tabIndexAttribute: element.getAttribute('tabindex'),
            contentEditable: element.contentEditable, disabled: element.matches(':disabled'),
            hidden: Boolean(element.closest('[hidden],[inert],[aria-hidden="true"]')),
            display: style.display, visibility: style.visibility, position: style.position,
            zIndex: style.zIndex, transform: style.transform, opacity: style.opacity,
            isolation: style.isolation, contain: style.contain, filter: style.filter }
        }
        const ancestry = element => { const chain = []; while(element) { chain.push(describe(element)); element = element.parentElement } return chain }
        const scope = document.querySelector(${JSON.stringify(selector)})
        const rect = scope?.getBoundingClientRect()
        return { active: ancestry(document.activeElement), scope: ancestry(scope),
          hit: rect ? ancestry(document.elementFromPoint((rect.left + rect.right) / 2, (rect.top + rect.bottom) / 2)) : null,
          controls: scope ? Array.from(scope.querySelectorAll('input,button,select,textarea,[contenteditable]')).map(describe) : [] }
      })()`,
      },
    })
    await writeFile(
      join(resultDir, `${name}.json`),
      JSON.stringify(evidence.result?.value, null, 2)
    )
  })
}

export async function withProjectRenderer(inspect, windowLabel) {
  const client = await createDevtoolsClient(resultDir, DEFAULT_STEP_TIMEOUT_MS)
  const windows = (await client({ action: 'targets' })).filter(
    entry =>
      entry.type === 'window' &&
      entry.url.includes('/wework/app/') &&
      !entry.url.includes('startup-splash')
  )
  for (const { id: target } of windows) {
    try {
      if (windowLabel) {
        const { result } = await client({
          action: 'command',
          target,
          method: 'Runtime.evaluate',
          params: {
            expression: 'window.__WEWORK_RUNTIME_CONFIG__?.desktopWindowLabel',
            returnByValue: true,
          },
        })
        console.info('[desktop-e2e] renderer target', { target, windowLabel: result.value })
        if (result.value !== windowLabel) continue
      }
      return await inspect(client, target)
    } finally {
      await client({ action: 'detach', target })
    }
  }
  assert.fail('No isolated project renderer for ' + (windowLabel ?? 'the active window'))
}

/** The dialog interprets a pointer press and release, so drive both in Electron. */
export async function clickDrawerWithNativeMouse(
  backdropSelector,
  panelSelector,
  { inside = false } = {}
) {
  await withProjectRenderer(async (client, target) => {
    const command = (method, params) => client({ action: 'command', target, method, params })
    const { result } = await command('Runtime.evaluate', {
      returnByValue: true,
      expression: `(() => {
        const backdrop = document.querySelector(${JSON.stringify(backdropSelector)})
        const panel = document.querySelector(${JSON.stringify(panelSelector)})
        const bounds = backdrop.getBoundingClientRect()
        const width = panel.getBoundingClientRect().left - bounds.left
        const inside = ${inside}
        const x = Math.floor(inside ? panel.getBoundingClientRect().left + 4 : bounds.left + width / 2)
        const y = Math.floor(inside ? bounds.top + 4 : bounds.top + bounds.height / 2)
        const target = document.elementFromPoint(x, y)
        return { x, y, hit: inside ? panel.contains(target) : width > 0 && target === backdrop }
      })()`,
    })
    const { x, y, hit } = result?.value ?? {}
    assert.ok(hit, inside ? 'Expected the drawer surface' : 'Expected the drawer backdrop')
    for (const type of ['mousePressed', 'mouseReleased'])
      await command('Input.dispatchMouseEvent', { type, x, y, button: 'left', clickCount: 1 })
  })
}
