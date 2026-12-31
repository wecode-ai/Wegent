import assert from 'node:assert/strict'
import {
  activateLinuxMainWindow,
  moveLinuxWindowPointer,
} from '../modules/native-download-dialogs.mjs'
import { withProjectRenderer } from '../modules/project-create-test-utils.mjs'
import { DEFAULT_STEP_TIMEOUT_MS } from '../modules/shared.mjs'
import { waitForValue } from '../modules/wait.mjs'

const path = '/embedded-browser-passwords'
const username = 'fixture-user'
const password = 'fixture-value'
const timeout = 5000

export async function handlePasswordFixture(request, response, url) {
  if (url.pathname !== path) return false
  if (request.method === 'POST') {
    let body = ''
    for await (const chunk of request) body += chunk
    const form = new URLSearchParams(body)
    const valid = form.get('name') === username && form.get('password') === password
    response.writeHead(303, { location: path + (valid ? '?success' : '?error') })
    response.end()
    return true
  }
  response.writeHead(200, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
  })
  response.end(
    url.searchParams.has('success')
      ? '<!doctype html><a href="?logout" id="logout">Sign out</a>'
      : `<!doctype html><form method="post" action="${path}">
       <input name="name" autocomplete="username" id="name">
       <input name="password" type="password" autocomplete="current-password" id="password">
       <button id="submit">Sign in</button></form>
       ${url.searchParams.has('error') ? '<p role="alert">Failed</p>' : ''}`
  )
  return true
}

