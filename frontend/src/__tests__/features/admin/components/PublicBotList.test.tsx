// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import '@testing-library/jest-dom'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'

import PublicBotList from '@/features/admin/components/PublicBotList'
import { adminApis } from '@/apis/admin'

const mockToast = jest.fn()

jest.mock('@/hooks/use-toast', () => ({
  useToast: () => ({
    toast: mockToast,
  }),
}))

jest.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}))

jest.mock('@/components/common/UnifiedAddButton', () => {
  function MockUnifiedAddButton({
    children,
    onClick,
  }: {
    children: React.ReactNode
    onClick?: () => void
  }) {
    return <button onClick={onClick}>{children}</button>
  }

  return MockUnifiedAddButton
})

jest.mock('@/components/ui/dialog', () => ({
  Dialog: ({
    open,
    children,
  }: {
    open: boolean
    onOpenChange?: (open: boolean) => void
    children: React.ReactNode
  }) => (open ? <div>{children}</div> : null),
  DialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  DialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@/components/ui/alert-dialog', () => ({
  AlertDialog: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDialogAction: ({ children }: { children: React.ReactNode }) => <button>{children}</button>,
  AlertDialogCancel: ({ children }: { children: React.ReactNode }) => <button>{children}</button>,
  AlertDialogContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDialogDescription: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDialogFooter: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDialogHeader: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  AlertDialogTitle: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@/components/ui/select', () => ({
  Select: ({
    value,
    onValueChange,
    children,
  }: {
    value?: string
    onValueChange?: (value: string) => void
    children: React.ReactNode
  }) => (
    <select
      data-testid="mock-select"
      value={value}
      onChange={event => onValueChange?.(event.target.value)}
    >
      {children}
    </select>
  ),
  SelectContent: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectItem: ({ value, children }: { value: string; children: React.ReactNode }) => (
    <option value={value}>{children}</option>
  ),
  SelectTrigger: ({ children }: { children: React.ReactNode }) => <>{children}</>,
  SelectValue: ({ placeholder }: { placeholder?: string }) => (
    <option value="">{placeholder}</option>
  ),
}))

jest.mock('@/apis/admin', () => ({
  adminApis: {
    getPublicBots: jest.fn(),
    createPublicBot: jest.fn(),
    updatePublicBot: jest.fn(),
    deletePublicBot: jest.fn(),
    getPublicGhosts: jest.fn(),
    getPublicShells: jest.fn(),
    getPublicModels: jest.fn(),
  },
}))

const mockedAdminApis = adminApis as jest.Mocked<typeof adminApis>

const publicBot = {
  id: 10,
  name: 'public-bot',
  namespace: 'default',
  display_name: null,
  json: { spec: { ghostRef: { name: 'shared-public', namespace: 'default' } } },
  is_active: true,
  created_at: '',
  updated_at: '',
  ghost_name: 'shared-public',
  shell_name: null,
  model_name: null,
  system_prompt: null,
  mcp_servers: null,
  skills: null,
  skill_refs: null,
  preload_skills: [],
  preload_skill_refs: null,
  agent_config: null,
  default_knowledge_base_refs: [{ id: 303, name: 'Security Policies' }],
}

describe('PublicBotList raw JSON editor', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    mockedAdminApis.getPublicBots.mockResolvedValue({ total: 1, items: [publicBot] })
    mockedAdminApis.getPublicGhosts.mockResolvedValue({ total: 0, items: [] })
    mockedAdminApis.getPublicShells.mockResolvedValue({ total: 0, items: [] })
    mockedAdminApis.getPublicModels.mockResolvedValue({ total: 0, items: [] })
    mockedAdminApis.createPublicBot.mockResolvedValue(publicBot)
    mockedAdminApis.updatePublicBot.mockResolvedValue(publicBot)
  })

  test('directs admins to the public Ghost when creating a Bot from JSON', async () => {
    render(<PublicBotList />)
    fireEvent.click(await screen.findByText('public_bots.create_bot'))

    expect(screen.getByText('public_bots.form.knowledge_base_hint')).toBeInTheDocument()
    fireEvent.change(screen.getByLabelText('public_bots.form.name *'), {
      target: { value: publicBot.name },
    })
    fireEvent.change(screen.getByLabelText('public_bots.form.config *'), {
      target: { value: JSON.stringify(publicBot.json) },
    })
    fireEvent.click(screen.getByRole('button', { name: 'common.create' }))

    await waitFor(() => {
      expect(mockedAdminApis.createPublicBot).toHaveBeenCalledWith({
        name: publicBot.name,
        namespace: publicBot.namespace,
        json: publicBot.json,
      })
    })
  })

  test('edits Bot JSON without resubmitting the Ghost bindings', async () => {
    render(<PublicBotList />)
    fireEvent.click(await screen.findByTitle('public_bots.edit_bot'))

    expect(screen.getByText('public_bots.form.knowledge_base_hint')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: 'common.save' }))

    await waitFor(() => {
      expect(mockedAdminApis.updatePublicBot).toHaveBeenCalledWith(publicBot.id, {
        json: publicBot.json,
      })
    })
  })
})
