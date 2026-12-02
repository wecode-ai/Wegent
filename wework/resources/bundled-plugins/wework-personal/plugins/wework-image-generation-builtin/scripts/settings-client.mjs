import { HTTP_ERRORS, FIELDS, REASONS } from './settings-errors.mjs'

export function settingsErrorResponse(code, field, reason) {
  const safeCode = Object.hasOwn(HTTP_ERRORS, code) ? code : 'settings_error'
  const safeField = Object.hasOwn(FIELDS, field) ? field : null
  const safeReason = Object.hasOwn(REASONS, reason) ? reason : null
  return {
    error:
      (safeField ? FIELDS[safeField] + '：' : '') +
      (safeReason ? REASONS[safeReason] : HTTP_ERRORS[safeCode]),
    code: safeCode,
    ...(safeField ? { field: safeField } : {}),
    ...(safeReason ? { reason: safeReason } : {}),
  }
}

class SettingsPageError extends Error {
  constructor(details) {
    const safe = settingsErrorResponse(details.code, details.field, details.reason)
    super(safe.error)
    this.field = safe.field
  }
}

export function initializeSettingsPage(browser) {
  const { document, location, history } = browser
  const expiresAt = Number(document.documentElement.dataset.expiresAt)
  const token = location.hash.slice(1)
  history.replaceState(null, '', '/')
  const field = id => document.getElementById(id)
  let config
  let previousId = null
  let dirty = false
  let busy = false
  const editedFields = new Set()
  function message(text, error = false) {
    field('message').textContent = text
    field('message').className = error ? 'error' : ''
  }

  const fieldIds = {
    base_url: 'base',
    api_key: 'key',
    header_env: 'header-env',
    default_provider: 'default',
    previous_id: 'profiles',
  }
  function clearFieldError(input) {
    input.removeAttribute('aria-invalid')
    const descriptions = (input.getAttribute('aria-describedby') || '')
      .split(' ')
      .filter(id => id && id !== 'message')
    if (descriptions.length) input.setAttribute('aria-describedby', descriptions.join(' '))
    else input.removeAttribute('aria-describedby')
  }
  function clearErrors() {
    document.querySelectorAll('[aria-invalid="true"]').forEach(clearFieldError)
  }
  function showError(error, prefix) {
    const safe =
      error instanceof SettingsPageError ? error : new SettingsPageError({ code: 'settings_error' })
    message(prefix + '：' + safe.message, true)
    let input = safe.field && field(fieldIds[safe.field] || safe.field)
    if (!input) return
    if (input.closest('[hidden]')) input = field('auth')
    const disclosure = input.closest('details')
    if (disclosure) disclosure.open = true
    input.setAttribute('aria-invalid', 'true')
    const descriptions = input.getAttribute('aria-describedby') || ''
    input.setAttribute('aria-describedby', (descriptions + ' message').trim())
    input.focus()
  }
  function parseField(id) {
    let value
    const key = id === 'header-env' ? 'header_env' : id
    try {
      value = JSON.parse(field(id).value)
    } catch {
      throw new SettingsPageError({ code: 'invalid_request', field: key, reason: 'json_invalid' })
    }
    if (
      (value === null && id !== 'mapping') ||
      (value !== null && (typeof value !== 'object' || Array.isArray(value)))
    )
      throw new SettingsPageError({
        code: 'invalid_request',
        field: key,
        reason: 'object_required',
      })
    return value
  }

  function setBusy(value) {
    busy = value
    document.querySelectorAll('button').forEach(button => {
      button.disabled = value
    })
  }
  async function request(path, body) {
    const expired = () => Number.isFinite(expiresAt) && Date.now() >= expiresAt
    if (expired()) throw new SettingsPageError({ code: 'session_expired' })
    let response
    try {
      response = await browser.fetch(path, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          'X-Image-Settings-Token': token,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    } catch {
      throw new SettingsPageError({ code: expired() ? 'session_expired' : 'network_error' })
    }
    let result
    try {
      result = await response.json()
    } catch {
      throw new SettingsPageError({ code: 'invalid_response' })
    }
    if (!response.ok)
      throw new SettingsPageError(result && typeof result === 'object' ? result : {})
    return result
  }
  browser.addEventListener('pagehide', () => {
    void browser
      .fetch('/api/cancel', {
        method: 'POST',
        headers: { 'X-Image-Settings-Token': token, 'Content-Type': 'application/json' },
        body: '{}',
        keepalive: true,
      })
      .catch(() => {})
  })
  function option(select, value, label = value) {
    const item = document.createElement('option')
    item.value = value
    item.textContent = label
    select.append(item)
  }
  function defaultOptions(selected = field('default').value || config.default_provider) {
    const select = field('default')
    select.replaceChildren()
    const ids = new Set(config.providers.map(provider => provider.id))
    const current = field('id').value.trim()
    if (previousId && previousId !== current) ids.delete(previousId)
    if (current) ids.add(current)
    for (const id of ids) option(select, id)
    select.value = selected === previousId && current ? current : selected
    if (!select.value && current) select.value = current
  }
  function selectProvider(id) {
    clearErrors()
    const provider = config.providers.find(item => item.id === id)
    previousId = provider?.id ?? null
    field('id').value = provider?.id ?? ''
    field('adapter').value = provider?.adapter ?? 'openai-images'
    field('model').value = provider?.model ?? ''
    field('base').value = provider?.base_url ?? ''
    field('key').value = ''
    field('auth').value = provider?.auth ?? 'bearer'
    field('key-section').hidden = field('auth').value === 'none'
    for (const [id, configured] of [
      ['headers', provider?.has_headers],
      ['header-env', provider?.has_header_env],
    ]) {
      field(id).value = ''
      field(id).placeholder = configured ? '已有设置，留空保留；输入 JSON 替换，{} 清空。' : '{}'
    }
    field('defaults').value = provider?.defaults_redacted
      ? ''
      : JSON.stringify(provider?.defaults ?? {}, null, 2)
    field('defaults').placeholder = provider?.defaults_redacted
      ? '原配置含凭据字段，已隐藏。保持不改会保留原值；新参数不能包含凭据。'
      : '{}'
    field('mapping').value = provider?.mapping ? JSON.stringify(provider.mapping, null, 2) : ''
    field('mapping').placeholder = provider?.mapping_redacted
      ? '原映射含凭据字段，已隐藏。保持不改会保留原值；新映射不能包含凭据。'
      : ''
    field('mapping-section').hidden = field('adapter').value !== 'json'
    field('credential-hint').textContent = provider?.has_credentials
      ? '已配置凭据来源。留空保留原设置，不显示已有 key。'
      : '请填写 API key；如采用自定义免 key 认证，请编辑本机配置文件。'
    defaultOptions(config.default_provider)
    editedFields.clear()
    dirty = false
  }
  function render(selected) {
    field('config-path').textContent = config.config_path
    field('profiles').replaceChildren()
    for (const provider of config.providers) option(field('profiles'), provider.id)
    field('profiles').value = selected || config.default_provider
    selectProvider(field('profiles').value)
  }
  field('profiles').addEventListener('change', () => {
    selectProvider(field('profiles').value)
    message('')
  })
  field('new').addEventListener('click', () => {
    selectProvider(null)
    field('profiles').value = ''
    field('id').focus()
    message('输入新服务；保存会保留其他服务。')
  })
  field('adapter').addEventListener('change', () => {
    field('mapping-section').hidden = field('adapter').value !== 'json'
    const example = config.examples.find(item => item.adapter === field('adapter').value)
    if (!previousId && example) {
      field('model').value = example.model
      field('base').value = example.base_url
      field('defaults').value = JSON.stringify(example.defaults, null, 2)
    }
  })
  field('auth').addEventListener('change', () => {
    field('key-section').hidden = field('auth').value === 'none'
    if (field('auth').value === 'none') field('key').value = ''
  })
  field('form').addEventListener('input', event => {
    dirty = true
    editedFields.add(event.target.id)
    clearFieldError(event.target)
  })
  field('form').addEventListener('change', () => {
    dirty = true
  })
  field('id').addEventListener('input', () => defaultOptions())
  field('form').addEventListener('submit', async event => {
    event.preventDefault()
    if (busy) return
    clearErrors()
    setBusy(true)
    try {
      const mapping = field('mapping').value.trim()
      const existing = config.providers.find(provider => provider.id === previousId)
      const body = {
        previous_id: previousId,
        id: field('id').value,
        adapter: field('adapter').value,
        model: field('model').value,
        base_url: field('base').value,
        ...(!existing?.defaults_redacted || editedFields.has('defaults')
          ? { defaults: parseField('defaults') }
          : {}),
        api_key: field('key').value,
        auth: field('auth').value,
        ...(editedFields.has('headers') && field('headers').value.trim()
          ? { headers: parseField('headers') }
          : {}),
        ...(editedFields.has('header-env') && field('header-env').value.trim()
          ? { header_env: parseField('header-env') }
          : {}),
        default_provider: field('default').value,
        ...(field('adapter').value === 'json' && (mapping || editedFields.has('mapping'))
          ? { mapping: mapping ? parseField('mapping') : null }
          : {}),
      }
      config = await request('/api/provider', body)
      field('key').value = ''
      render(body.id.trim())
      message('已保存此服务。可继续新增或编辑，最后点击“完成设置”。')
    } catch (error) {
      showError(error, '保存失败')
    } finally {
      setBusy(false)
    }
  })
  field('finish').addEventListener('click', async () => {
    if (dirty) {
      message('请先保存正在编辑的服务，再完成设置。', true)
      return
    }
    setBusy(true)
    try {
      await request('/api/finish', {})
      message('设置完成，可以关闭此页面并返回 Wework。')
    } catch (error) {
      showError(error, '完成设置失败')
      setBusy(false)
    }
  })
  field('cancel').addEventListener('click', async () => {
    setBusy(true)
    try {
      await request('/api/cancel', {})
    } catch {
      /* The host may already have closed the session. */
    }
    message('本机设置窗口已关闭。已保存的服务仍保留，可以返回 Wework。')
  })
  return request('/api/config')
    .then(result => {
      config = result
      render()
    })
    .catch(error => {
      showError(error, '读取配置失败')
      setBusy(true)
    })
}

if (globalThis.window) void initializeSettingsPage(globalThis.window)
