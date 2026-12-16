import { afterEach, expect, test, vi } from 'vitest'
import { runDesktopControlClient } from './automation'

afterEach(() => {
  document.body.replaceChildren()
  vi.unstubAllGlobals()
  vi.restoreAllMocks()
})

test.each([
  ['button', 'button'],
  ['select', 'select'],
  ['button', 'select'],
  ['select', 'button'],
] as const)('selects the live %s -> %s layout in one renderer command', async (before, after) => {
  const surface = document.createElement('section')
  surface.dataset.testid = 'responsive-project'
  document.body.append(surface)
  const changed = vi.fn()
  const mount = (layout: 'button' | 'select') => {
    surface.innerHTML =
      layout === 'select'
        ? '<select data-testid="view-select"><option value="board">Board</option><option value="manage">Manage</option></select>'
        : '<button data-testid="view-manage">Manage</button>'
    const control = surface.firstElementChild as HTMLElement
    vi.spyOn(control, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 30))
    control.addEventListener(layout === 'select' ? 'change' : 'click', changed)
  }
  mount(before)
  const results: Array<{ ok: boolean; value?: string }> = []
  let polls = 0
  vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
    if (url.includes('/commands?')) {
      if (++polls > 1) return new Response(null, { status: 410 })
      // ResizeObserver has replaced the old layout before the command reaches the renderer.
      if (before !== after) mount(after)
      return Response.json({
        id: 'responsive-navigation',
        action: 'chooseWhenEnabled',
        selector:
          '[data-testid="responsive-project"] [data-testid="view-select"], [data-testid="responsive-project"] [data-testid="view-manage"]',
        value: 'manage',
        visible: true,
      })
    }
    if (url.endsWith('/results')) results.push(JSON.parse(String(options?.body)))
    return Response.json({})
  })
  await runDesktopControlClient('http://127.0.0.1:43111', 'main')
  expect(results).toEqual([expect.objectContaining({ ok: true, value: 'Manage' })])
  expect(changed).toHaveBeenCalledOnce()
  if (after === 'select')
    expect((surface.firstElementChild as HTMLSelectElement).value).toBe('manage')
})

test('accepts a static current page only for the requested target and rejects unavailable options', async () => {
  const surface = document.createElement('section')
  surface.innerHTML =
    '<div data-testid="not-control">Manage</div><select data-testid="missing-option"><option value="board">Board</option></select><span data-testid="current" aria-current="page">Manage</span>'
  document.body.append(surface)
  for (const control of surface.children) {
    vi.spyOn(control, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 30))
  }
  const results: Array<{ ok: boolean; error?: string }> = []
  const choices = [
    { id: 'not-control' },
    { id: 'missing-option' },
    { id: 'current', target: '[data-testid="other"]' },
    { id: 'current', target: '[data-testid="current"][aria-current="page"]' },
  ]
  let polls = 0
  vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
    if (url.includes('/commands?')) {
      const choice = choices[polls++]
      if (!choice) return new Response(null, { status: 410 })
      const { id, target } = choice
      return Response.json({
        id: String(polls),
        action: 'chooseWhenEnabled',
        selector: `[data-testid="${id}"]`,
        target,
        value: 'manage',
      })
    }
    if (url.endsWith('/results')) results.push(JSON.parse(String(options?.body)))
    return Response.json({})
  })
  await runDesktopControlClient('http://127.0.0.1:43111', 'main')
  expect(results.map(result => result.ok)).toEqual([false, false, false, true])
  expect(results[0].error).toContain('Choice target must be a select or button element')
  expect(results[1].error).toContain('Unable to find select option')
})

test.each([true, false])(
  'verifies the selected view after selection replaces the control (accepted=%s)',
  async accepted => {
    const select = document.createElement('select')
    select.innerHTML = '<option value="board">Board</option><option value="table">Table</option>'
    document.body.append(select)
    vi.spyOn(select, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 30))
    select.addEventListener('change', () => {
      const tab = document.createElement('button')
      tab.dataset.testid = 'view-table'
      if (accepted) tab.setAttribute('aria-current', 'page')
      vi.spyOn(tab, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 100, 30))
      select.replaceWith(tab)
    })

    const results: Array<{ ok: boolean; value?: string; error?: string }> = []
    let polls = 0
    vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
      if (url.includes('/commands?')) {
        if (++polls > 1) return new Response(null, { status: 410 })
        return Response.json({
          id: 'replace-navigation',
          action: 'chooseWhenEnabled',
          selector: 'select',
          target: '[data-testid="view-table"][aria-current="page"]',
          value: 'table',
          timeoutMs: 60,
        })
      }
      if (url.endsWith('/results')) results.push(JSON.parse(String(options?.body)))
      return Response.json({})
    })

    await runDesktopControlClient('http://127.0.0.1:43111', 'main')
    expect(results).toEqual([
      accepted
        ? expect.objectContaining({ ok: true, value: 'Table' })
        : expect.objectContaining({ ok: false, error: expect.stringContaining('connected=false') }),
    ])
  }
)

test('scrolls the rendered replacement when the first matching activity is hidden', async () => {
  const surface = document.createElement('section')
  surface.setAttribute('aria-hidden', 'true')
  surface.innerHTML = '<article data-testid="issue-activity">Public conclusion</article>'
  document.body.append(surface)

  const firstRead = Promise.withResolvers<void>()
  const getComputedStyle = window.getComputedStyle.bind(window)
  vi.spyOn(window, 'getComputedStyle').mockImplementation(element => {
    if (element === surface) firstRead.resolve()
    return getComputedStyle(element)
  })
  const results: Array<{ ok: boolean; value?: string }> = []
  let polls = 0
  vi.stubGlobal('fetch', async (url: string, options?: RequestInit) => {
    if (url.includes('/commands?')) {
      if (++polls > 1) return new Response(null, { status: 410 })
      return Response.json({
        id: 'scroll-issue-activity',
        action: 'scrollIntoView',
        selector: '[data-testid="issue-activity"]',
        visible: true,
        timeoutMs: 500,
      })
    }
    if (url.endsWith('/results')) results.push(JSON.parse(String(options?.body)))
    return Response.json({})
  })
  const running = runDesktopControlClient('http://127.0.0.1:43111', 'main')
  await firstRead.promise
  const activity = document.createElement('article')
  activity.dataset.testid = 'issue-activity'
  activity.textContent = 'Public conclusion'
  activity.scrollIntoView = vi.fn()
  vi.spyOn(activity, 'getBoundingClientRect').mockReturnValue(
    new DOMRect(0, window.innerHeight + 20, 100, 30)
  )
  surface.replaceWith(activity)

  await running
  expect(activity.scrollIntoView).toHaveBeenCalledExactlyOnceWith({
    block: 'center',
    inline: 'nearest',
  })
  expect(results).toEqual([expect.objectContaining({ ok: true, value: 'Public conclusion' })])
})
