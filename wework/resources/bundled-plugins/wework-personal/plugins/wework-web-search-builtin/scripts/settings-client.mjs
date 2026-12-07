import { messages } from './settings-messages.mjs'

const SESSION_TOKEN_KEY = 'wework-web-search-settings-token'
const FORM_FIELDS = [
  'id',
  'name',
  'adapter',
  'base_url',
  'auth_mode',
  'auth_header',
  'api_key',
  'timeout_seconds',
  'max_results',
  'query_param',
  'limit_param',
  'extra_params',
  'items_path',
  'title_field',
  'url_field',
  'snippet_field',
  'content_field',
  'published_at_field',
]
const ERROR_FIELDS = {
  auth: 'auth_mode',
  api_key: 'api_key',
  auth_header: 'auth_header',
  fields: 'title_field',
  request: 'query_param',
  response: 'items_path',
  provider: 'profile',
}
const MAPPING_DEFAULTS = {
  request: { query_param: 'q', limit_param: 'limit', extra_params: '{}' },
  response: {
    items_path: 'results',
    title_field: 'title',
    url_field: 'url',
    snippet_field: 'snippet',
    content_field: '',
    published_at_field: '',
  },
}

function readSessionToken(window) {
  let token = window.location.hash.slice(1)
  try {
    if (token) {
      window.sessionStorage.removeItem(SESSION_TOKEN_KEY)
      window.sessionStorage.setItem(SESSION_TOKEN_KEY, token)
    } else {
      token = window.sessionStorage.getItem(SESSION_TOKEN_KEY) ?? ''
    }
  } catch {
    // Browsers can deny storage; the current page can still use its fragment token.
  }
  window.history.replaceState(null, '', window.location.pathname)
  return token
}

function clearSessionToken(window) {
  try {
    window.sessionStorage.removeItem(SESSION_TOKEN_KEY)
  } catch {
    // Storage can be unavailable even while the current session is usable.
  }
}

