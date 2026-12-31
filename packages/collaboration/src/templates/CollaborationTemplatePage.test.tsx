// @vitest-environment jsdom
// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { act } from 'react'
import { createRoot, type Root } from 'react-dom/client'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { useRequestedTemplate } from './context'
import { CollaborationTemplatePage } from './CollaborationTemplatePage'
import { createTemplatePageNavigation, templatePageDetail } from './templatePageNavigation'
import { browserTemplatePersistence, CollaborationTemplateStore } from './store'
import { builtinCollaborationTemplates } from './builtins'
import type { CollaborationTemplateRemote, TemplatePersistence, TemplateRecord } from './types'
import { remote } from './templateStoreFixtures'
import { TemplateDialog } from './TemplateDialog'

let root: Root
let container: HTMLDivElement

beforeEach(() => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
})
afterEach(async () => {
  await act(async () => root.unmount())
  container.remove()
  vi.restoreAllMocks()
})

function pageStore(
  remote?: CollaborationTemplateRemote,
  records: TemplateRecord[] = [],
  write: TemplatePersistence['write'] = async () => undefined
) {
  return new CollaborationTemplateStore({
    scope: remote ? 'backend:7' : 'local:7',
    ownerId: 7,
    remote,
    persistence: { read: async () => [...records], write },
  })
}

it('discards a pending template lookup when the active account changes', async () => {
  const previous = pageStore()
  const pending = Promise.withResolvers<void>()
  vi.spyOn(previous, 'load').mockReturnValue(pending.promise)
  const next = pageStore(remote())
  function Request({ store }: { store: CollaborationTemplateStore }) {
    const { data, error } = useRequestedTemplate(store, '0:system:product-lifecycle', 'en')
    return error ? 'error' : data?.document.spec.displayName
  }
  await act(async () => root.render(<Request store={previous} />))
  vi.spyOn(next, 'getRecord').mockReturnValue(undefined)
  await act(async () => root.render(<Request store={next} />))
  expect(container.textContent).toBe('error')
  await act(async () => pending.resolve())
  expect(container.textContent).toBe('error')
})

async function renderEmbedded(store: CollaborationTemplateStore) {
  const navigation = createTemplatePageNavigation(store)
  await act(async () =>
    root.render(
      <CollaborationTemplatePage store={store} locale="en" embedded navigation={navigation} />
    )
  )
  return navigation
}

it('cancels only the nested template dialog and restores its trigger', async () => {
  const parentClosed = vi.fn()
  const childClosed = vi.fn()
  const render = (nested: boolean) => (
    <TemplateDialog title="Template library" closeLabel="Close" onClose={parentClosed}>
      <button data-testid="import-trigger">Import YAML</button>
      {nested && (
        <TemplateDialog title="Import YAML" closeLabel="Close" onClose={childClosed}>
          <textarea aria-label="YAML" />
        </TemplateDialog>
      )}
    </TemplateDialog>
  )
  await act(async () => root.render(render(false)))
  const trigger = container.ownerDocument.querySelector<HTMLButtonElement>(
    '[data-testid="import-trigger"]'
  )!
  trigger.focus()
  await act(async () => root.render(render(true)))
  const nested = container.ownerDocument.querySelectorAll('[role="dialog"]')[1]
  await act(async () =>
    nested.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Escape',
        bubbles: true,
        cancelable: true,
      })
    )
  )
  expect(childClosed).toHaveBeenCalledOnce()
  expect(parentClosed).not.toHaveBeenCalled()
  await act(async () => root.render(render(false)))
  expect(document.activeElement).toBe(trigger)
  expect(container.ownerDocument.querySelector('[role="dialog"]')?.getAttribute('aria-modal')).toBe(
    'true'
  )
})

async function click(testId: string) {
  const target = container.ownerDocument.querySelector<HTMLButtonElement>(
    `[data-testid="${testId}"]`
  )
  expect(target).not.toBeNull()
  await act(async () => target!.click())
}

it('browses template details within the existing picker dialog and returns without losing the library', async () => {
  const store = pageStore()
  const navigation = createTemplatePageNavigation(store)
  await act(async () =>
    root.render(
      <TemplateDialog title="Choose template" closeLabel="Close" onClose={vi.fn()}>
        <CollaborationTemplatePage
          embedded
          store={store}
          locale="en"
          onUse={vi.fn()}
          navigation={navigation}
        />
      </TemplateDialog>
    )
  )
  await click('template-details-product-lifecycle')
  expect(container.ownerDocument.querySelectorAll('[role="dialog"][data-open]')).toHaveLength(1)
  expect(
    container.ownerDocument.querySelector('[data-testid="template-inline-detail"]')
  ).not.toBeNull()
  expect(container.ownerDocument.querySelector('[data-testid="template-detail-cancel"]')).toBeNull()
  await act(async () => templatePageDetail(navigation, 'en')?.onBack())
  expect(container.ownerDocument.querySelector('[data-testid="template-inline-detail"]')).toBeNull()
  expect(container.ownerDocument.querySelector('[data-testid="template-search"]')).not.toBeNull()
  expect(container.ownerDocument.querySelectorAll('[role="dialog"][data-open]')).toHaveLength(1)
})

