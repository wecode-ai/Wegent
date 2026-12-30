// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import { act, renderHook } from '@testing-library/react'

import {
  MAX_TRANSFER_SELECTION_COUNT,
  useKnowledgeResourceSelection,
} from '@/features/knowledge/document/hooks/useKnowledgeResourceSelection'
import { buildKnowledgeResourceTree } from '@/features/knowledge/document/utils/resource-tree'
import type { KnowledgeFolder } from '@/types/knowledge'
import { createDocument, createFolder as createBaseFolder } from '@/test/knowledgeFixtures'

function createFolder(overrides?: Partial<KnowledgeFolder>) {
  return createBaseFolder({ total_document_count: 2, ...overrides })
}

describe('useKnowledgeResourceSelection', () => {
  it('keeps folder selection as backend-resolved scope instead of expanding current-page documents', () => {
    const documents = [createDocument({ id: 11, folder_id: 1 })]
    const { index } = buildKnowledgeResourceTree([createFolder()], documents)
    const { result } = renderHook(() =>
      useKnowledgeResourceSelection({
        documents,
        treeIndex: index,
      })
    )

    act(() => {
      result.current.selectFolderScope(1, true)
    })

    expect(result.current.selectedFolderIds).toEqual(new Set([1]))
    expect(result.current.selectedDocumentIds).toEqual(new Set())
    expect(result.current.getPayload()).toEqual({ folderIds: [1], documentIds: [] })
    expect(result.current.summary.canTransfer).toBe(true)
    expect(result.current.summary.canMoveDocuments).toBe(false)
    expect(result.current.summary.canDeleteDocuments).toBe(false)
  })

  it('clears folder scope when current visible documents are selected from the header', () => {
    const documents = [createDocument({ id: 11, folder_id: 1 })]
    const { index } = buildKnowledgeResourceTree([createFolder()], documents)
    const { result } = renderHook(() =>
      useKnowledgeResourceSelection({
        documents,
        treeIndex: index,
      })
    )

    act(() => {
      result.current.selectFolderScope(1, true)
      result.current.selectVisibleDocuments(true)
    })

    expect(result.current.selectedFolderIds).toEqual(new Set())
    expect(result.current.selectedDocumentIds).toEqual(new Set([11]))
    expect(result.current.summary.canMoveDocuments).toBe(true)
    expect(result.current.summary.canDeleteDocuments).toBe(true)
  })

  it('removes selected ancestor folders when a descendant document is explicitly deselected', () => {
    const documents = [createDocument({ id: 11, folder_id: 2 })]
    const folders = [
      createFolder({
        children: [
          createFolder({
            id: 2,
            parent_id: 1,
            name: 'Child',
          }),
        ],
      }),
    ]
    const { index } = buildKnowledgeResourceTree(folders, documents)
    const { result } = renderHook(() =>
      useKnowledgeResourceSelection({
        documents,
        treeIndex: index,
      })
    )

    act(() => {
      result.current.selectFolderScope(1, true)
      result.current.selectDocument(documents[0], false)
    })

    expect(result.current.selectedFolderIds).toEqual(new Set())
    expect(result.current.isDocumentIncludedInFolderScope(documents[0])).toBe(false)
  })

  it('reports when a direct transfer selection exceeds the limit', () => {
    const documents = Array.from({ length: MAX_TRANSFER_SELECTION_COUNT + 1 }, (_, index) =>
      createDocument({ id: index + 1 })
    )
    const { index } = buildKnowledgeResourceTree([], documents)
    const { result } = renderHook(() =>
      useKnowledgeResourceSelection({
        documents,
        treeIndex: index,
      })
    )

    act(() => {
      result.current.selectVisibleDocuments(true)
    })

    expect(result.current.summary.canTransfer).toBe(true)
    expect(result.current.summary.transferLimitExceeded).toBe(true)
  })
})
