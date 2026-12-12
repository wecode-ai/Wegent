// SPDX-FileCopyrightText: 2026 Weibo, Inc.
// SPDX-License-Identifier: Apache-2.0

import '@testing-library/jest-dom'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { getKnowledgeCatalogPage, type KnowledgeCatalogRow } from '@/apis/knowledge'
import { registerKnowledgeLevelSources } from '@/features/knowledge/knowledgeLevelSources'
import { KnowledgeBaseMultiSelector } from '@/features/settings/components/knowledge/KnowledgeBaseMultiSelector'

jest.mock('@/apis/knowledge', () => ({ getKnowledgeCatalogPage: jest.fn() }))
let mockUserId: number | undefined
let mockIsMobile = false
jest.mock('@/features/layout/hooks/useMediaQuery', () => ({ useIsMobile: () => mockIsMobile }))
jest.mock('@/features/common/UserContext', () => ({
  useUser: () => ({ user: mockUserId === undefined ? null : { id: mockUserId } }),
}))
jest.mock('@/hooks/useTranslation', () => ({
  useTranslation: (namespace = 'common') => ({
    t: (key: string, fallback?: unknown) => {
      const labels: Record<string, string> = {
        'knowledge:document.navigation.personalOwnership': '个人',
        'knowledge:document.navigation.organizationLevel': '组织',
        'knowledge:document.navigation.companyOwnership': '公司',
      }
      return (
        labels[key.includes(':') ? key : `${namespace}:${key}`] ??
        (typeof fallback === 'string' ? fallback : key)
      )
    },
  }),
}))
const ownedTeam = {
  id: 72,
  name: 'Owned team library',
  namespace: 'source',
  user_id: 1,
  description: null,
  document_count: 0,
  kb_type: 'notebook',
  created_at: '2026-11-01T00:00:00Z',
  updated_at: '2026-11-01T00:00:00Z',
  group_id: 'source',
  group_name: 'Source team',
  group_type: 'group',
  my_role: 'Developer',
}
beforeEach(() => {
  mockUserId = 1
  jest.mocked(getKnowledgeCatalogPage).mockResolvedValue({
    items: [
      {
        ...ownedTeam,
        kb_type: 'notebook',
        namespace_level: 'group',
        namespace_display_name: 'Source team',
      },
    ],
    total: 1,
    returned_count: 1,
    limit: 50,
    offset: 0,
    has_more: false,
    space_counts: {},
    organization_count: 0,
  })
  Object.defineProperty(window, 'matchMedia', {
    configurable: true,
    value: jest.fn((media: string) => ({
      matches: mockIsMobile,
      media,
      addEventListener: jest.fn(),
      removeEventListener: jest.fn(),
    })),
  })
})

afterEach(() => {
  mockUserId = undefined
  mockIsMobile = false
  jest.mocked(getKnowledgeCatalogPage).mockReset()
  registerKnowledgeLevelSources([])
})

it('allows that library in team agent and bot configuration without personal sources', async () => {
  const change = jest.fn()
  render(
    <KnowledgeBaseMultiSelector
      value={[]}
      onChange={change}
      allowedSources={['group', 'organization']}
      allowedGroupNamespaces={['source']}
    />
  )
  const user = userEvent.setup()
  const trigger = screen.getByTestId('default-knowledge-base-trigger')
  await user.click(trigger)
  await user.click(await screen.findByTestId('default-knowledge-base-option-72'))
  expect(change).not.toHaveBeenCalled()
  await user.keyboard('{Escape}')
  expect(screen.queryByTestId('default-knowledge-base-popover')).not.toBeInTheDocument()
  expect(trigger).toHaveFocus()
  await user.click(trigger)
  const row = await screen.findByTestId('default-knowledge-base-option-72')
  expect(row).not.toBeChecked()
  await user.click(row)
  expect(row).toBeChecked()
  await user.click(screen.getByTestId('default-knowledge-base-done'))
  expect(change).toHaveBeenCalledWith([{ id: 72, name: 'Owned team library' }])
})

