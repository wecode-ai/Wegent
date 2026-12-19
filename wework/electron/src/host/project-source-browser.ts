import { withTimeout } from './browser-operation-timeout.js'
import { loadBrowserRuntimeScript } from './browser-runtime-scripts.js'
import { getResource, readDom, type DomRequest } from './project-source-dom.js'
import { createSourcePage, PageError, type SourcePage } from './project-source-page.js'

type Params = Record<string, unknown>
interface Session {
  page: SourcePage
  interact: boolean
  timer: ReturnType<typeof setTimeout>
  busy: boolean
  lifetime: AbortController
}
const sessions = new Map<string, Session>()

function record(input: unknown): input is Params {
  return input !== null && typeof input === 'object' && !Array.isArray(input)
}
function string(value: unknown, allowEmpty = false) {
  if (typeof value !== 'string' || (!allowEmpty && !value.trim()) || value.length > 8192)
    throw new PageError('browserTarget')
  return value
}
function release(key: string) {
  const entry = sessions.get(key)
  if (!entry) return
  sessions.delete(key)
  clearTimeout(entry.timer)
  entry.lifetime.abort()
  entry.page.close()
}

async function script(name: 'inspect' | 'action' | 'wait', input: Params) {
  const template = await loadBrowserRuntimeScript('embedded_browser_' + name + '.js')
  const marker =
    name === 'inspect'
      ? '__WEWORK_INSPECT_OPTIONS__'
      : name === 'action'
        ? '__WEWORK_ACTION_INPUT__'
        : '__WEWORK_WAIT_INPUT__'
  return template
    .trimStart()
    .replace(/^;/, '')
    .replace(marker, () => JSON.stringify(input))
}

// Reduce the result inside Chromium. Do not forward the inspector's form values,
// file metadata, URLs, diagnostics or DOM references to the business program.
async function inspect(page: SourcePage) {
  const read = await script('inspect', { maxNodes: 400, maxTextChars: 24000, maxValueChars: 0 })
  return page.evaluate(
    '(() => { const snapshot = ' +
      read +
      '\n' +
      'return { value: { text: snapshot.textPreview, truncated: snapshot.truncated || snapshot.textPreview.length === 24000,' +
      ' controls: snapshot.nodes.filter(n => n.ref && n.inputType !== "password" && n.inputType !== "file")' +
      '.map(({ref, role, name}) => ({ref, role, name})) } } })()'
  )
}

async function act(page: SourcePage, action: string, step: Params) {
  const target = step.target
  const input = {
    action,
    ...(record(target) ? { ref: string(target.ref) } : { selector: string(target) }),
    text: action === 'click' ? undefined : string(step.text, true),
    deadlineEpochMs: Date.now() + 12000,
  }
  // Only the built-in browser action runtime can dispatch events. No approval,
  // expression, coordinates or action options can be provided by a program.
  const operation = await script('action', input)
  return page.evaluate(
    '(() => { const result = ' +
      operation +
      '\n' +
      'return result.ok ? {value: true} : {error: result.approval ? "browserBlocked" : "browserTarget"} })()'
  )
}

async function waitFor(page: SourcePage, step: Params) {
  const selectorVisible = step.selector === undefined ? undefined : string(step.selector)
  const textVisible = step.text === undefined ? undefined : string(step.text)
  const condition =
    selectorVisible || textVisible ? { selectorVisible, textVisible } : { domStable: true }
  const probe = await script('wait', { options: { condition, sinceLastAction: true } })
  // The built-in probe tracks DOM activity. Sampling in the renderer avoids
  // rearming a timer on every mutation or streaming full-page text over IPC.
  return page.evaluate('(' + waitForState.toString() + ')(() => ' + probe + ')')
}

function waitForState(probe: () => { ok: boolean; reason: string }) {
  return new Promise(resolve => {
    let delay = 40
    function check() {
      const state = probe()
      if (state.ok) return resolve({ value: true })
      if (state.reason === 'operation_failed') return resolve({ error: 'browserTarget' })
      window.setTimeout(check, delay)
      delay = Math.min(240, delay * 2)
    }
    check()
  })
}

function domInput(action: DomRequest['action'], step: Params): DomRequest {
  if (action === 'scroll') {
    if (typeof step.pixels !== 'number' || !Number.isFinite(step.pixels))
      throw new PageError('browserTarget')
    return {
      action,
      pixels: step.pixels,
      selector: step.selector === undefined ? '' : string(step.selector),
    }
  }
  const selector = string(step.selector)
  if (action !== 'queryAll' || step.children === undefined) return { action, selector }
  if (!Array.isArray(step.children) || step.children.length > 64) throw new PageError('limit')
  return { action, selector, children: step.children.map(value => string(value)) }
}

async function runStep({ page, interact }: Session, step: Params) {
  const { action } = step
  switch (action) {
    case 'response':
      return page.response()
    case 'goto':
      await page.open(string(step.url))
      return { value: true }
    case 'get':
      return page.evaluate(
        '(' + getResource.toString() + ')(' + JSON.stringify(page.resolve(string(step.url))) + ')'
      )
    case 'click':
    case 'fill':
    case 'select':
      if (!interact) throw new PageError('browserBlocked')
      return act(page, action, step)
    case 'waitFor':
      return waitFor(page, step)
    case 'inspect':
      return inspect(page)
    case 'text':
    case 'html':
    case 'queryAll':
    case 'scroll':
      return page.evaluate(
        '(' + readDom.toString() + ')(' + JSON.stringify(domInput(action, step)) + ')'
      )
    default:
      throw new PageError('browserBlocked')
  }
}

export async function projectPage(params: Params, principal: string) {
  const { handle, start, step } = params
  if (typeof handle !== 'string' || !/^[a-f0-9-]{36}$/.test(handle))
    return { error: 'browserBlocked' }
  const key = principal + ':' + handle
  if (params.close === true) {
    release(key)
    return { value: true }
  }
  if (!record(step)) return { error: 'browserTarget' }
  let entry = sessions.get(key)
  let phase = 'create'
  if (entry?.busy || (entry && start)) return { error: 'browserBlocked' }
  try {
    if (!entry) {
      if (!record(start)) return { error: 'browserBlocked' }
      const interact = start.access === 'interact'
      const page = createSourcePage(string(start.url), interact || start.access === 'site')
      entry = {
        page,
        interact,
        timer: setTimeout(() => release(key), 120000),
        busy: false,
        lifetime: new AbortController(),
      }
      sessions.set(key, entry)
    }
    entry.busy = true
    const current = entry
    const run = async () => {
      if (step.action === 'watch') {
        phase = 'subscribe'
        await current.page.watch(string(step.url))
      }
      if (start) {
        phase = 'navigation'
        await current.page.open()
      }
      phase =
        step.action === 'response' ? 'response' : step.action === 'waitFor' ? 'wait' : 'operation'
      return step.action === 'watch' ? { value: true } : runStep(current, step)
    }
    const result = await withTimeout(
      run(),
      15000,
      'Project browser deadline',
      current.lifetime.signal
    )
    if (!record(result) || (!('value' in result) && !result.error)) throw new PageError('browser')
    return result
  } catch (error) {
    if (sessions.get(key) === entry) release(key)
    if (error instanceof Error && error.message === 'Project browser deadline') {
      console.warn('[project-browser] deadline exceeded', { phase })
      if (phase === 'wait' || phase === 'response') return { error: 'browserTarget' }
    }
    return { error: error instanceof PageError ? error.code : 'browser' }
  } finally {
    if (entry) entry.busy = false
  }
}