it('retains its own Back action when the inline picker has no host navigation', async () => {
  const store = pageStore()
  await act(async () =>
    root.render(
      <TemplateDialog title="Choose template" closeLabel="Close" onClose={vi.fn()}>
        <CollaborationTemplatePage embedded store={store} locale="en" onUse={vi.fn()} />
      </TemplateDialog>
    )
  )
  await click('template-details-product-lifecycle')
  expect(container.ownerDocument.querySelectorAll('[role="dialog"][data-open]')).toHaveLength(1)
  expect(
    container.ownerDocument.querySelector('[data-testid="template-inline-detail"]')
  ).not.toBeNull()
  const dialog = document.querySelector('[role="dialog"][data-open]')!
  const actions = dialog.querySelector(':scope > footer')
  expect(actions?.querySelector('[data-testid="template-use"]')).toBeTruthy()
  expect(actions?.querySelector('[data-testid="template-detail-cancel"]')).toBeTruthy()
  await click('template-detail-cancel')
  expect(dialog.querySelector(':scope > footer button')).toBeNull()
  expect(container.ownerDocument.querySelector('[data-testid="template-inline-detail"]')).toBeNull()
  expect(container.ownerDocument.querySelector('[data-testid="template-search"]')).not.toBeNull()
  expect(container.ownerDocument.querySelectorAll('[role="dialog"][data-open]')).toHaveLength(1)
})

function pendingRemoteDetail() {
  const backend = remote()
  const record = structuredClone(builtinCollaborationTemplates()[0])
  record.id = 42
  record.ownerId = 8
  record.source = 'downloaded'
  record.document.metadata = {
    name: 'remote-only-workflow',
    namespace: 'default',
  }
  let resolve!: (record: TemplateRecord) => void
  let reject!: (reason: Error) => void
  const pending = new Promise<TemplateRecord>((complete, fail) => {
    resolve = complete
    reject = fail
  })
  vi.mocked(backend.get).mockReturnValue(pending)
  vi.mocked(backend.discover).mockResolvedValue({
    items: [
      {
        id: 42,
        resource_type: 'template',
        name: record.document.metadata.name,
        display_name: record.document.spec.displayName,
        publisher_user_id: 8,
        publisher_namespace: 'default',
        current_version: { version: record.document.spec.version },
        is_installed: false,
      },
    ],
    hasMore: false,
    nextCursor: null,
  })
  const store = pageStore(
    backend,
    [],
    vi.fn(async () => undefined)
  )
  return { backend, record, store, resolve, reject }
}

it('prevents overlapping import and remote detail panels while a detail request is pending', async () => {
  vi.useFakeTimers()
  const fixture = pendingRemoteDetail()
  const footer = document.createElement('footer')
  document.body.append(footer)
  try {
    await act(async () =>
      root.render(
        <CollaborationTemplatePage
          store={fixture.store}
          locale="en"
          embedded
          footerTarget={footer}
        />
      )
    )
    await act(async () => vi.advanceTimersByTimeAsync(200))
    await click('template-details-42')
    expect(fixture.backend.get).toHaveBeenCalledWith(42)
    const importButton = container.ownerDocument.querySelector<HTMLButtonElement>(
      '[data-testid="template-import-open"]'
    )!
    const importBlocked = importButton.disabled
    await click('template-import-open')
    const importedWhilePending = Boolean(
      container.ownerDocument.querySelector('[data-testid="template-import-file"]')
    )
    await act(async () => fixture.resolve(fixture.record))
    expect(
      container.ownerDocument.querySelectorAll('[data-testid="template-inline-detail"]')
    ).toHaveLength(1)
    expect(importBlocked).toBe(true)
    expect(importedWhilePending).toBe(false)
    expect(container.ownerDocument.querySelector('[data-testid="template-import-file"]')).toBeNull()
    expect(footer.querySelectorAll('button')).toHaveLength(2)
    expect(footer.querySelector('[data-testid="template-detail-cancel"]')).not.toBeNull()
    expect(footer.querySelector('[data-testid="template-use"]')).not.toBeNull()
    expect(footer.querySelector('[data-testid="template-import-save"]')).toBeNull()
  } finally {
    footer.remove()
    vi.useRealTimers()
  }
})

