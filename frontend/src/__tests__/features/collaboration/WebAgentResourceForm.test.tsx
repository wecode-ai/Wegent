// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import '@testing-library/jest-dom'
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'

import { apiClient } from '@/apis/client'
import { modelApis } from '@/apis/models'
import { fetchUnifiedSkillsList } from '@/apis/skills'
import { WebAgentResourceForm } from '@/features/collaboration/WebAgentResourceForm'

const mockTranslate = (key: string, fallback?: string) => fallback || key

jest.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({ t: mockTranslate, getCurrentLanguage: () => 'zh-CN' }),
}))

jest.mock('@/apis/client', () => ({
  apiClient: {
    get: jest.fn(),
    post: jest.fn(),
  },
}))

jest.mock('@/apis/models', () => ({
  modelApis: {
    getUnifiedModels: jest.fn(),
  },
}))

jest.mock('@/apis/skills', () => ({
  fetchUnifiedSkillsList: jest.fn(),
}))

describe('WebAgentResourceForm', () => {
  beforeEach(() => {
    jest.clearAllMocks()
    jest.mocked(fetchUnifiedSkillsList).mockResolvedValue([
      {
        id: 7,
        name: 'review',
        namespace: 'default',
        description: 'Review code',
        displayName: 'Code review',
        is_active: true,
        is_public: false,
        user_id: 1,
      },
    ])
    jest.mocked(apiClient.get).mockResolvedValue({
      items: [
        {
          apiVersion: 'wegent.io/v1',
          kind: 'InstalledPlugin',
          metadata: { name: 'company-mail' },
          spec: {
            source: {
              type: 'marketplace',
              providerKey: 'wegent',
              pluginKey: 'company-mail',
              marketplace: 'official',
            },
            displayName: 'Company Mail',
            description: '',
            installState: 'installed',
            enabled: true,
            manifest: {},
            components: {},
          },
          status: { state: 'Available' },
        },
      ],
    })
    jest
      .mocked(apiClient.post)
      .mockResolvedValueOnce({ id: 31 })
      .mockResolvedValueOnce({
        id: 41,
        name: 'code-review-agent',
        displayName: '代码评审',
      } as never)
  })

  it('uses the shared form and submits the public profile, skills, and plugins', async () => {
    const onCreated = jest.fn().mockResolvedValue(undefined)
    const user = userEvent.setup()

    render(
      <WebAgentResourceForm
        namespace="default"
        onClose={jest.fn()}
        onCreated={onCreated}
        ownerOptions={[
          { namespace: 'default', label: '个人空间' },
          { namespace: 'engineering', label: 'Engineering' },
        ]}
        workspaceName="我的空间"
      />
    )

    expect(screen.queryByTestId('web-agent-model')).not.toBeInTheDocument()
    expect(screen.getByTestId('web-agent-resource-creator')).toHaveAttribute(
      'data-agent-form',
      'shared'
    )
    expect(screen.getByTestId('web-agent-resource-creator')).toHaveClass('max-w-[800px]')
    expect(screen.queryByTestId('web-agent-skills-add')).not.toBeInTheDocument()
    expect(screen.queryByTestId('web-agent-resource-name')).not.toBeInTheDocument()
    expect(screen.getByTestId('web-agent-runtime')).toHaveTextContent('Codex')
    expect(screen.getByText('跟随运行设备')).toBeInTheDocument()
    const owner = screen.getByTestId('web-agent-owner')
    expect(owner).toHaveTextContent('个人空间')
    fireEvent.click(owner)
    fireEvent.click(await screen.findByRole('option', { name: 'Engineering' }))
    expect(modelApis.getUnifiedModels).not.toHaveBeenCalled()
    expect(fetchUnifiedSkillsList).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('web-agent-resource-creator-advanced-toggle'))
    fireEvent.click(screen.getByTestId('web-agent-capability-mode-manual'))
    expect(screen.getByTestId('web-agent-skills-add')).toBeInTheDocument()

    fireEvent.change(screen.getByTestId('web-agent-display-name'), {
      target: { value: '代码评审' },
    })
    fireEvent.change(screen.getByTestId('web-agent-description'), {
      target: { value: '  检查代码质量  ' },
    })
    fireEvent.click(screen.getByTestId('web-agent-category'))
    fireEvent.click(await screen.findByRole('option', { name: '研发与测试' }))
    await waitFor(() => expect(screen.getByTestId('web-agent-resource-create')).toBeEnabled())
    fireEvent.click(screen.getByTestId('web-agent-skills-add'))
    fireEvent.click(await screen.findByTestId('web-agent-skill-7'))
    await user.click(screen.getByTestId('web-agent-plugins-add'))
    await user.click(await screen.findByRole('checkbox', { name: /Company Mail/ }))
    expect(
      within(screen.getByTestId('web-agent-plugins')).getByText('Company Mail')
    ).toBeInTheDocument()
    fireEvent.click(screen.getByTestId('web-agent-resource-create'))

    await waitFor(() =>
      expect(apiClient.post).toHaveBeenCalledWith(
        '/bots',
        expect.objectContaining({
          name: expect.stringMatching(/^agent-[a-z0-9]+-[a-z0-9]{6}-bot$/),
          namespace: 'engineering',
          capability_mode: 'manual',
          shell_name: 'Codex',
          agent_config: {},
          execution_policy: { mode: 'user_select' },
          model_policy: { mode: 'user_select' },
          target_group_names: ['engineering'],
          plugins: [
            {
              id: 'company-mail@official',
              pluginName: 'company-mail',
              marketplaceId: 'official',
              displayName: 'Company Mail',
            },
          ],
          skills: ['review'],
        })
      )
    )
    expect(apiClient.post).toHaveBeenCalledWith(
      '/teams',
      expect.objectContaining({
        name: expect.stringMatching(/^agent-[a-z0-9]+-[a-z0-9]{6}$/),
        displayName: '代码评审',
        description: '检查代码质量',
        collaboration_category: 'dev',
        bind_mode: ['code', 'task'],
        namespace: 'engineering',
      })
    )
    expect(onCreated).toHaveBeenCalledWith({
      name: '代码评审',
      teamId: 41,
    })
  })
})
