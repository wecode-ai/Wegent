// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import '@testing-library/jest-dom'
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { useState, type ComponentProps } from 'react'

import { registerExternalKnowledgeSource } from '@/features/knowledge/externalKnowledgeSourceRegistry'
import ContextSelectorBase from '@/features/tasks/components/chat/ContextSelector'
import type { ContextItem } from '@/types/context'
import type {
  ExternalKbNode,
  ExternalKnowledgeBase,
  ExternalKnowledgeBaseListResponse,
} from '@/types/external-knowledge'

type ContextSelectorProps = ComponentProps<typeof ContextSelectorBase>

function ContextSelector(props: ContextSelectorProps) {
  return <ContextSelectorBase {...props} />
}

const mockListKnowledgeBases = jest.fn()
const mockGetAllGroupedKnowledgeBases = jest.fn()
const mockGetOrganizationNamespace = jest.fn()
const mockUseKnowledgeBaseOptions = jest.fn()
const mockListFakeKnowledgeBases = jest.fn()
const mockListFakeNodes = jest.fn()
const paginationPhases: { phase: string; elapsedMs: number }[] = []

afterEach(() => {
  if (paginationPhases.length > 0) {
    console.info('External knowledge pagination phases', paginationPhases)
    paginationPhases.length = 0
  }
})

function deferredKnowledgeBasePage() {
  let resolve!: (response: ExternalKnowledgeBaseListResponse) => void
  const promise = new Promise<ExternalKnowledgeBaseListResponse>(resolvePromise => {
    resolve = resolvePromise
  })
  return { promise, resolve }
}

const mockT = (key: string, fallback?: string | Record<string, unknown>) =>
  typeof fallback === 'string' ? fallback : key

Object.defineProperty(window, 'matchMedia', {
  writable: true,
  value: jest.fn().mockImplementation((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addListener: jest.fn(),
    removeListener: jest.fn(),
    addEventListener: jest.fn(),
    removeEventListener: jest.fn(),
    dispatchEvent: jest.fn(),
  })),
})

jest.mock('@/hooks/useTranslation', () => ({
  useTranslation: () => ({ t: mockT }),
}))

jest.mock('next/link', () => {
  const MockLink = ({ children }: { children: React.ReactNode }) => <a>{children}</a>
  MockLink.displayName = 'MockLink'
  return MockLink
})

jest.mock('@/apis/knowledge-base', () => ({
  knowledgeBaseApi: {
    list: (...args: unknown[]) => mockListKnowledgeBases(...args),
    getAllGrouped: (...args: unknown[]) => mockGetAllGroupedKnowledgeBases(...args),
  },
}))

jest.mock('@/apis/knowledge', () => ({
  getOrganizationNamespace: (...args: unknown[]) => mockGetOrganizationNamespace(...args),
}))

jest.mock('@/apis/task-knowledge-base', () => ({
  taskKnowledgeBaseApi: {
    getBoundKnowledgeBases: jest.fn().mockResolvedValue({ items: [] }),
  },
}))

jest.mock('@/features/settings/hooks/useKnowledgeBaseOptions', () => ({
  useKnowledgeBaseOptions: () => mockUseKnowledgeBaseOptions(),
}))