it.each(['resolved', 'rejected'] as const)(
  'restores an enabled remote detail trigger after its pending request is %s',
  async outcome => {
    vi.useFakeTimers()
    const fixture = pendingRemoteDetail()
    const navigation = createTemplatePageNavigation(fixture.store)
    try {
      await act(async () =>
        root.render(
          <CollaborationTemplatePage
            store={fixture.store}
            locale="en"
            embedded
            navigation={navigation}
          />
        )
      )
      await act(async () => vi.advanceTimersByTimeAsync(200))
      const trigger = container.ownerDocument.querySelector<HTMLButtonElement>(
        '[data-testid="template-details-42"]'
      )!
      trigger.focus()
      const focusWhileDisabled: boolean[] = []
      const focus = trigger.focus.bind(trigger)
      vi.spyOn(trigger, 'focus').mockImplementation(() => {
        focusWhileDisabled.push(trigger.disabled)
        focus()
      })
      await click('template-details-42')
      expect(trigger.disabled).toBe(true)
      container.ownerDocument
        .querySelector<HTMLInputElement>('[data-testid="template-search"]')!
        .focus()
      expect(document.activeElement).not.toBe(trigger)
      if (outcome === 'resolved') {
        await act(async () => fixture.resolve(fixture.record))
        expect(
          container.ownerDocument.querySelector('[data-testid="template-inline-detail"]')
        ).not.toBeNull()
        await act(async () => templatePageDetail(navigation, 'en')!.onBack())
        expect(
          container.ownerDocument.querySelector('[data-testid="template-inline-detail"]')
        ).toBeNull()
      } else {
        await act(async () => fixture.reject(new Error('detail download failed')))
        expect(container.ownerDocument.querySelector('[role="alert"]')).not.toBeNull()
      }
      expect(trigger.disabled).toBe(false)
      expect(document.activeElement).toBe(trigger)
      expect(focusWhileDisabled).not.toContain(true)
    } finally {
      vi.useRealTimers()
    }
  }
)

it.each(['en', 'zh-CN'] as const)(
  'confirms deletion, preserves cancellation and retries failure in %s',
  async locale => {
    const backend = remote()
    const document = structuredClone(builtinCollaborationTemplates()[0].document)
    document.metadata = { name: 'imported-workflow', namespace: 'default' }
    const record: TemplateRecord = {
      id: 42,
      ownerId: 7,
      source: 'personal',
      document,
      revision: '1',
    }
    const write = vi.fn(async () => undefined)
    const store = pageStore(backend, [record], write)
    await act(async () => root.render(<CollaborationTemplatePage store={store} locale={locale} />))
    expect(
      container.ownerDocument.querySelector('[data-testid="template-delete-product-lifecycle"]')
    ).toBeNull()
    await click('template-tab-mine')
    await click('template-delete-imported-workflow')
    expect(
      container.ownerDocument.querySelector('[role="dialog"], [role="alertdialog"]')?.textContent
    ).toContain(document.spec.displayName)
    expect(backend.delete).not.toHaveBeenCalled()
    await click('template-delete-cancel')
    expect(
      container.ownerDocument.querySelector('[data-testid="template-card-imported-workflow"]')
    ).not.toBeNull()
    await click('template-delete-imported-workflow')
    vi.mocked(backend.delete).mockRejectedValueOnce(new Error('network unavailable'))
    await click('template-delete-confirm')
    expect(
      container.ownerDocument.querySelector(
        '[role="dialog"] [role="alert"], [role="alertdialog"] [role="alert"]'
      )
    ).not.toBeNull()
    expect(write).not.toHaveBeenCalled()
    await click('template-delete-confirm')
    expect(backend.delete).toHaveBeenCalledWith(42, '1')
    expect(
      container.ownerDocument.querySelector('[role="dialog"], [role="alertdialog"]')
    ).toBeNull()
    expect(
      container.ownerDocument.querySelector('[data-testid="template-card-imported-workflow"]')
    ).toBeNull()
  }
)

