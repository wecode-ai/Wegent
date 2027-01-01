// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import '@testing-library/jest-dom'
import { render, screen } from '@testing-library/react'

import { QuickPhraseList } from '@/features/tasks/components/chat/quick-launch/QuickPhraseList'
import { makeLauncher } from './quickLaunchFixtures'

describe('QuickPhraseList', () => {
  test('renders preset titles without prompt secondary text', () => {
    const launcher = makeLauncher({
      inputPresets: [
        {
          id: 'review-change',
          title: 'Review change',
          prompt: 'Please review the current code change',
        },
      ],
    })
    render(<QuickPhraseList launcher={launcher} onBack={jest.fn()} onPresetSelect={jest.fn()} />)

    expect(screen.getByTestId('quick-phrase-0')).toHaveTextContent('Review change')
    expect(screen.getByTestId('quick-phrase-0')).not.toHaveTextContent(
      'Please review the current code change'
    )
  })
})
