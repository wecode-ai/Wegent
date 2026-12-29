import { ipcRenderer } from 'electron'
import type { Login } from './shared/browser-passwords.js'

const excluded =
  /(?:one-time-code|new-password|otp|totp|passcode|verification|captcha|验证码|动态码|口令|token|secret|\bpin\b)/i
function usable(field: HTMLInputElement) {
  return (
    !field.disabled &&
    !field.readOnly &&
    field.checkVisibility({ checkOpacity: true, checkVisibilityCSS: true }) &&
    field.getClientRects().length > 0 &&
    !excluded.test(
      [
        field.autocomplete,
        field.name,
        field.id,
        field.placeholder,
        field.getAttribute('aria-label'),
      ].join(' ')
    )
  )
}
function fields(input: HTMLInputElement) {
  const form = input.form
  const scope = form ?? input.closest('[role=form]') ?? input.parentElement?.parentElement
  if (!scope || !usable(input)) return
  if (form) {
    try {
      if (
        new URL(form.action || location.href, location.href).origin !== location.origin ||
        form.method !== 'post' ||
        Array.from(form.elements).some(
          control =>
            (control instanceof HTMLButtonElement || control instanceof HTMLInputElement) &&
            ((control.hasAttribute('formaction') &&
              new URL(control.formAction).origin !== location.origin) ||
              (control.hasAttribute('formmethod') && control.formMethod !== 'post'))
        )
      )
        return
    } catch {
      return
    }
  }
  const passwords = scope.querySelectorAll<HTMLInputElement>('input[type=password]')
  const password = passwords[0]
  if (passwords.length !== 1 || password.form !== form || !usable(password)) return
  const candidates = Array.from(scope.querySelectorAll<HTMLInputElement>('input')).filter(
    field =>
      field.form === form &&
      ['email', 'text', 'tel'].includes(field.type) &&
      usable(field) &&
      !!(field.compareDocumentPosition(password) & Node.DOCUMENT_POSITION_FOLLOWING)
  )
  const username = candidates.find(field => field.autocomplete === 'username') ?? candidates.at(-1)
  if (!username || (input !== username && input !== password)) return
  return { username, password, form, scope }
}

function setValue(field: HTMLInputElement, value: string) {
  field.value = value
  field.dispatchEvent(new Event('input', { bubbles: true }))
  field.dispatchEvent(new Event('change', { bubbles: true }))
}

// A visibility toggle can replace the input. Track its document identity and
// anonymous position without keeping the value or retaining detached nodes.
export function createPasswordFieldGuard() {
  const nodes = new WeakSet<HTMLInputElement>()
  const ids = new Set<string>()
  const names = new WeakMap<Element, Set<string>>()
  const positions = new WeakSet<Element>()
  return {
    remember(field: HTMLInputElement) {
      nodes.add(field)
      if (field.id) ids.add(field.id)
      const scope = field.form ?? field.parentElement
      if (scope && field.name) {
        const keys = names.get(scope) ?? new Set<string>()
        keys.add(field.name)
        names.set(scope, keys)
      }
      if (!field.id && !field.name && field.parentElement)
        positions.add(field.previousElementSibling ?? field.parentElement)
    },
    isPopulated(field: HTMLInputElement) {
      if (!field.value) return false
      const scope = field.form ?? field.parentElement
      return (
        nodes.has(field) ||
        ids.has(field.id) ||
        !!(scope && names.get(scope)?.has(field.name)) ||
        !!(
          field.parentElement && positions.has(field.previousElementSibling ?? field.parentElement)
        ) ||
        field.type === 'password' ||
        /password|one-time-code/i.test(field.autocomplete) ||
        /password|passwd|otp/i.test(field.name)
      )
    },
  }
}