it.each(['personal', 'downloaded', 'conflict'] as const)(
  'edits a %s template without overwriting a shared source or conflicting draft',
  async scenario => {
    const conflict = scenario === 'conflict'
    const source = scenario === 'downloaded' ? 'downloaded' : 'personal'
    const record: TemplateRecord = {
      ...structuredClone(builtinCollaborationTemplates()[0]),
      source,
      ownerId: source === 'personal' ? 7 : 8,
      ...(conflict ? { id: 42, revision: '2', pendingSync: true, syncError: 'HTTP 409' } : {}),
    }
    record.document.metadata = { name: 'legacy', namespace: 'default' }
    record.document.spec.resources.collaboration.project.taskAssignment!.priorities = [
      conflict ? 'high' : 'normal',
    ]
    const write = vi.fn(async (_records: TemplateRecord[]) => undefined)
    const store = pageStore(undefined, [record], write)
    await act(async () => root.render(<CollaborationTemplatePage store={store} locale="en" />))
    await click('template-details-legacy')
    if (conflict) await click('template-save-copy')
    const editor = document.querySelector<HTMLTextAreaElement>(
      '[data-testid="template-repair-yaml"]'
    )!
    if (conflict) editor.value = editor.value.replace('- high', '- normal')
    expect(editor.value).toContain('- normal')
    expect(document.querySelector('[data-testid="template-use"]')).toBeNull()
    await click('template-import-save')
    expect(write).not.toHaveBeenCalled()
    expect(document.querySelector('[role="alert"]')).not.toBeNull()
    editor.value = editor.value.replace('- normal', '- medium')
    await click('template-import-save')
    const saved = write.mock.calls[0][0]
    const repaired = saved.find(item => item.source === 'personal' && item.id === null)!
    expect(
      repaired.document.spec.resources.collaboration.project.taskAssignment?.priorities
    ).toEqual(['medium'])
    if (scenario !== 'personal') {
      expect(saved).toContainEqual(record)
      expect(repaired.document.metadata.name).not.toBe('legacy')
    } else {
      expect(saved).toHaveLength(1)
      expect(repaired.document.metadata).toEqual(record.document.metadata)
    }
  }
)

it('keeps edited YAML available as a new personal copy after another editor wins', async () => {
  const source = structuredClone(builtinCollaborationTemplates()[0])
  source.source = 'personal'
  source.ownerId = 7
  source.document.metadata = { name: 'concurrent', namespace: 'default' }
  source.document.spec.resources.collaboration.project.taskAssignment!.priorities = ['normal']
  const store = pageStore(undefined, [source])
  await act(async () => root.render(<CollaborationTemplatePage store={store} locale="en" />))
  await click('template-details-concurrent')
  const editor = document.querySelector<HTMLTextAreaElement>(
    '[data-testid="template-repair-yaml"]'
  )!
  editor.value = editor.value.replace('- normal', '- medium')
  const other = structuredClone(source.document)
  other.spec.resources.collaboration.project.taskAssignment!.priorities = ['high']
  await act(async () => {
    await store.save(other, 7, source, source)
  })
  await click('template-import-save')
  expect(document.querySelector('[role="alert"]')).not.toBeNull()
  expect(document.querySelector('[data-testid="template-import-save"]')?.textContent).toContain(
    'Save a personal copy'
  )
  expect(editor.value).toContain('- medium')
  await click('template-import-save')
  const personal = store.getSnapshot().records.filter(record => record.source === 'personal')
  expect(personal).toHaveLength(2)
  expect(new Set(personal.map(record => record.document.metadata.name)).size).toBe(2)
  const priority = (record: TemplateRecord) =>
    record.document.spec.resources.collaboration.project.taskAssignment!.priorities
  expect(
    priority(personal.find(record => record.document.metadata.name === 'concurrent')!)
  ).toEqual(['high'])
  expect(
    priority(personal.find(record => record.document.metadata.name !== 'concurrent')!)
  ).toEqual(['medium'])
})

it('never offers deletion of other users’ downloaded templates', async () => {
  const record = structuredClone(builtinCollaborationTemplates()[0])
  record.ownerId = 8
  record.id = 42
  record.source = 'downloaded'
  record.document.metadata = { name: 'someone-else', namespace: 'default' }
  const store = pageStore(remote(), [record], vi.fn())
  await act(async () => root.render(<CollaborationTemplatePage store={store} locale="en" />))
  expect(
    container.ownerDocument.querySelector('[data-testid="template-card-someone-else"]')
  ).not.toBeNull()
  expect(container.ownerDocument.querySelector('[data-testid^="template-delete-"]')).toBeNull()
})

