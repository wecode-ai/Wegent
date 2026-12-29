// @vitest-environment jsdom
import { act } from 'react'
import { createRoot } from 'react-dom/client'
import { expect, it, vi } from 'vitest'
import { ProjectMemberDispatch } from './ProjectMemberDispatch'

it('reconciles an uncertain delivery with the original recipients and intent', async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      disconnect() {}
      unobserve() {}
    }
  )
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  const get = (id: string) => {
    const result = document.querySelector<HTMLElement>('[data-testid="' + id + '"]')
    if (!result) throw new Error('Missing control ' + id)
    return result
  }
  const click = async (id: string) => act(async () => get(id).click())
  const dispatch = vi
    .fn()
    .mockRejectedValueOnce(new Error('Lost receipt'))
    .mockResolvedValueOnce({ rootIssueId: 'root' })
  const onCreated = vi.fn()
  try {
    await act(async () =>
      root.render(
        <ProjectMemberDispatch
          projectId="proj"
          locale="en"
          members={[1, 2].map(user_id => ({
            user_id,
            id: user_id,
            role: 'Developer',
            user_name: 'Ada',
            email: user_id + '@example.com',
          }))}
          dispatch={dispatch}
          onCreated={onCreated}
        />
      )
    )
    await click('project-member-dispatch')
    await act(async () => {
      const goal = get('project-dispatch-goal')
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(
        goal,
        'Prepare'
      )
      goal.dispatchEvent(new Event('input', { bubbles: true }))
    })
    await click('project-dispatch-recipients')
    await click('project-dispatch-recipients-option-1')
    await click('project-dispatch-recipients-option-2')
    await act(async () => {
      get('project-dispatch-recipients-search').dispatchEvent(
        new KeyboardEvent('keydown', {
          key: 'Escape',
          bubbles: true,
          cancelable: true,
        })
      )
    })
    await click('project-dispatch-confirm')
    expect(onCreated).not.toHaveBeenCalled()
    expect(get('project-dispatch-goal')).toHaveProperty('disabled', true)
    expect(get('project-dispatch-confirm').textContent).toContain('Retry')
    await click('project-dispatch-confirm')
    expect(dispatch.mock.calls[1]).toEqual(dispatch.mock.calls[0])
    expect(dispatch.mock.calls[1][1]).toMatchObject({
      intentId: expect.any(String),
      assignments: [
        { userId: 1, brief: 'Prepare' },
        { userId: 2, brief: 'Prepare' },
      ],
    })
    expect(onCreated).toHaveBeenCalledWith('root')
  } finally {
    await act(async () => root.unmount())
    container.remove()
    vi.unstubAllGlobals()
  }
})