// This module runs only in the sandboxed top-frame preload. No API is exposed to page scripts.
export function installBrowserPasswords() {
  if (!['https:', 'http:'].includes(location.protocol)) return
  const documentKey = crypto.getRandomValues(new Uint32Array(4)).join('-')
  const send = (kind: string, data: Record<string, unknown> = {}) =>
    ipcRenderer.send('browser-password:guest', { kind, documentKey, ...data })
  const sensitive = createPasswordFieldGuard()
  ipcRenderer.on('browser-password:check', (_, nonce: string) => {
    const populated = Array.from(document.querySelectorAll('input')).some(sensitive.isPopulated)
    ipcRenderer.send('browser-password:checked:' + nonce, !populated)
  })
  let active: ReturnType<typeof fields>
  let selection = 0
  let hidden = false
  const hide = () => {
    if (hidden) return
    hidden = true
    send('hide')
  }
  let edited = false
  let submitted = false
  let enabled = false
  let save = false
  let observer: MutationObserver | undefined
  let frame = 0
  let expiry: ReturnType<typeof setTimeout> | undefined
  const stop = () => {
    cancelAnimationFrame(frame)
    frame = 0
    observer?.disconnect()
    observer = undefined
    clearTimeout(expiry)
  }
  const reset = () => {
    stop()
    enabled = save = edited = submitted = false
    active = undefined
    selection++
  }
  window.addEventListener('pagehide', reset)
  const select = (input: HTMLInputElement) => {
    const next = fields(input)
    if (!next) return
    if (active?.password !== next.password) reset()
    active = next
    hidden = false
    sensitive.remember(next.password)
    const rect = input.getBoundingClientRect()
    send('select', {
      selection: ++selection,
      anchor: {
        x: rect.left / innerWidth,
        y: rect.bottom / innerHeight,
        width: rect.width / innerWidth,
        height: rect.height / innerHeight,
      },
    })
  }
  window.addEventListener(
    'pointerdown',
    event => {
      if (!event.isTrusted) return
      const target = event.target
      if (
        target instanceof HTMLInputElement &&
        ['text', 'email', 'tel', 'password'].includes(target.type)
      )
        select(target)
      else if (active && !submitted) hide()
    },
    true
  )
  window.addEventListener(
    'focusin',
    event => {
      if (
        event.isTrusted &&
        event.target instanceof HTMLInputElement &&
        event.target.type === 'password' &&
        active?.password !== event.target &&
        navigator.userActivation.isActive
      )
        select(event.target)
    },
    true
  )
  window.addEventListener(
    'keydown',
    event => {
      if (!event.isTrusted || !(event.target instanceof HTMLInputElement)) return
      if (event.key === 'Enter' && active && !active.form) submit()
    },
    true
  )
  window.addEventListener(
    'input',
    event => {
      if (!event.isTrusted || !(event.target instanceof HTMLInputElement)) return
      if (event.target.type === 'password') sensitive.remember(event.target)
      if (
        event.target.type === 'password' &&
        active?.password !== event.target &&
        (event.target.value.length <= 1 || (event as InputEvent).inputType === 'insertFromPaste')
      )
        select(event.target)
      if (event.target === active?.username && submitted) {
        submitted = false
        hide()
      }
      if (event.target === active?.password) {
        hide()
        edited = true
        submitted = false
      }
    },
    true
  )
  function submit() {
    if (!enabled || !save || !active || !edited || submitted) return
    const { username, password } = active
    if (!username.value.trim() || !password.value || fields(password)?.username !== username) return
    submitted = true
    hidden = false
    send('submit', { username: username.value, password: password.value })
    observe()
  }
  window.addEventListener(
    'submit',
    event => {
      if (event.isTrusted && active?.form === event.target) submit()
    },
    true
  )
  window.addEventListener(
    'click',
    event => {
      if (!event.isTrusted || !active || !(event.target instanceof Element)) return
      const button = event.target.closest('button,[role=button],input[type=submit]')
      if (
        button &&
        active.scope.contains(button) &&
        (!active.form || button.getAttribute('type') === 'button') &&
        /sign in|log in|login|登录|登入/i.test(
          button.textContent || button.getAttribute('value') || ''
        )
      )
        submit()
    },
    true
  )

  function observe() {
    stop()
    const logout =
      'a[href*="logout" i],a[href*="signout" i],form[action*="logout" i],[data-testid*="logout" i]'
    let link = document.querySelector(logout)
    function check() {
      frame = 0
      if (
        document.querySelector('input[type=password]') &&
        (document.querySelector('.login-error,.error-message,[role=alert]:not(:empty)') ||
          /loginerror|login_error/i.test(location.pathname))
      ) {
        stop()
        send('failure')
        return true
      }
      if (
        !link?.isConnected ||
        document.querySelector(
          'input[type=password],input[autocomplete=one-time-code],[role=alert],.login-error,.error-message'
        )
      )
        return false
      stop()
      send('success')
      return true
    }
    if (check()) return
    observer = new MutationObserver(records => {
      for (const record of records) {
        if (!link?.isConnected) {
          for (const node of Array.from(record.addedNodes)) {
            if (
              node instanceof Element &&
              node.matches('.login-error,.error-message,[role=alert]') &&
              !frame
            )
              frame = requestAnimationFrame(check)
            if (!(node instanceof Element)) continue
            link = node.matches(logout) ? node : node.querySelector(logout)
            if (link) break
          }
        }
        if (!link?.isConnected || frame) continue
        if (
          (record.addedNodes.length &&
            Array.from(record.addedNodes).some(node => node === link || node.contains(link))) ||
          Array.from(record.removedNodes).some(
            node =>
              node instanceof Element &&
              (node.matches('input,[role=alert]') || node.querySelector('input,[role=alert]'))
          )
        )
          frame = requestAnimationFrame(check)
      }
    })
    observer.observe(document, { subtree: true, childList: true })
    expiry = setTimeout(stop, 15000)
  }
  ipcRenderer.on(
    'browser-password:command',
    (
      _,
      message: {
        kind: string
        documentKey?: string
        selection?: number
        origin: string
        save?: boolean
        login?: Login
      }
    ) => {
      if (message.kind === 'reset') {
        reset()
        return
      }
      if (message.origin !== location.origin) return
      if (message.kind === 'observe') {
        observe()
        return
      }
      if (message.documentKey !== documentKey || message.selection !== selection || !active) {
        if (message.kind === 'fill') send('invalid')
        return
      }
      if (message.kind === 'enable') {
        enabled = true
        save = !!message.save
        return
      }
      if (message.kind !== 'fill' || !message.login || !enabled) return
      const { username, password } = active
      const valid = () =>
        document.visibilityState === 'visible' &&
        password.isConnected &&
        username.isConnected &&
        password.type === 'password' &&
        password.form === active?.form &&
        fields(password)?.username === username
      if (!valid()) {
        send('invalid')
        return
      }
      setValue(username, message.login.username)
      if (!valid()) {
        send('invalid')
        return
      }
      setValue(password, message.login.password)
      edited = true
      submitted = false
      hidden = true
      send('filled')
    }
  )
}