it.each(['account-only', 'removed on another device'])(
  'deletes a template (%s) and invalidates its list metadata',
  async scenario => {
    const backend = remote()
    const document = structuredClone(builtinCollaborationTemplates()[0].document)
    document.metadata = { name: 'account-only', namespace: 'default' }
    vi.mocked(backend.get).mockResolvedValue({
      id: 42,
      ownerId: 7,
      document,
      source: 'personal',
      revision: '1',
    })
    vi.mocked(backend.list).mockResolvedValue([
      {
        id: 42,
        ownerId: 7,
        namespace: 'default',
        name: 'account-only',
        displayName: 'Account only',
        description: '',
        version: '1.0.0',
        revision: '1',
      },
      {
        id: 43,
        ownerId: 7,
        namespace: 'shared-space',
        name: 'shared-workflow',
        displayName: 'Shared workflow',
        description: '',
        version: '1.0.0',
        revision: '1',
      },
    ])
    const prior: TemplateRecord = {
      id: 42,
      ownerId: 7,
      document,
      source: 'personal',
      revision: '0',
      pendingSync: false,
    }
    const missing = scenario === 'removed on another device'
    const persistence = { read: async () => (missing ? [prior] : []), write: vi.fn() }
    const store = new CollaborationTemplateStore({
      scope: 'backend:7',
      ownerId: 7,
      remote: backend,
      persistence,
    })
    await act(async () => root.render(<CollaborationTemplatePage store={store} locale="en" />))
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 250))
    })
    await click('template-tab-mine')
    expect(container.ownerDocument.querySelector('[data-testid="template-delete-43"]')).toBeNull()
    await click('template-delete-42')
    if (missing) vi.mocked(backend.get).mockRejectedValueOnce({ status: 404 })
    vi.mocked(backend.list).mockResolvedValue([])
    await click('template-delete-confirm')
    expect(backend.get).toHaveBeenCalledWith(42)
    if (missing) {
      expect(backend.delete).not.toHaveBeenCalled()
      expect(persistence.write).toHaveBeenCalledWith([])
      expect(store.getRecord('7:default:account-only')).toBeUndefined()
    } else expect(backend.delete).toHaveBeenCalledWith(42, '1')
    expect(container.ownerDocument.querySelector('[data-testid="template-card-42"]')).toBeNull()
  }
)

it('keeps the use action available after adding a marketplace template to the account', async () => {
  const backend = remote()
  const record: TemplateRecord = {
    ...structuredClone(builtinCollaborationTemplates()[0]),
    id: 42,
    ownerId: 8,
    source: 'downloaded',
  }
  record.document.metadata = { name: 'shared-workflow', namespace: 'default' }
  const store = pageStore(backend, [record])
  const onUse = vi.fn()
  await act(async () =>
    root.render(
      <CollaborationTemplatePage store={store} locale="en" mode="marketplace" onUse={onUse} />
    )
  )
  await click('template-details-shared-workflow')
  await click('template-account-add')
  expect(backend.install).toHaveBeenCalledWith(42)
  expect(container.ownerDocument.querySelector('[data-testid="template-use"]')?.textContent).toBe(
    'Use template'
  )
  await click('template-use')
  expect(onUse).toHaveBeenCalledWith(record)
})

it('downloads the version shown in preview instead of using an older cached definition', async () => {
  const backend = remote()
  const old: TemplateRecord = {
    ...builtinCollaborationTemplates()[0],
    id: 42,
    ownerId: 8,
    source: 'downloaded',
  }
  old.document = structuredClone(old.document)
  old.document.metadata = { name: 'shared-product', namespace: 'default' }
  const updated = structuredClone(old)
  updated.document.spec.version = '2.0.0'
  updated.document.spec.resources.collaboration.groups[0].instructions = 'New workflow'
  vi.mocked(backend.get).mockResolvedValue(updated)
  vi.mocked(backend.discover).mockResolvedValue({
    items: [
      {
        id: 42,
        resource_type: 'template',
        name: 'shared-product',
        display_name: 'Shared product',
        publisher_user_id: 8,
        publisher_namespace: 'default',
        is_installed: true,
        current_version: { version: '2.0.0' },
      },
    ],
    hasMore: false,
    nextCursor: null,
  })
  const store = pageStore(
    backend,
    [old],
    vi.fn(async () => undefined)
  )
  const onUse = vi.fn()
  await act(async () =>
    root.render(<CollaborationTemplatePage store={store} locale="en" onUse={onUse} />)
  )
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 250))
  })
  await click('template-details-42')
  await click('template-use')
  expect(onUse).toHaveBeenCalledWith(expect.objectContaining({ document: updated.document }))
  expect(backend.install).toHaveBeenCalledWith(42)
  expect(store.getSnapshot().records.find(record => record.id === 42)?.document.spec.version).toBe(
    '2.0.0'
  )
})

it('uses a refreshed conflict preview but rejects an identical recreated draft', async () => {
  const scope = 'preview:7'
  const backend = remote()
  vi.mocked(backend.save).mockRejectedValue(new Error('HTTP 409'))
  const store = new CollaborationTemplateStore({
    scope,
    ownerId: 7,
    remote: backend,
    persistence: browserTemplatePersistence(scope, sessionStorage),
  })
  const template = structuredClone(builtinCollaborationTemplates()[0].document)
  template.metadata = { name: 'draft', namespace: 'default' }
  const draft = await store.save(template, 7)
  const onUse = vi.fn()
  await act(async () =>
    root.render(<CollaborationTemplatePage store={store} locale="en" onUse={onUse} />)
  )
  await click('template-details-draft')
  await act(() => store.refresh())
  expect(document.querySelector('[data-testid="template-use"]')?.textContent).toBe('Use template')
  await click('template-use')
  expect(onUse).toHaveBeenCalledWith(draft)

  await click('template-details-draft')
  await act(async () => {
    await store.discardConflict(draft)
    await store.save(template, 7)
    await store.refresh()
  })
  await click('template-use')
  expect(onUse).toHaveBeenCalledOnce()
  expect(document.querySelector('[role="dialog"] [role="alert"]')).not.toBeNull()
})

