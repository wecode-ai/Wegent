// SPDX-FileCopyrightText: 2026 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type {
  KnowledgeBase,
  AllGroupedKnowledgeResponse,
  KnowledgeBaseWithGroupInfo,
} from '@/types/knowledge'

function initialPage() {
  return {
    params: new URLSearchParams(),
    pathname: '/knowledge',
    user: { id: 1 },
    scope: 'backend:session-1',
  }
}

export const mockPage = initialPage()

export const mockPush = jest.fn()
const mockReplace = jest.fn()
const mockT = (key: string, options?: { count?: number }) =>
  options?.count === undefined ? key : `${key}: ${options.count}`

jest.mock('next/navigation', () => ({
  useRouter: () => ({ push: mockPush, replace: mockReplace }),
  useSearchParams: () => mockPage.params,
  usePathname: () => mockPage.pathname,
}))

jest.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({ t: mockT, i18n: { language: 'en' } }),
}))

jest.mock('@/features/common/UserContext', () => ({ useUser: () => ({ user: mockPage.user }) }))

jest.mock('@/apis/client', () => ({
  __esModule: true,
  ApiError: class extends Error {},
  default: { getCacheScope: () => mockPage.scope },
}))

jest.mock('@/apis/knowledge-base', () => ({ knowledgeBaseApi: { getAllGrouped: jest.fn() } }))

jest.mock('@/apis/groups', () => ({
  searchGroups: jest.fn(async () => ({ items: [] })),
  listGroups: jest.fn(async () => ({
    items: [
      { name: 'team', my_role: 'Owner' },
      { name: 'company', my_role: 'Owner' },
    ],
  })),
}))

jest.mock('@/features/tasks/service/teamService', () => ({
  teamService: { getTeams: () => new Promise(() => {}) },
}))

jest.mock('@/lib/runtime-config', () => ({
  getRuntimeConfigSync: () => ({ enableCodeWiki: true }),
}))

jest.mock('@/features/knowledge/document/hooks/useAdvancedKnowledgeMode', () => ({
  ...jest.requireActual('@/features/knowledge/document/hooks/useAdvancedKnowledgeMode'),
  useAdvancedKnowledgeMode: () => ({
    showAdvancedKnowledge: true,
    setShowAdvancedKnowledge: jest.fn(),
  }),
}))

jest.mock('@/features/knowledge/code-wiki/CodeWikiReader', () => ({
  CodeWikiReader: ({
    wiki,
    canConfigure,
    onConfigure,
  }: {
    wiki: KnowledgeBase
    canConfigure: boolean
    onConfigure: () => void
  }) => (
    <div data-testid="mock-code-wiki-reader">
      {wiki.name}
      {canConfigure && (
        <button data-testid="open-code-wiki-config" onClick={onConfigure}>
          Configure
        </button>
      )}
    </div>
  ),
}))

jest.mock('@/apis/code-wiki', () => ({
  codeWikiApi: { create: jest.fn(), configureScheduledUpdate: jest.fn() },
}))

export const defaultKb: KnowledgeBase = {
  id: 7,
  name: 'Docs',
  description: null,
  user_id: 1,
  namespace: 'default',
  document_count: 0,
  is_active: true,
  summary_enabled: false,
  kb_type: 'classic',
  max_calls_per_conversation: 10,
  exempt_calls_before_check: 5,
  created_at: '2026-11-04T00:00:00Z',
  updated_at: '2026-11-04T00:00:00Z',
}

export function resetPage(row: KnowledgeBaseWithGroupInfo): AllGroupedKnowledgeResponse {
  localStorage.clear()
  jest.clearAllMocks()
  Object.assign(mockPage, initialPage())
  return {
    personal: { created_by_me: [row], shared_with_me: [] },
    groups: [],
    organization: {
      namespace: 'company',
      display_name: 'Company',
      kb_count: 0,
      knowledge_bases: [],
    },
    summary: { total_count: 1, personal_count: 1, group_count: 0, organization_count: 0 },
  }
}