jest.mock('@/components/ui/popover', () => ({
  Popover: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PopoverTrigger: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  PopoverContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

jest.mock('@/components/ui/command', () => ({
  Command: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  CommandEmpty: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  CommandGroup: ({ children }: { children: React.ReactNode }) => <section>{children}</section>,
  CommandInput: () => null,
  CommandItem: ({ children, onSelect }: { children: React.ReactNode; onSelect?: () => void }) => (
    <button onClick={onSelect}>{children}</button>
  ),
  CommandList: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  CommandSeparator: () => <hr />,
}))

jest.mock('@/components/ui/tabs', () => ({
  Tabs: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TabsList: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
  TabsTrigger: ({ children }: { children: React.ReactNode }) => <button>{children}</button>,
  TabsContent: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}))

const FAKE_PROVIDER = 'fake-provider'
const FAKE_KB: ExternalKnowledgeBase = {
  provider: FAKE_PROVIDER,
  knowledge_base_id: 'lib-1',
  knowledge_base_name: 'Fake Lib',
  scope: 'organization',
  document_count: 3,
}

function makeFakeKb(index: number): ExternalKnowledgeBase {
  return {
    provider: FAKE_PROVIDER,
    knowledge_base_id: `lib-${index}`,
    knowledge_base_name: `Fake Lib ${index}`,
    scope: 'organization',
    document_count: 1,
  }
}

function makeFakeDocument(index: number): ExternalKbNode {
  return {
    node_id: `document:doc-${index}`,
    raw_id: `doc-${index}`,
    name: `Doc ${index}`,
    node_type: 'document',
  }
}

beforeEach(() => {
  jest.clearAllMocks()
  registerExternalKnowledgeSource(FAKE_PROVIDER, {
    providerId: FAKE_PROVIDER,
    label: 'Fake Provider',
    capabilities: {
      supportsKnowledgeBaseSelection: true,
      supportsDocumentSelection: true,
      supportsDocumentTree: true,
      supportsScopedRetrieval: false,
    },
    scopes: [
      {
        key: 'organization',
        label: 'Organization',
        icon: 'organization',
      },
    ],
    listKnowledgeBases: mockListFakeKnowledgeBases,
    listNodes: mockListFakeNodes,
    toRef: kb => ({
      provider: FAKE_PROVIDER,
      mode: 'explicit',
      id: kb.knowledge_base_id,
      name: kb.knowledge_base_name,
      scope: kb.scope ?? undefined,
    }),
  })
  mockListFakeKnowledgeBases.mockResolvedValue({ items: [FAKE_KB] })
  mockListFakeNodes.mockResolvedValue({
    items: [
      {
        node_id: 'document:doc-1',
        raw_id: 'doc-1',
        name: 'Doc 1',
        node_type: 'document',
      },
    ],
  })
  mockListKnowledgeBases.mockResolvedValue({ items: [] })
  mockGetAllGroupedKnowledgeBases.mockResolvedValue({
    personal: {
      created_by_me: [],
      shared_with_me: [],
    },
    groups: [],
    organization: {
      namespace: 'acme-corp',
      display_name: 'Acme Corp',
      kb_count: 0,
      knowledge_bases: [],
    },
    summary: {
      total_count: 0,
      personal_count: 0,
      group_count: 0,
      organization_count: 0,
    },
  })
  mockGetOrganizationNamespace.mockResolvedValue({ namespace: 'acme-corp' })
  mockUseKnowledgeBaseOptions.mockReturnValue({ options: [], loading: false, error: null })
})

describe('external knowledge source registry — ContextSelector (conversation)', () => {
  it('renders browse-capable providers through the three-column picker', async () => {
    render(
      <ContextSelector
        open={true}
        onOpenChange={jest.fn()}
        selectedContexts={[]}
        onSelect={jest.fn()}
        onDeselect={jest.fn()}
        onReplaceContexts={jest.fn()}
      >
        <button>trigger</button>
      </ContextSelector>
    )

    await waitFor(() => {
      expect(
        screen.getByTestId(`knowledge-picker-source-external:${FAKE_PROVIDER}`)
      ).toBeInTheDocument()
    })
    expect(
      screen.getByTestId(`knowledge-picker-source-external:${FAKE_PROVIDER}`)
    ).toHaveTextContent('Fake Provider')

    fireEvent.click(screen.getByTestId(`knowledge-picker-source-external:${FAKE_PROVIDER}`))
    await waitFor(() =>
      expect(screen.getByTestId('knowledge-picker-external-scope-organization')).toBeInTheDocument()
    )
    fireEvent.click(screen.getByTestId('knowledge-picker-external-scope-organization'))

    await waitFor(() => {
      expect(mockListFakeKnowledgeBases).toHaveBeenCalledWith(
        expect.objectContaining({ scope: 'organization' })
      )
    })
    expect(await screen.findByTestId('knowledge-picker-external-kb-lib-1')).toBeInTheDocument()
  })

  it('pages through all external knowledge bases for the active scope', async () => {
    const startedAt = performance.now()
    const trace = (phase: string) =>
      paginationPhases.push({
        phase,
        elapsedMs: Math.round(performance.now() - startedAt),
      })
    const firstPage = deferredKnowledgeBasePage()
    const lastPage = deferredKnowledgeBasePage()
    trace('start')
    mockListFakeKnowledgeBases.mockImplementation((params?: { offset?: number }) => {
      trace(`page-${params?.offset}`)
      if (params?.offset === 0) return firstPage.promise
      if (params?.offset === 100) return lastPage.promise
      throw new Error(`Unexpected external knowledge offset: ${params?.offset}`)
    })

    await act(async () => {
      render(
        <ContextSelector
          open={true}
          onOpenChange={jest.fn()}
          selectedContexts={[]}
          onSelect={jest.fn()}
          onDeselect={jest.fn()}
          onReplaceContexts={jest.fn()}
        >
          <button>trigger</button>
        </ContextSelector>
      )
    })

    trace('rendered')
    fireEvent.click(screen.getByTestId(`knowledge-picker-source-external:${FAKE_PROVIDER}`))
    await act(async () => {
      fireEvent.click(screen.getByTestId('knowledge-picker-external-scope-organization'))
    })
    trace('scope-clicked')
    expect(mockListFakeKnowledgeBases).toHaveBeenCalledTimes(1)

    await act(async () => {
      firstPage.resolve({
        items: Array.from({ length: 100 }, (_, index) => makeFakeKb(index)),
        has_more: true,
      })
    })
    trace('first-page-delivered')
    expect(mockListFakeKnowledgeBases).toHaveBeenCalledTimes(2)
    expect(screen.getAllByText('picker.loading').length).toBeGreaterThan(0)
    expect(screen.queryByTestId('knowledge-picker-external-kb-lib-100')).not.toBeInTheDocument()

    await act(async () => {
      lastPage.resolve({ items: [makeFakeKb(100)], has_more: false })
    })
    trace('last-page-rendered')
    expect(screen.getByTestId('knowledge-picker-external-kb-lib-100')).toBeInTheDocument()
    expect(screen.getAllByTestId(/^knowledge-picker-external-kb-lib-/)).toHaveLength(101)
    expect(mockListFakeKnowledgeBases).toHaveBeenNthCalledWith(
      1,
      expect.objectContaining({ limit: 100, offset: 0 })
    )
    expect(mockListFakeKnowledgeBases).toHaveBeenNthCalledWith(
      2,
      expect.objectContaining({ limit: 100, offset: 100 })
    )
  })

  it('renders external nodes and returns focus to the opened library', async () => {
    mockListFakeNodes.mockResolvedValue({
      items: [makeFakeDocument(1)],
      has_more: false,
    })

    render(
      <ContextSelector
        open={true}
        onOpenChange={jest.fn()}
        selectedContexts={[]}
        onSelect={jest.fn()}
        onDeselect={jest.fn()}
        onReplaceContexts={jest.fn()}
      >
        <button>trigger</button>
      </ContextSelector>
    )

    await waitFor(() =>
      expect(
        screen.getByTestId(`knowledge-picker-source-external:${FAKE_PROVIDER}`)
      ).toBeInTheDocument()
    )
    fireEvent.click(screen.getByTestId(`knowledge-picker-source-external:${FAKE_PROVIDER}`))
    fireEvent.click(screen.getByTestId('knowledge-picker-external-scope-organization'))
    await waitFor(() =>
      expect(screen.getByTestId('knowledge-picker-external-kb-lib-1')).toBeInTheDocument()
    )
    const library = screen.getByTestId('knowledge-picker-external-kb-lib-1')
    fireEvent.click(library)

    await waitFor(() =>
      expect(
        screen.getByTestId('knowledge-picker-external-node-document:doc-1')
      ).toBeInTheDocument()
    )
    expect(mockListFakeNodes).toHaveBeenCalledWith(
      'lib-1',
      expect.objectContaining({ recursive: true, limit: 500, offset: 0 })
    )
    const back = screen.getByTestId('knowledge-picker-mobile-back')
    back.focus()
    fireEvent.click(back)
    expect(library).toHaveFocus()
  })

  it('writes a full ExternalKnowledgeRef (incl. mode/scope) onto the selectedContexts channel', async () => {
    const onSelect = jest.fn()
    const onReplaceContexts = jest.fn()
    render(
      <ContextSelector
        open={true}
        onOpenChange={jest.fn()}
        selectedContexts={[]}
        onSelect={onSelect}
        onDeselect={jest.fn()}
        onReplaceContexts={onReplaceContexts}
      >
        <button>trigger</button>
      </ContextSelector>
    )

    await waitFor(() =>
      expect(
        screen.getByTestId(`knowledge-picker-source-external:${FAKE_PROVIDER}`)
      ).toBeInTheDocument()
    )
    fireEvent.click(screen.getByTestId(`knowledge-picker-source-external:${FAKE_PROVIDER}`))
    await waitFor(() =>
      expect(screen.getByTestId('knowledge-picker-external-scope-organization')).toBeInTheDocument()
    )
    fireEvent.click(screen.getByTestId('knowledge-picker-external-scope-organization'))
    await waitFor(() =>
      expect(screen.getByTestId('knowledge-picker-external-kb-lib-1')).toBeInTheDocument()
    )
    fireEvent.click(screen.getByTestId('knowledge-picker-external-kb-lib-1'))

    await waitFor(() => {
      expect(
        screen.getByTestId('knowledge-picker-external-node-document:doc-1')
      ).toBeInTheDocument()
    })
    expect(onSelect).not.toHaveBeenCalled()
    fireEvent.click(screen.getByTestId('knowledge-picker-external-kb-select-lib-1'))
    expect(onReplaceContexts).toHaveBeenCalledWith(
      [],
      [
        expect.objectContaining({
          type: 'external_knowledge',
          id: 'external:fake-provider:explicit:organization:lib-1:knowledge_base:source',
          name: 'Fake Lib',
          ref: {
            provider: FAKE_PROVIDER,
            mode: 'explicit',
            id: 'lib-1',
            name: 'Fake Lib',
            scope: 'organization',
          },
        }),
      ]
    )
  })

  it('keeps whole-KB and document refs mutually exclusive for external sources', async () => {
    const onChange = jest.fn()
    mockListFakeNodes.mockResolvedValue({ items: [makeFakeDocument(1), makeFakeDocument(2)] })

    function StatefulSelector() {
      const [contexts, setContexts] = useState<ContextItem[]>([])
      const updateContexts = (next: ContextItem[]) => {
        onChange(next)
        setContexts(next)
      }

      return (
        <ContextSelector
          open={true}
          onOpenChange={jest.fn()}
          selectedContexts={contexts}
          onSelect={context => updateContexts([...contexts, context])}
          onDeselect={id => updateContexts(contexts.filter(context => context.id !== id))}
          onReplaceContexts={(idsToRemove, contextsToAdd) => {
            const idSet = new Set(idsToRemove)
            updateContexts([
              ...contexts.filter(context => !idSet.has(context.id)),
              ...contextsToAdd,
            ])
          }}
        >
          <button>trigger</button>
        </ContextSelector>
      )
    }

    render(<StatefulSelector />)

    await waitFor(() =>
      expect(
        screen.getByTestId(`knowledge-picker-source-external:${FAKE_PROVIDER}`)
      ).toBeInTheDocument()
    )
    fireEvent.click(screen.getByTestId(`knowledge-picker-source-external:${FAKE_PROVIDER}`))
    fireEvent.click(screen.getByTestId('knowledge-picker-external-scope-organization'))
    await waitFor(() =>
      expect(screen.getByTestId('knowledge-picker-external-kb-lib-1')).toBeInTheDocument()
    )

    fireEvent.click(screen.getByTestId('knowledge-picker-external-kb-lib-1'))
    await waitFor(() =>
      expect(
        screen.getByTestId('knowledge-picker-external-node-document:doc-1')
      ).toBeInTheDocument()
    )
    fireEvent.click(screen.getByTestId('knowledge-picker-external-kb-select-lib-1'))
    await waitFor(() =>
      expect(onChange).toHaveBeenLastCalledWith([
        expect.objectContaining({
          id: 'external:fake-provider:explicit:organization:lib-1:knowledge_base:source',
        }),
      ])
    )
    expect(onChange.mock.calls.at(-1)?.[0][0].ref.target_type).toBeUndefined()

    const documentRow = screen.getByTestId('knowledge-picker-external-node-document:doc-1')
    const selectionIndicator = documentRow.lastElementChild
    expect(selectionIndicator).not.toBeNull()
    fireEvent.click(selectionIndicator as Element)
    await waitFor(() =>
      expect(onChange).toHaveBeenLastCalledWith([
        expect.objectContaining({
          id: 'external:fake-provider:explicit:organization:lib-1:document:document:doc-2',
          ref: expect.objectContaining({
            name: 'Fake Lib',
            target_type: 'document',
            node_id: 'document:doc-2',
            document_id: 'doc-2',
            target_name: 'Doc 2',
          }),
        }),
      ])
    )

    fireEvent.click(screen.getByTestId('knowledge-picker-external-kb-select-lib-1'))
    await waitFor(() =>
      expect(onChange).toHaveBeenLastCalledWith([
        expect.objectContaining({
          id: 'external:fake-provider:explicit:organization:lib-1:knowledge_base:source',
          ref: expect.not.objectContaining({ target_type: 'document' }),
        }),
      ])
    )
  })

  it('uses external folders as batch selectors for descendant documents', async () => {
    const onChange = jest.fn()
    mockListFakeNodes.mockResolvedValue({
      items: [
        {
          node_id: 'folder:guides',
          raw_id: 'guides',
          name: 'Guides',
          node_type: 'folder',
          children: [makeFakeDocument(1), makeFakeDocument(2)],
        },
      ],
    })

    function StatefulSelector() {
      const [contexts, setContexts] = useState<ContextItem[]>([])
      return (
        <ContextSelector
          open={true}
          onOpenChange={jest.fn()}
          selectedContexts={contexts}
          onSelect={context => setContexts(current => [...current, context])}
          onDeselect={id => setContexts(current => current.filter(context => context.id !== id))}
          onReplaceContexts={(idsToRemove, contextsToAdd) => {
            setContexts(current => {
              const idSet = new Set(idsToRemove)
              const next = [...current.filter(context => !idSet.has(context.id)), ...contextsToAdd]
              onChange(next)
              return next
            })
          }}
        >
          <button>trigger</button>
        </ContextSelector>
      )
    }

    render(<StatefulSelector />)
    await waitFor(() =>
      expect(
        screen.getByTestId(`knowledge-picker-source-external:${FAKE_PROVIDER}`)
      ).toBeInTheDocument()
    )
    fireEvent.click(screen.getByTestId(`knowledge-picker-source-external:${FAKE_PROVIDER}`))
    fireEvent.click(screen.getByTestId('knowledge-picker-external-scope-organization'))
    fireEvent.click(await screen.findByTestId('knowledge-picker-external-kb-lib-1'))

    const folderSelection = await screen.findByTestId(
      'knowledge-picker-external-folder-scope-folder:guides'
    )
    fireEvent.click(folderSelection)

    await waitFor(() => {
      expect(onChange.mock.calls.at(-1)?.[0]).toHaveLength(2)
      expect(folderSelection).toHaveAttribute('aria-checked', 'true')
    })

    fireEvent.click(folderSelection)
    await waitFor(() => expect(onChange).toHaveBeenLastCalledWith([]))
  })

  it('opens and selects whole-KB-only external sources without a document loader', async () => {
    const onReplaceContexts = jest.fn()
    registerExternalKnowledgeSource(FAKE_PROVIDER, {
      providerId: FAKE_PROVIDER,
      label: 'Fake Provider',
      capabilities: {
        supportsKnowledgeBaseSelection: true,
        supportsDocumentSelection: false,
        supportsDocumentTree: false,
        supportsScopedRetrieval: false,
      },
      scopes: [
        {
          key: 'organization',
          label: 'Organization',
          icon: 'organization',
        },
      ],
      listKnowledgeBases: mockListFakeKnowledgeBases,
      toRef: kb => ({
        provider: FAKE_PROVIDER,
        mode: 'explicit',
        id: kb.knowledge_base_id,
        name: kb.knowledge_base_name,
        scope: kb.scope ?? undefined,
      }),
    })

    render(
      <ContextSelector
        open={true}
        onOpenChange={jest.fn()}
        selectedContexts={[]}
        onSelect={jest.fn()}
        onDeselect={jest.fn()}
        onReplaceContexts={onReplaceContexts}
      >
        <button>trigger</button>
      </ContextSelector>
    )

    await waitFor(() =>
      expect(
        screen.getByTestId(`knowledge-picker-source-external:${FAKE_PROVIDER}`)
      ).toBeInTheDocument()
    )
    fireEvent.click(screen.getByTestId(`knowledge-picker-source-external:${FAKE_PROVIDER}`))
    fireEvent.click(screen.getByTestId('knowledge-picker-external-scope-organization'))
    fireEvent.click(await screen.findByTestId('knowledge-picker-external-kb-lib-1'))

    await waitFor(() => {
      expect(screen.getByTestId('knowledge-picker-document-column')).toHaveTextContent('Fake Lib')
      expect(screen.getByTestId('knowledge-picker-document-column')).toHaveTextContent(
        'picker.emptyDocuments'
      )
    })
    expect(mockListFakeNodes).not.toHaveBeenCalled()

    fireEvent.click(screen.getByTestId('knowledge-picker-external-kb-select-lib-1'))
    expect(onReplaceContexts).toHaveBeenCalledWith(
      [],
      [
        expect.objectContaining({
          type: 'external_knowledge',
          ref: expect.objectContaining({
            provider: FAKE_PROVIDER,
            id: 'lib-1',
          }),
        }),
      ]
    )
  })

  it('opens external knowledge bases without selecting them when whole-KB selection is unsupported', async () => {
    const onSelect = jest.fn()
    registerExternalKnowledgeSource(FAKE_PROVIDER, {
      providerId: FAKE_PROVIDER,
      label: 'Fake Provider',
      capabilities: {
        supportsKnowledgeBaseSelection: false,
        supportsDocumentSelection: true,
        supportsDocumentTree: true,
        supportsScopedRetrieval: false,
      },
      scopes: [
        {
          key: 'organization',
          label: 'Organization',
          icon: 'organization',
        },
      ],
      listKnowledgeBases: mockListFakeKnowledgeBases,
      listNodes: mockListFakeNodes,
      toRef: kb => ({
        provider: FAKE_PROVIDER,
        mode: 'explicit',
        id: kb.knowledge_base_id,
        name: kb.knowledge_base_name,
        scope: kb.scope ?? undefined,
      }),
    })

    render(
      <ContextSelector
        open={true}
        onOpenChange={jest.fn()}
        selectedContexts={[]}
        onSelect={onSelect}
        onDeselect={jest.fn()}
        onReplaceContexts={jest.fn()}
      >
        <button>trigger</button>
      </ContextSelector>
    )

    await waitFor(() =>
      expect(
        screen.getByTestId(`knowledge-picker-source-external:${FAKE_PROVIDER}`)
      ).toBeInTheDocument()
    )
    fireEvent.click(screen.getByTestId(`knowledge-picker-source-external:${FAKE_PROVIDER}`))
    fireEvent.click(screen.getByTestId('knowledge-picker-external-scope-organization'))
    await waitFor(() =>
      expect(screen.getByTestId('knowledge-picker-external-kb-lib-1')).toBeInTheDocument()
    )

    fireEvent.click(screen.getByTestId('knowledge-picker-external-kb-lib-1'))

    await waitFor(() =>
      expect(
        screen.getByTestId('knowledge-picker-external-node-document:doc-1')
      ).toBeInTheDocument()
    )
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('disables external document rows when the provider does not support document selection', async () => {
    const onSelect = jest.fn()
    registerExternalKnowledgeSource(FAKE_PROVIDER, {
      providerId: FAKE_PROVIDER,
      label: 'Fake Provider',
      capabilities: {
        supportsKnowledgeBaseSelection: true,
        supportsDocumentSelection: false,
        supportsDocumentTree: true,
        supportsScopedRetrieval: false,
      },
      scopes: [
        {
          key: 'organization',
          label: 'Organization',
          icon: 'organization',
        },
      ],
      listKnowledgeBases: mockListFakeKnowledgeBases,
      listNodes: mockListFakeNodes,
      toRef: kb => ({
        provider: FAKE_PROVIDER,
        mode: 'explicit',
        id: kb.knowledge_base_id,
        name: kb.knowledge_base_name,
        scope: kb.scope ?? undefined,
      }),
    })

    render(
      <ContextSelector
        open={true}
        onOpenChange={jest.fn()}
        selectedContexts={[]}
        onSelect={onSelect}
        onDeselect={jest.fn()}
        onReplaceContexts={jest.fn()}
      >
        <button>trigger</button>
      </ContextSelector>
    )

    await waitFor(() =>
      expect(
        screen.getByTestId(`knowledge-picker-source-external:${FAKE_PROVIDER}`)
      ).toBeInTheDocument()
    )
    fireEvent.click(screen.getByTestId(`knowledge-picker-source-external:${FAKE_PROVIDER}`))
    fireEvent.click(screen.getByTestId('knowledge-picker-external-scope-organization'))
    await waitFor(() =>
      expect(screen.getByTestId('knowledge-picker-external-kb-lib-1')).toBeInTheDocument()
    )
    fireEvent.click(screen.getByTestId('knowledge-picker-external-kb-lib-1'))

    const documentRow = await screen.findByTestId('knowledge-picker-external-node-document:doc-1')
    expect(documentRow).toBeDisabled()
    expect(documentRow).toHaveAttribute('aria-disabled', 'true')
    fireEvent.click(documentRow)
    expect(onSelect).not.toHaveBeenCalled()
  })
})