export async function initializeSettingsPage(window) {
  const document = window.document
  const element = id => document.getElementById(id)
  let language = window.navigator.language?.startsWith('zh') ? 'zh-CN' : 'en'
  let config = { default_provider: null, providers: [], examples: {} }
  let selectedId = null
  let dirty = false
  let requestDirty = false
  let responseDirty = false
  let busy = false
  let closed = false
  let cancelling = false
  let currentMessage = null
  const drafts = new Map()
  const fieldErrors = new Map()
  let providersById = new Map()
  const token = readSessionToken(window)
  const t = (key, values = {}) => {
    let value = messages[language][key] ?? messages[language].settings_error
    for (const [name, item] of Object.entries(values))
      value = value.replaceAll(`{${name}}`, String(item))
    return value
  }
  const selected = () => providersById.get(selectedId)

  function receiveConfig(value) {
    config = value
    providersById = new Map(config.providers.map(provider => [provider.id, provider]))
  }

  function renderMessage() {
    element('status').textContent = currentMessage
      ? t(currentMessage.key, currentMessage.values)
      : ''
    element('status').dataset.error = String(currentMessage?.error === true)
  }

  function notify(key, error = false, values) {
    currentMessage = { key, error, values }
    renderMessage()
  }

  function clearFieldError(field) {
    if (!fieldErrors.has(field)) return
    const description = fieldErrors.get(field)
    field.removeAttribute('aria-invalid')
    if (description === null) field.removeAttribute('aria-describedby')
    else field.setAttribute('aria-describedby', description)
    fieldErrors.delete(field)
  }

  function clearFieldErrors() {
    for (const field of fieldErrors.keys()) clearFieldError(field)
  }

  function updateControls() {
    const profile = selected()
    element('editor').disabled = busy || closed
    element('profile').disabled = busy || closed
    element('add').disabled = busy || closed
    element('test_query').disabled = busy || closed
    element('discard').disabled = busy || closed || !dirty
    element('set-default').disabled =
      busy || closed || dirty || !profile?.configured || selectedId === config.default_provider
    element('test').disabled = busy || closed || dirty || !profile?.configured
    element('finish').disabled =
      busy || closed || dirty || !providersById.get(config.default_provider)?.configured
    element('cancel').disabled = closed || cancelling
    element('header-field').hidden = element('auth_mode').value !== 'header'
    element('key-field').hidden = element('auth_mode').value === 'none'
    element('generic-fields').hidden = element('adapter').value !== 'generic_json'
    for (const group of ['request', 'response']) {
      const redacted = profile?.[`${group}_redacted`] === true
      element(`replace-${group}-field`).hidden = !redacted
      element(`${group}-mapping`).disabled = redacted && !element(`replace_${group}`).checked
    }
    element('profile-status').textContent = dirty
      ? t('unsaved')
      : profile
        ? t(profile.configured ? 'ready' : 'not_ready')
        : t('new_profile')
    element('credential-status').textContent = t(
      profile?.auth.has_credentials ? 'saved_key' : 'no_key'
    )
  }

  function renderProfiles() {
    const selector = element('profile')
    selector.replaceChildren()
    for (const profile of config.providers) {
      const option = document.createElement('option')
      option.value = profile.id
      option.textContent = `${profile.name || profile.id}${profile.id === config.default_provider ? ` · ${t('default')}` : ''}`
      selector.append(option)
    }
    if (selectedId === null) {
      const option = document.createElement('option')
      option.value = ''
      option.textContent = t('new_profile')
      selector.append(option)
    }
    selector.value = selectedId ?? ''
  }

  function translate() {
    document.documentElement.lang = language
    document.title = t('title')
    element('language').value = language
    for (const node of document.querySelectorAll('[data-i18n]'))
      node.textContent = t(node.dataset.i18n)
    renderProfiles()
    renderMessage()
    updateControls()
  }

  function captureDraft() {
    return {
      fields: Object.fromEntries(FORM_FIELDS.map(id => [id, element(id).value])),
      allowHttp: element('allow_http').checked,
      replaceRequest: element('replace_request').checked,
      replaceResponse: element('replace_response').checked,
      dirty,
      requestDirty,
      responseDirty,
    }
  }

  function storeDraft() {
    if (dirty) drafts.set(selectedId, captureDraft())
  }

  function fillProfile(profile, id) {
    const defaults = config.examples.searxng ?? {
      adapter: 'searxng',
      base_url: 'http://localhost:8080/search',
      auth: { mode: 'none' },
    }
    const value = profile ?? defaults
    const fields = value.response?.fields ?? {}
    const values = {
      id: id ?? '',
      name: profile?.name ?? '',
      adapter: value.adapter,
      base_url: value.base_url,
      auth_mode: value.auth?.mode ?? 'none',
      auth_header: value.auth?.header ?? 'Authorization',
      api_key: '',
      timeout_seconds: value.timeout_seconds ?? 30,
      max_results: value.max_results ?? 10,
      query_param: value.request?.query_param ?? 'q',
      limit_param:
        value.request?.limit_param === null ? '' : (value.request?.limit_param ?? 'limit'),
      extra_params: JSON.stringify(value.request?.extra_params ?? {}, null, 2),
      items_path: value.response?.items_path ?? 'results',
      title_field: fields.title ?? 'title',
      url_field: fields.url ?? 'url',
      snippet_field: fields.snippet ?? 'snippet',
      content_field: fields.content ?? '',
      published_at_field: fields.published_at ?? '',
    }
    for (const [field, item] of Object.entries(values)) element(field).value = item
    for (const group of ['request', 'response']) {
      if (profile?.[`${group}_redacted`]) {
        for (const field of Object.keys(MAPPING_DEFAULTS[group])) element(field).value = ''
      }
    }
    element('allow_http').checked = value.allow_http === true
    element('replace_request').checked = false
    element('replace_response').checked = false
    dirty = false
    requestDirty = false
    responseDirty = false
    element('mapping-warning').hidden = !profile?.request_redacted && !profile?.response_redacted
    const draft = drafts.get(id)
    if (draft) {
      for (const [field, item] of Object.entries(draft.fields)) element(field).value = item
      element('allow_http').checked = draft.allowHttp
      element('replace_request').checked = draft.replaceRequest
      element('replace_response').checked = draft.replaceResponse
      dirty = draft.dirty
      requestDirty = draft.requestDirty
      responseDirty = draft.responseDirty
    }
    clearFieldErrors()
    element('results').replaceChildren()
    renderProfiles()
    updateControls()
  }

  function showError(failure) {
    clearFieldErrors()
    const data = failure.error ?? { code: 'settings_error' }
    const key = Object.hasOwn(messages[language], data.reason)
      ? data.reason
      : Object.hasOwn(messages[language], data.code)
        ? data.code
        : 'search_failed'
    notify(key, true)
    const field = element(ERROR_FIELDS[data.field] ?? data.field)
    if (field) {
      if (field.closest('details')) field.closest('details').open = true
      const description = field.getAttribute('aria-describedby')
      fieldErrors.set(field, description)
      field.setAttribute('aria-invalid', 'true')
      field.setAttribute(
        'aria-describedby',
        [...new Set([...(description?.split(/\s+/).filter(Boolean) ?? []), 'status'])].join(' ')
      )
      field.focus()
    }
  }

  async function request(route, body) {
    let response
    try {
      response = await window.fetch(route, {
        method: body === undefined ? 'GET' : 'POST',
        headers: {
          'X-Search-Settings-Token': token,
          ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    } catch {
      throw { error: { code: 'network_error' } }
    }
    let result
    try {
      result = await response.json()
    } catch {
      throw { error: { code: 'settings_error' } }
    }
    if (!response.ok) throw result
    return result
  }

  async function action(work, pending = 'busy') {
    if (busy || closed) return
    clearFieldErrors()
    busy = true
    notify(pending)
    updateControls()
    try {
      await work()
    } catch (failure) {
      busy = false
      updateControls()
      if (!closed) showError(failure)
    } finally {
      busy = false
      updateControls()
    }
  }

  function providerBody() {
    const body = {
      id: element('id').value,
      previous_id: selectedId,
      name: element('name').value,
      adapter: element('adapter').value,
      base_url: element('base_url').value,
      allow_http: element('allow_http').checked,
      timeout_seconds: Number(element('timeout_seconds').value),
      max_results: Number(element('max_results').value),
      auth: { mode: element('auth_mode').value, header: element('auth_header').value },
      api_key: element('auth_mode').value === 'none' ? '' : element('api_key').value,
    }
    const profile = selected()
    const newMapping = profile?.adapter !== 'generic_json'
    if (
      body.adapter === 'generic_json' &&
      (profile?.request_redacted
        ? element('replace_request').checked && requestDirty
        : newMapping || !profile.request || requestDirty)
    ) {
      let extra
      try {
        extra = JSON.parse(element('extra_params').value)
        if (extra === null || typeof extra !== 'object' || Array.isArray(extra)) throw new Error()
      } catch {
        throw { error: { code: 'invalid_json', field: 'extra_params' } }
      }
      body.request = {
        method: 'GET',
        query_param: element('query_param').value,
        limit_param: element('limit_param').value || null,
        extra_params: extra,
      }
    }
    if (
      body.adapter === 'generic_json' &&
      (profile?.response_redacted
        ? element('replace_response').checked && responseDirty
        : newMapping || !profile.response || responseDirty)
    ) {
      const fields = {
        title: element('title_field').value,
        url: element('url_field').value,
        snippet: element('snippet_field').value,
      }
      if (element('content_field').value) fields.content = element('content_field').value
      if (element('published_at_field').value)
        fields.published_at = element('published_at_field').value
      body.response = { items_path: element('items_path').value, fields }
    }
    return body
  }

  function editProfile(event) {
    dirty = true
    const target = event.target
    for (const [group, changed] of [
      ['request', requestDirty],
      ['response', responseDirty],
    ]) {
      if (target.id === `replace_${group}` && target.checked && !changed) {
        for (const [field, value] of Object.entries(MAPPING_DEFAULTS[group]))
          element(field).value = value
      }
    }
    if (target.closest('#request-mapping') || target.id === 'replace_request') requestDirty = true
    if (target.closest('#response-mapping') || target.id === 'replace_response')
      responseDirty = true
    clearFieldError(target)
    updateControls()
  }

  element('provider-form').addEventListener('input', editProfile)
  element('provider-form').addEventListener('change', editProfile)
  element('language').addEventListener('change', () => {
    language = element('language').value
    translate()
  })
  element('profile').addEventListener('change', () => {
    storeDraft()
    selectedId = element('profile').value || null
    fillProfile(selected(), selectedId)
    currentMessage = null
    renderMessage()
  })
  element('add').addEventListener('click', () => {
    storeDraft()
    selectedId = null
    fillProfile(null, null)
    element('name').focus()
  })
  element('discard').addEventListener('click', () => {
    if (busy || closed || !dirty) return
    drafts.delete(selectedId)
    fillProfile(selected(), selectedId)
    notify('discarded')
    element('name').focus()
  })
  element('provider-form').addEventListener('submit', event => {
    event.preventDefault()
    void action(async () => {
      const body = providerBody()
      receiveConfig(await request('/api/provider', body))
      if (closed) return
      drafts.delete(selectedId)
      selectedId = body.id.trim()
      fillProfile(selected(), selectedId)
      notify('saved')
    })
  })
  element('set-default').addEventListener(
    'click',
    () =>
      void action(async () => {
        receiveConfig(await request('/api/default', { provider: selectedId }))
        if (closed) return
        renderProfiles()
        notify('default_saved')
      })
  )
  element('test').addEventListener(
    'click',
    () =>
      void action(async () => {
        if (dirty) {
          notify('save_first', true)
          return
        }
        element('results').replaceChildren()
        const result = await request('/api/test', {
          provider: selectedId,
          query: element('test_query').value,
        })
        if (closed) return
        for (const [index, item] of result.results.entries()) {
          const li = document.createElement('li')
          const link = document.createElement('a')
          const url = new URL(item.url)
          if (!['http:', 'https:'].includes(url.protocol)) continue
          link.href = url.toString()
          link.target = '_blank'
          link.rel = 'noopener noreferrer'
          link.dataset.testid = `search-settings-result-${index}`
          link.textContent = item.title || item.url
          const snippet = document.createElement('p')
          snippet.textContent = item.snippet
          li.append(link, snippet)
          element('results').append(li)
        }
        notify(result.results.length ? 'test_success' : 'test_empty', false, {
          count: result.results.length,
        })
      }, 'testing')
  )
  element('finish').addEventListener(
    'click',
    () =>
      void action(async () => {
        const pending = [...drafts.entries()].find(([, draft]) => draft.dirty)
        if (pending) {
          selectedId = pending[0]
          fillProfile(selected(), selectedId)
          busy = false
          updateControls()
          notify('save_first', true)
          element('name').focus()
          return
        }
        await request('/api/finish', {})
        if (closed) return
        closed = true
        drafts.clear()
        clearSessionToken(window)
        element('api_key').value = ''
        notify('finished')
      })
  )
  element('cancel').addEventListener('click', () => {
    if (closed || cancelling) return
    cancelling = true
    updateControls()
    void request('/api/cancel', {})
      .then(() => {
        closed = true
        drafts.clear()
        clearSessionToken(window)
        element('api_key').value = ''
        notify('cancelled')
      })
      .catch(failure => {
        if (!closed) showError(failure)
      })
      .finally(() => {
        cancelling = false
        updateControls()
      })
  })
  window.addEventListener('pagehide', () => {
    drafts.clear()
    element('api_key').value = ''
  })
  translate()
  await action(async () => {
    receiveConfig(await request('/api/config'))
    selectedId = providersById.get(config.default_provider)?.id ?? config.providers[0]?.id ?? null
    fillProfile(selected(), selectedId)
    currentMessage = null
    renderMessage()
  })
  return {
    close: () => {
      drafts.clear()
    },
  }
}

if (typeof window !== 'undefined') void initializeSettingsPage(window)
