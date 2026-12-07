import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { AITableMemberEditor } from './AITableMemberEditor'

describe('AITable member editing', () => {
  it('writes a single-select member as an array of DingTalk IDs', async () => {
    const save = vi.fn().mockResolvedValue(undefined)
    const close = vi.fn()
    render(
      <AITableMemberEditor
        value={[{ user_id: 'old-user', corp_id: 'ding-org', name: 'Original member' }]}
        multiple={false}
        onSave={save}
        onCancel={close}
      />
    )

    fireEvent.change(screen.getByTestId('aitable-member-user-id'), {
      target: { value: 'next-user' },
    })
    fireEvent.click(screen.getByTestId('aitable-member-add'))
    fireEvent.click(screen.getByTestId('aitable-member-save'))

    await waitFor(() => expect(close).toHaveBeenCalledOnce())
    expect(save).toHaveBeenCalledWith([{ userId: 'next-user', corpId: 'ding-org' }])
  })

  it('retains a cross-organization reference when adding a member', async () => {
    const save = vi.fn().mockResolvedValue(undefined)
    render(
      <AITableMemberEditor
        value={[{ userRef: 'ur_existing', name: 'External member' }]}
        multiple
        onSave={save}
        onCancel={() => {}}
      />
    )

    fireEvent.change(screen.getByTestId('aitable-member-user-id'), {
      target: { value: 'new-user' },
    })
    fireEvent.change(screen.getByTestId('aitable-member-corp-id'), {
      target: { value: 'ding-org' },
    })
    fireEvent.click(screen.getByTestId('aitable-member-add'))
    fireEvent.click(screen.getByTestId('aitable-member-save'))

    await waitFor(() =>
      expect(save).toHaveBeenCalledWith([
        { userRef: 'ur_existing' },
        { userId: 'new-user', corpId: 'ding-org' },
      ])
    )
  })
})