it('keeps cached templates usable when independent discovery requests fail', async () => {
  const backend = remote()
  vi.mocked(backend.discover).mockRejectedValue(new Error('discovery unavailable'))
  const store = pageStore(backend)
  const onUse = vi.fn()
  await act(async () =>
    root.render(<CollaborationTemplatePage store={store} locale="en" onUse={onUse} />)
  )
  await act(async () => {
    await new Promise(resolve => setTimeout(resolve, 250))
  })
  expect(container.ownerDocument.querySelector('[role="alert"]')).not.toBeNull()
  await click('template-details-product-lifecycle')
  await click('template-use')
  expect(onUse).toHaveBeenCalledOnce()
  expect(backend.get).not.toHaveBeenCalled()
})

it.each(['desktop', 'marketplace'] as const)(
  'shows account-installed templates in %s without downloading them',
  async mode => {
    const backend = remote()
    vi.mocked(backend.list).mockResolvedValue([
      {
        id: 42,
        ownerId: 8,
        name: 'shared-product',
        namespace: 'default',
        displayName: 'Shared product',
        description: 'Team workflow',
        version: '1.0.0',
        revision: '1',
      },
    ])
    const store = pageStore(backend)
    await act(async () =>
      root.render(<CollaborationTemplatePage store={store} locale="en" mode={mode} />)
    )
    await act(async () => {
      await new Promise(resolve => setTimeout(resolve, 250))
    })
    await click('template-tab-available')
    if (mode === 'marketplace') expect(container.textContent).toContain('My capabilities')
    expect(container.textContent).toContain('Shared product')
    expect(backend.get).not.toHaveBeenCalled()
  }
)

it.each(['version', 'id', 'revision'])(
  'uses the previewed private template when the account reports a different %s',
  async change => {
    const backend = remote()
    const previous = structuredClone(builtinCollaborationTemplates()[0])
    previous.id = 42
    previous.ownerId = 7
    previous.revision = '1'
    previous.source = 'personal'
    previous.document.metadata = { name: 'private-workflow', namespace: 'default' }
    const id = change === 'id' ? 43 : 42
    const revision = change === 'revision' ? '3' : '1'
    const updated = { ...structuredClone(previous), id, revision }
    if (change === 'version') updated.document.spec.version = '2.0.0'
    updated.document.spec.description = 'Updated workflow'
    vi.mocked(backend.get).mockResolvedValue(updated)
    vi.mocked(backend.list).mockResolvedValue([
      {
        id,
        revision,
        ownerId: 7,
        ...updated.document.metadata,
        displayName: 'Private workflow',
        description: updated.document.spec.description,
        version: updated.document.spec.version,
      },
    ])
    const write = vi.fn(async () => undefined)
    const store = pageStore(backend, [previous], write)
    const onUse = vi.fn()
    const page = <CollaborationTemplatePage store={store} locale="en" onUse={onUse} />
    vi.useFakeTimers()
    try {
      await act(async () => root.render(page))
      await act(async () => vi.advanceTimersByTimeAsync(200))
    } finally {
      vi.useRealTimers()
    }
    await click('template-tab-mine')
    await click(`template-details-${id}`)
    await click('template-use')
    expect(onUse).toHaveBeenCalledWith({ ...updated, pendingSync: false })
    expect(write).toHaveBeenCalledWith([{ ...updated, pendingSync: false }])
    expect(backend.install).not.toHaveBeenCalled()
  }
)

it('cancels embedded import in place without writing and restores its trigger', async () => {
  const backend = remote()
  const write = vi.fn(async () => undefined)
  const store = pageStore(backend, [], write)
  const navigation = await renderEmbedded(store)
  const trigger = container.ownerDocument.querySelector<HTMLButtonElement>(
    '[data-testid="template-import-open"]'
  )!
  trigger.focus()
  await click('template-import-open')
  expect(container.ownerDocument.querySelectorAll('[role="dialog"]')).toHaveLength(0)
  expect(
    container.ownerDocument.querySelector('[data-testid="template-import-file"]')
  ).not.toBeNull()
  expect(templatePageDetail(navigation, 'en')?.title).toBe('Import collaboration template')
  expect(container.ownerDocument.querySelector('[data-testid="template-import-cancel"]')).toBeNull()
  await act(async () => templatePageDetail(navigation, 'en')!.onBack())
  expect(container.ownerDocument.querySelector('[data-testid="template-import-file"]')).toBeNull()
  expect(document.activeElement).toBe(trigger)
  expect(backend.save).not.toHaveBeenCalled()
  expect(write).not.toHaveBeenCalled()
  expect(templatePageDetail(navigation, 'en')).toBeNull()
})