it('keeps one row per library when a later catalog page overlaps', async () => {
  const catalog = jest.mocked(getKnowledgeCatalogPage)
  const first = {
    ...ownedTeam,
    kb_type: 'notebook' as const,
    namespace_level: 'group' as const,
    namespace_display_name: 'Source team',
  }
  const page = {
    items: [first],
    total: 2,
    returned_count: 1,
    limit: 1,
    offset: 0,
    has_more: true,
    space_counts: {},
    organization_count: 0,
  }
  catalog.mockResolvedValueOnce(page).mockResolvedValueOnce({
    ...page,
    items: [first, { ...first, id: 73, name: 'Another library' }],
    offset: 1,
    returned_count: 2,
    has_more: false,
  })
  render(<KnowledgeBaseMultiSelector value={[]} onChange={jest.fn()} />)
  const user = userEvent.setup()
  await user.click(screen.getByTestId('default-knowledge-base-trigger'))
  await user.click(await screen.findByTestId('default-knowledge-base-more'))
  expect(await screen.findByTestId('default-knowledge-base-option-73')).toBeInTheDocument()
  expect(screen.getAllByTestId('default-knowledge-base-option-72')).toHaveLength(1)
  expect(catalog).toHaveBeenLastCalledWith(
    expect.objectContaining({ include_counts: false }),
    1,
    expect.any(AbortSignal)
  )
})

it.each([false, true])('keeps selection across level filters (mobile: %s)', async isMobile => {
  mockIsMobile = isMobile
  mockUserId = 1
  registerKnowledgeLevelSources([
    { key: 'personal', labelKey: 'document.navigation.personalOwnership', allowedBy: ['personal'] },
    {
      key: 'organization',
      labelKey: 'document.navigation.organizationLevel',
      allowedBy: ['personal', 'group'],
    },
    {
      key: 'company',
      labelKey: 'document.navigation.companyOwnership',
      allowedBy: ['organization'],
    },
  ])
  const team: KnowledgeCatalogRow = {
    ...ownedTeam,
    kb_type: 'notebook',
    namespace_level: 'group',
    namespace_display_name: 'Platform workspace',
    knowledge_level: 'organization',
    organization_name: 'Platform team',
  }
  const shared: KnowledgeCatalogRow = {
    ...team,
    id: 73,
    name: 'Shared personal-space library',
    namespace: 'default',
    namespace_level: 'personal',
    namespace_display_name: null,
    organization_name: null,
  }
  const personal: KnowledgeCatalogRow = {
    ...shared,
    id: 74,
    name: 'Personal library',
    knowledge_level: 'personal',
  }
  jest.mocked(getKnowledgeCatalogPage).mockImplementation(async ({ level }) => {
    const items = [team, shared, personal].filter(item => !level || item.knowledge_level === level)
    return {
      items,
      total: items.length,
      returned_count: items.length,
      limit: 50,
      offset: 0,
      has_more: false,
      space_counts: {},
      organization_count: 0,
    }
  })
  const change = jest.fn()
  render(<KnowledgeBaseMultiSelector value={[]} onChange={change} />)
  const user = userEvent.setup()
  await user.click(screen.getByTestId('default-knowledge-base-trigger'))
  const personalRow = await screen.findByTestId('default-knowledge-base-option-74')
  expect(within(personalRow).getByText('个人', { exact: true })).toBeTruthy()
  fireEvent.click(personalRow)
  if (isMobile) {
    const filter = screen.getByTestId('default-knowledge-base-space-filter')
    expect(filter).toHaveValue('')
    expect(filter).toHaveClass('h-11', 'appearance-none')
    expect(within(filter).getByRole('option', { name: '公司' })).toBeInTheDocument()
    const organization = within(filter).getByRole<HTMLOptionElement>('option', { name: '组织' })
    fireEvent.change(filter, { target: { value: organization.value } })
  } else {
    expect(screen.getByTestId('default-knowledge-base-level-company')).toHaveTextContent('公司')
    await user.click(screen.getByTestId('default-knowledge-base-level-organization'))
    expect(screen.getByTestId('default-knowledge-base-level-organization')).toHaveAttribute(
      'aria-pressed',
      'true'
    )
  }
  await waitFor(() => {
    expect(getKnowledgeCatalogPage).toHaveBeenLastCalledWith(
      expect.objectContaining({ level: 'organization' }),
      expect.anything(),
      expect.anything()
    )
  })
  const sharedRow = await screen.findByTestId('default-knowledge-base-option-73')
  expect(within(sharedRow).getByText('组织', { exact: true })).toBeTruthy()
  expect(within(sharedRow).queryByText('个人', { exact: true })).toBeNull()
  const teamRow = await screen.findByTestId('default-knowledge-base-option-72')
  expect(
    within(teamRow).getByText('组织 · Platform team · Platform workspace', { exact: true })
  ).toBeTruthy()
  expect(within(teamRow).queryByText('群组', { exact: true })).toBeNull()
  expect(within(teamRow).queryByText('Platform workspace', { exact: true })).toBeNull()
  expect(screen.queryByTestId('default-knowledge-base-option-74')).toBeNull()
  fireEvent.click(teamRow)
  expect(teamRow).toBeChecked()
  fireEvent.click(teamRow)
  expect(teamRow).not.toBeChecked()
  fireEvent.click(sharedRow)
  expect(sharedRow).toBeChecked()
  if (isMobile) {
    fireEvent.change(screen.getByTestId('default-knowledge-base-space-filter'), {
      target: { value: '' },
    })
    expect(await screen.findByTestId('default-knowledge-base-option-74')).toBeChecked()
    expect(screen.getByTestId('default-knowledge-base-option-73')).toBeChecked()
    expect(jest.mocked(getKnowledgeCatalogPage).mock.lastCall?.[0]).not.toHaveProperty('level')
  }
  expect(change).not.toHaveBeenCalled()
  fireEvent.click(screen.getByTestId('default-knowledge-base-done'))
  expect(change).toHaveBeenLastCalledWith([
    { id: personal.id, name: personal.name },
    { id: shared.id, name: shared.name },
  ])
})