export async function verifyBrowserPasswords({ control, bridgeCall, resume }) {
  const url = control.url + path
  assert.equal((await bridgeCall({ action: 'open', url, timeoutMs: 8000 })).ok, true)
  assert.equal(
    (
      await bridgeCall({
        action: 'waitFor',
        options: { condition: { selectorVisible: '#password' } },
        timeoutMs: timeout,
      })
    ).ok,
    true
  )
  const linuxWindow = process.platform === 'linux' ? await activateLinuxMainWindow(control) : null
  await withProjectRenderer(async (client, host) => {
    const target = (await client({ action: 'targets' })).find(item => item.url === url)?.id
    assert.ok(target, 'Expected the sign-in webview')
    const send = (target, method, params) => client({ action: 'command', target, method, params })
    const read = async (target, expression) => {
      const reply = await send(target, 'Runtime.evaluate', { expression, returnByValue: true })
      assert.ok(!reply.exceptionDetails, 'Could not inspect the synthetic sign-in fixture')
      return reply.result.value
    }
    const wait = (target, expression, reason, timeoutMs = timeout) =>
      waitForValue(() => read(target, expression), Boolean, reason, timeoutMs)
    const click = async (target, selector, timeoutMs = timeout) => {
      let previous
      // Chromium can discard native input between navigation and the first
      // contentful paint, even when layout already resolves the hit target.
      const point = await waitForValue(
        () =>
          read(
            target,
            `(() => {
        if (${target !== host} && !performance.getEntriesByName('first-contentful-paint', 'paint').length)
          return {unpainted:true}
        const el = document.querySelector(${JSON.stringify(selector)})
        if (!el) return {
          missing: true,
          key: !!document.querySelector('[data-testid="browser-password-key"]'),
          anchor: !!document.querySelector('[data-testid="browser-password-field-anchor"]'),
          alert: !!document.querySelector('[data-testid="browser-password-prompt"] [role="alert"]'),
          handoff: !!document.querySelector('[data-testid="workspace-browser-handoff-cancel"]')
        }
        if (el.disabled) return {disabled:true}
        if (!el.checkVisibility({checkOpacity:true})) return {hidden:true}
        const rect = el.getBoundingClientRect()
        const x = rect.left + rect.width / 2, y = rect.top + rect.height / 2
        return el.contains(document.elementFromPoint(x,y)) ? {x,y} : {covered:true}
      })()`
          ),
        value => {
          if (value?.unpainted && !previous)
            console.info(
              '[browser-passwords] Waiting for first contentful paint before ' + selector
            )
          const stable =
            Number.isFinite(value?.x) &&
            Number.isFinite(value?.y) &&
            (target !== host || (previous?.x === value.x && previous.y === value.y))
          previous = value
          return stable
        },
        'Cannot click ' + selector,
        timeoutMs
      )
      // Host popovers overlap the guest. Use the compositor's hit testing on X11.
      if (target === host && linuxWindow) return moveLinuxWindowPointer(linuxWindow, point, 1)
      for (const type of ['mousePressed', 'mouseReleased'])
        await send(target, 'Input.dispatchMouseEvent', {
          type,
          ...point,
          button: 'left',
          clickCount: 1,
        })
    }
    const focusField = async id => {
      const deadline = Date.now() + DEFAULT_STEP_TIMEOUT_MS
      await click(target, '#' + id, DEFAULT_STEP_TIMEOUT_MS)
      await wait(
        target,
        `document.activeElement.id === "${id}"`,
        'Missing focus on ' + id,
        deadline - Date.now()
      )
    }
    const submit = async () => {
      await click(target, '#submit')
      await waitForValue(
        async () =>
          (await client({ action: 'targets' })).some(
            item => item.id === target && item.url === url + '?success'
          ),
        Boolean,
        'Fixture did not accept the submitted login',
        timeout
      )
      await wait(
        target,
        '!!document.querySelector("#logout") && document.readyState === "complete"',
        'Signed-in page did not load'
      )
    }
    try {
      for (const [id, text] of [
        ['name', username],
        ['password', password],
      ]) {
        await focusField(id)
        await send(target, 'Input.insertText', { text })
      }
      await submit()
      await click(host, '[data-testid="browser-password-save"]')
      await waitForValue(
        () =>
          read(
            host,
            `({
          key: !!document.querySelector('[data-testid="browser-password-key"]'),
          save: !!document.querySelector('[data-testid="browser-password-save"]'),
          busy: !!document.querySelector('[data-testid="browser-password-save"]:disabled'),
          alert: !!document.querySelector('[data-testid="browser-password-prompt"] [role="alert"]')
        })`
          ),
        state => !state.key && !state.save,
        'Save did not close',
        timeout
      )
      await click(target, '#logout')
      await waitForValue(
        async () =>
          (await client({ action: 'targets' })).some(
            item => item.id === target && item.url === url + '?logout'
          ),
        Boolean,
        'Sign-out did not return to the form',
        timeout
      )
      await focusField('name')
      const account = '[data-testid^="browser-password-fill-"]'
      await click(host, account)
      await wait(
        host,
        `document.querySelector('${account}')?.textContent.includes('••••••') === false`,
        'Missing HTTP confirmation'
      )
      assert.equal(
        await read(
          target,
          '!document.querySelector("#password").value && !document.querySelector("#name").value'
        ),
        true
      )
      await click(host, account)
      await wait(
        target,
        `document.querySelector("#name")?.value === "${username}" &&
        document.querySelector("#password")?.value === "${password}"`,
        'The selected login did not fill both fields'
      )
      await click(host, resume)
      await wait(
        host,
        '!!document.querySelector(\'[data-testid="browser-password-prompt"] [role="alert"]\')',
        'Expected private step to block AI'
      )
      const blocked = await bridgeCall({ action: 'inspect' })
      assert.equal(blocked.ok, false)
      assert.equal(blocked.handoff, 'waiting')
      await submit()
      // The signed-in document is clear. Only an opaque-origin child now
      // contains a revealed field, visible to screenshots but not parent JS.
      await read(
        target,
        `(() => {
        const frame = document.createElement('iframe')
        frame.id = 'private-frame'
        frame.setAttribute('sandbox', 'allow-scripts')
        window.addEventListener('message', event => {
          if (event.source === frame.contentWindow && event.origin === 'null')
            frame.dataset.state = event.data
        })
        frame.srcdoc = '<input name="entry" type="password" style="position:fixed;inset:0;width:100%;height:100%">' +
          '<script>const field = document.querySelector("input");' +
          'field.onfocus = () => parent.postMessage("focused", "*");' +
          'field.oninput = () => { field.type = "text"; if (field.value) parent.postMessage("revealed", "*") };' +
          'window.onmessage = ({data}) => {' +
          'if (data === "focus") field.focus();' +
          'if (data === "clear") { field.value = ""; parent.postMessage("cleared", "*") } };' +
          'parent.postMessage("ready", "*")</script>'
        document.body.append(frame)
      })()`
      )
      const frameState = state =>
        wait(
          target,
          `document.querySelector('#private-frame')?.dataset.state === "${state}"`,
          'Expected private frame to be ' + state
        )
      await frameState('ready')
      assert.equal(
        await read(target, 'document.querySelector("#private-frame").contentDocument === null'),
        true
      )
      await click(target, '#private-frame')
      // The outer target's hit test stops at the out-of-process iframe on
      // Linux. Let the child focus its input before sending trusted text.
      await read(
        target,
        'document.querySelector("#private-frame").contentWindow.postMessage("focus", "*")'
      )
      await frameState('focused')
      await send(target, 'Input.insertText', { text: password })
      await frameState('revealed')
      const alert =
        'document.querySelector(\'[data-testid="browser-password-prompt"] [role="alert"]\')'
      await wait(host, '!' + alert, 'Previous block did not close after sign-in')
      await click(host, resume)
      await wait(host, '!!' + alert, 'A revealed cross-origin password must block AI')
      assert.equal((await bridgeCall({ action: 'inspect' })).handoff, 'waiting')
      await read(
        target,
        'document.querySelector("#private-frame").contentWindow.postMessage("clear", "*")'
      )
      await frameState('cleared')
      await read(
        target,
        `(() => {
        const container = document.createElement('div')
        container.id = 'closed-login'
        const field = document.createElement('input')
        field.type = 'password'
        field.value = 'fixture-only'
        container.attachShadow({ mode: 'closed' }).append(field)
        document.body.append(container)
      })()`
      )
      // The previous alert may still be visible. Observe a fresh verdict.
      await read(
        host,
        `(() => {
        window.closedLoginBlocked = false
        const stop = window.weworkBrowserPasswords.subscribe(event => {
          if (event.blocked) {
            window.closedLoginBlocked = true
            stop()
          }
        })
      })()`
      )
      await click(host, resume)
      await wait(host, 'window.closedLoginBlocked', 'A closed shadow password must block AI')
      assert.equal((await bridgeCall({ action: 'inspect' })).handoff, 'waiting')
      await read(target, 'document.querySelector("#closed-login").remove()')
      await click(host, resume)
      await wait(
        host,
        `!document.querySelector('${resume}')`,
        'Could not return control after login'
      )
      const resumed = await bridgeCall({ action: 'inspect' })
      assert.equal(resumed.kind, 'browser.inspect')
      assert.ok(
        resumed.nodes.some(node => node.role === 'link' && node.name === 'Sign out'),
        'AI must be able to inspect the signed-in page after handoff'
      )
    } finally {
      await client({ action: 'detach', target })
    }
  })
}