it('cancels embedded deletion in place without deleting and restores its trigger', async () => {
  const backend = remote()
  const record = structuredClone(builtinCollaborationTemplates()[0])
  record.id = 42
  record.ownerId = 7
  record.source = 'personal'
  record.document.metadata = { name: 'owned-template', namespace: 'default' }
  const write = vi.fn(async () => undefined)
  const store = pageStore(backend, [record], write)
  const navigation = await renderEmbedded(store)
  await click('template-tab-mine')
  const trigger = container.ownerDocument.querySelector<HTMLButtonElement>(
    '[data-testid="template-delete-owned-template"]'
  )!
  trigger.focus()
  await click('template-delete-owned-template')
  expect(container.ownerDocument.querySelectorAll('[role="dialog"]')).toHaveLength(0)
  expect(templatePageDetail(navigation, 'en')?.title).toBe('Delete template')
  expect(
    container.ownerDocument.querySelector('[data-testid="template-delete-confirm"]')
  ).not.toBeNull()
  expect(container.ownerDocument.querySelector('[data-testid="template-delete-cancel"]')).toBeNull()
  await act(async () => templatePageDetail(navigation, 'en')!.onBack())
  expect(
    container.ownerDocument.querySelector('[data-testid="template-delete-confirm"]')
  ).toBeNull()
  expect(document.activeElement).toBe(trigger)
  expect(backend.delete).not.toHaveBeenCalled()
  expect(write).not.toHaveBeenCalled()
  expect(templatePageDetail(navigation, 'en')).toBeNull()
})

it('keeps embedded deletion open while its write is in progress', async () => {
  const backend = remote()
  let finish!: () => void
  vi.mocked(backend.delete).mockImplementation(
    () =>
      new Promise<void>(resolve => {
        finish = resolve
      })
  )
  const record = structuredClone(builtinCollaborationTemplates()[0])
  record.id = 42
  record.ownerId = 7
  record.source = 'personal'
  record.document.metadata = { name: 'owned-template', namespace: 'default' }
  const store = pageStore(backend, [record])
  const navigation = await renderEmbedded(store)
  await click('template-tab-mine')
  await click('template-delete-owned-template')
  await click('template-delete-confirm')
  await act(async () => templatePageDetail(navigation, 'en')!.onBack())
  expect(
    container.ownerDocument.querySelector('[data-testid="template-delete-confirm"]')
  ).not.toBeNull()
  expect(container.ownerDocument.querySelectorAll('[role="dialog"]')).toHaveLength(0)
  await act(async () => finish())
  expect(
    container.ownerDocument.querySelector('[data-testid="template-delete-confirm"]')
  ).toBeNull()
  expect(document.activeElement).toBe(
    container.ownerDocument.querySelector('[data-testid="template-search"]')
  )
})

it('uses localized builtin content and keeps raw records when switching the detail language', async () => {
  const write = vi.fn(async () => undefined)
  const store = new CollaborationTemplateStore({
    scope: 'local:translation',
    ownerId: 7,
    persistence: { read: async () => [], write },
  })
  const onUse = vi.fn()
  await act(async () =>
    root.render(<CollaborationTemplatePage store={store} locale="en" onUse={onUse} />)
  )
  await click('template-details-product-lifecycle')
  expect(container.textContent).toContain('Product lifecycle')
  await act(async () =>
    root.render(<CollaborationTemplatePage store={store} locale="zh-CN" onUse={onUse} />)
  )
  expect(container.textContent).toContain('产品全流程')
  await act(async () =>
    root.render(<CollaborationTemplatePage store={store} locale="en" onUse={onUse} />)
  )
  await click('template-use')
  const document = onUse.mock.calls[0][0].document
  expect(document.spec.resources.collaboration.project.name).toBe('Product lifecycle collaboration')
  expect(document.spec.resources.collaboration.groups[0].roles[0].name).toBe('Project lead')
  expect(store.getSnapshot().records[0].document.spec.displayName).toBe('产品全流程')
  expect(write).not.toHaveBeenCalled()
})