it('only offers and validates company libraries for public bots with registered levels', async () => {
  mockUserId = 1
  registerKnowledgeLevelSources([
    { key: 'company', labelKey: 'level.company', allowedBy: ['personal', 'group', 'organization'] },
  ])
  const company: KnowledgeCatalogRow = {
    ...ownedTeam,
    kb_type: 'notebook',
    id: 73,
    name: 'Company library',
    namespace: 'acme-corp',
    namespace_level: 'organization',
    namespace_display_name: 'Acme Corp',
    knowledge_level: 'company',
  }
  const personal: KnowledgeCatalogRow = {
    ...company,
    id: 74,
    name: 'Personal library',
    namespace: 'default',
    namespace_level: 'personal',
    namespace_display_name: null,
    knowledge_level: 'personal',
  }
  const retained = { ...personal, id: 75, name: 'Previously selected personal library' }
  jest.mocked(getKnowledgeCatalogPage).mockImplementation(async filters => {
    const items = [company, personal, retained].filter(
      row =>
        (!filters.space_level || row.namespace_level === filters.space_level) &&
        (!filters.candidate_ids || filters.candidate_ids.includes(row.id))
    )
    return {
      items,
      total: items.length,
      returned_count: items.length,
      limit: 50,
      offset: 0,
      has_more: false,
      space_counts: {},
      organization_count: 1,
    }
  })

  const change = jest.fn()
  const retainedRef = { id: retained.id, name: retained.name }
  render(
    <KnowledgeBaseMultiSelector
      value={[retainedRef]}
      onChange={change}
      allowedSources={['organization']}
    />
  )
  const user = userEvent.setup()
  await user.click(screen.getByTestId('default-knowledge-base-trigger'))
  const option = await screen.findByText(company.name)
  expect(screen.queryByText(personal.name)).toBeNull()

  const chip = screen.getByTestId(`default-knowledge-base-chip-${retained.id}`)
  await within(chip).findByText('picker.invalidBinding')
  expect(getKnowledgeCatalogPage).toHaveBeenCalledWith(
    expect.objectContaining({ space_level: 'organization', candidate_ids: [retained.id] }),
    expect.anything(),
    expect.anything()
  )
  await user.click(option)
  await user.click(screen.getByTestId('default-knowledge-base-done'))
  expect(change).toHaveBeenLastCalledWith([retainedRef, { id: company.id, name: company.name }])
})
