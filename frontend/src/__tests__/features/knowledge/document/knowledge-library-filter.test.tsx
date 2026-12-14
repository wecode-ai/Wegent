// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import { useState } from 'react'
import type { KnowledgeLevel } from '@/types/knowledge'
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { KnowledgeLibraryFilter } from '@/features/knowledge/document/components/KnowledgeLibraryFilter'

jest.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}))

const counts = { personalCount: 1, organizationCount: 2, companyCount: 0 }

it.each([false, true])(
  'offers exactly three levels including empty levels (mobile=%s)',
  async mobile => {
    const changed = jest.fn()
    function Filter() {
      const [value, setValue] = useState<KnowledgeLevel | null>(null)
      return (
        <KnowledgeLibraryFilter
          {...counts}
          mobile={mobile}
          value={value}
          onValueChange={next => {
            changed(next)
            setValue(next)
          }}
        />
      )
    }
    render(<Filter />)
    const user = userEvent.setup()
    await user.click(screen.getByTestId('knowledge-team-filter'))
    expect(screen.getAllByRole('option')).toHaveLength(4)
    expect(screen.getByTestId('knowledge-space-count-personal')).toHaveTextContent('1')
    expect(screen.getByTestId('knowledge-space-count-organization')).toHaveTextContent('2')
    expect(screen.getByTestId('knowledge-space-count-company')).toHaveTextContent('0')
    await user.click(screen.getByTestId('knowledge-space-option-organization'))
    expect(changed).toHaveBeenLastCalledWith('organization')
    expect(screen.getByTestId('knowledge-team-filter')).toHaveTextContent(
      'document.navigation.organizationLevel2'
    )
    await user.click(screen.getByTestId('knowledge-team-filter'))
    await user.click(screen.getByTestId('knowledge-team-option-all'))
    expect(changed).toHaveBeenLastCalledWith(null)
  }
)

it('shows four fixed options without a search field and updates counts in place', async () => {
  const props = { ...counts, mobile: false, value: null, onValueChange: jest.fn() }
  const { rerender } = render(<KnowledgeLibraryFilter {...props} />)
  await userEvent.setup().click(screen.getByTestId('knowledge-team-filter'))
  expect(screen.getAllByRole('option')).toHaveLength(4)
  expect(screen.queryByRole('textbox')).not.toBeInTheDocument()
  rerender(<KnowledgeLibraryFilter {...props} organizationCount={3} />)
  expect(screen.getByTestId('knowledge-space-count-organization')).toHaveTextContent('3')
})

it('selects personal and company levels without requiring a group identity', async () => {
  const changed = jest.fn()
  render(<KnowledgeLibraryFilter {...counts} mobile value={null} onValueChange={changed} />)
  const user = userEvent.setup()
  await user.click(screen.getByTestId('knowledge-team-filter'))
  await user.click(screen.getByTestId('knowledge-space-option-personal'))
  expect(changed).toHaveBeenLastCalledWith('personal')
  await user.click(screen.getByTestId('knowledge-team-filter'))
  await user.click(screen.getByTestId('knowledge-space-option-company'))
  expect(changed).toHaveBeenLastCalledWith('company')
})

it('returns focus to the trigger after Escape', async () => {
  render(<KnowledgeLibraryFilter {...counts} mobile value={null} onValueChange={jest.fn()} />)
  const user = userEvent.setup()
  await user.click(screen.getByTestId('knowledge-team-filter'))
  await user.keyboard('{Escape}')
  await waitFor(() => expect(screen.getByTestId('knowledge-team-filter')).toHaveFocus())
  await user.click(screen.getByTestId('knowledge-team-filter'))
  expect(screen.getAllByRole('option')).toHaveLength(4)
})