it.each([0, 8])(
  'only associates publisher %s with the first-party cached listing',
  async publisher => {
    vi.useFakeTimers()
    try {
      const backend = remote()
      vi.mocked(backend.discover).mockResolvedValue({
        items: [
          {
            id: 42,
            resource_type: 'template',
            name: 'product-lifecycle',
            display_name: 'Server title',
            description: 'Server description',
            publisher_user_id: publisher,
            publisher_namespace: 'system',
            is_installed: false,
            current_version: { version: builtinCollaborationTemplates()[0].document.spec.version },
          },
        ],
        hasMore: false,
        nextCursor: null,
      })
      const store = new CollaborationTemplateStore({
        scope: 'backend:translation',
        ownerId: 7,
        remote: backend,
        persistence: { read: async () => [], write: async () => {} },
      })
      await act(async () => root.render(<CollaborationTemplatePage store={store} locale="en" />))
      await act(async () => {
        await vi.advanceTimersByTimeAsync(200)
      })
      const firstParty = container.ownerDocument.querySelector(
        '[data-testid="template-card-product-lifecycle"]'
      )!
      expect(firstParty.textContent).toContain('Product lifecycle')
      expect(firstParty.textContent).not.toContain('Server title')
      expect(
        container.ownerDocument.querySelector('[data-testid="template-card-42"]')?.textContent ?? ''
      ).toEqual(publisher === 8 ? expect.stringContaining('Server title') : '')
    } finally {
      vi.useRealTimers()
    }
  }
)

it('localizes raw remote detail and download without persisting translated content', async () => {
  vi.useFakeTimers()
  try {
    const backend = remote()
    const record = { ...builtinCollaborationTemplates()[0], id: 42 }
    const old = structuredClone(record)
    old.document.spec.version = '9.0.0'
    vi.mocked(backend.get).mockResolvedValue(record)
    vi.mocked(backend.discover).mockResolvedValue({
      items: [
        {
          id: 42,
          resource_type: 'template',
          name: 'product-lifecycle',
          display_name: 'Server title',
          publisher_user_id: 0,
          publisher_namespace: 'system',
          is_installed: true,
          current_version: { version: builtinCollaborationTemplates()[0].document.spec.version },
        },
      ],
      hasMore: false,
      nextCursor: null,
    })
    const write = vi.fn<(records: TemplateRecord[]) => Promise<void>>(async () => undefined)
    const store = new CollaborationTemplateStore({
      scope: 'backend:remote-translation',
      ownerId: 7,
      remote: backend,
      persistence: { read: async () => [old], write },
    })
    const onUse = vi.fn()
    await act(async () =>
      root.render(<CollaborationTemplatePage store={store} locale="en" onUse={onUse} />)
    )
    await act(async () => {
      await vi.advanceTimersByTimeAsync(200)
    })
    await click('template-details-42')
    expect(container.textContent).toContain('Product lifecycle')
    await click('template-use')
    expect(backend.get).toHaveBeenCalledTimes(2)
    expect(onUse.mock.calls[0][0].document.spec.resources.collaboration.project.name).toBe(
      'Product lifecycle collaboration'
    )
    expect(store.getSnapshot().records.find(item => item.id === 42)?.document).toEqual(
      record.document
    )
    expect(write.mock.calls[0][0][0].document).toEqual(record.document)
  } finally {
    vi.useRealTimers()
  }
})

it('changes language without repeating discovery or account metadata requests', async () => {
  vi.useFakeTimers()
  const backend = remote()
  const store = new CollaborationTemplateStore({
    scope: 'backend:locale',
    ownerId: 7,
    remote: backend,
    persistence: { read: async () => [], write: async () => undefined },
  })
  try {
    await act(async () => root.render(<CollaborationTemplatePage store={store} locale="en" />))
    await act(async () => vi.advanceTimersByTimeAsync(200))
    await act(async () => root.render(<CollaborationTemplatePage store={store} locale="zh-CN" />))
    await act(async () => vi.advanceTimersByTimeAsync(200))
    expect(backend.discover).toHaveBeenCalledTimes(1)
    expect(backend.list).toHaveBeenCalledTimes(1)
    expect(container.textContent).toContain('产品全流程')
  } finally {
    vi.useRealTimers()
  }
})

it('discards pending details when a new store replaces the same library scope', async () => {
  vi.useFakeTimers()
  const first = pendingRemoteDetail()
  const next = new CollaborationTemplateStore({
    scope: first.store.library.scope,
    ownerId: 7,
    remote: remote(),
    persistence: { read: async () => [], write: async () => undefined },
  })
  try {
    await act(async () =>
      root.render(<CollaborationTemplatePage embedded store={first.store} locale="en" />)
    )
    await act(async () => vi.advanceTimersByTimeAsync(200))
    await click('template-details-42')
    await act(async () =>
      root.render(<CollaborationTemplatePage embedded store={next} locale="en" />)
    )
    expect(
      container.querySelector<HTMLButtonElement>('[data-testid="template-import-open"]')?.disabled
    ).toBe(false)
    await act(async () => first.resolve(first.record))
    expect(container.querySelector('[data-testid="template-inline-detail"]')).toBeNull()
  } finally {
    vi.useRealTimers()
  }
})
