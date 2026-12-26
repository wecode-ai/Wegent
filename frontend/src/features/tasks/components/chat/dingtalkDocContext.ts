// SPDX-FileCopyrightText: 2025 Weibo, Inc.
//
// SPDX-License-Identifier: Apache-2.0

import type { DingtalkDocNode, DingtalkNodeSource } from '@/types/dingtalk-doc'
import type { DingTalkDocContext, ContextItem } from '@/types/context'

export function visitDingTalkNodes(
  nodes: DingtalkDocNode[],
  visit: (node: DingtalkDocNode, key: string) => void
) {
  for (const node of nodes) {
    visit(node, getDingTalkSelectionKey(node.source, node.dingtalk_node_id))
    if (node.children) visitDingTalkNodes(node.children, visit)
  }
}

/** Build a stable selection key for a DingTalk node. */
export function getDingTalkSelectionKey(source: DingtalkNodeSource, nodeId: string): string {
  return `${source}:${nodeId}`
}

export function buildDingTalkDocContext(
  node: DingtalkDocNode,
  workspace?: DingtalkDocNode
): DingTalkDocContext {
  const workspaceId =
    node.source === 'wikispace' ? workspace?.workspace_id || node.workspace_id : undefined
  const workspaceName =
    node.source === 'wikispace'
      ? workspace?.name || (node.dingtalk_node_id === node.workspace_id ? node.name : undefined)
      : undefined
  return {
    id: getDingTalkSelectionKey(node.source, node.dingtalk_node_id),
    name: node.name,
    type: 'dingtalk_doc',
    doc_url: node.doc_url,
    node_type: node.node_type,
    dingtalk_node_id: node.dingtalk_node_id,
    source: node.source,
    workspace_id: workspaceId,
    workspace_name: workspaceName,
  }
}

export function getDingTalkSelectedIds(selectedContexts: ContextItem[]): Set<string> {
  return new Set(
    selectedContexts
      .filter((ctx): ctx is DingTalkDocContext => ctx.type === 'dingtalk_doc')
      .map(ctx => {
        const source: DingtalkNodeSource =
          ctx.source === 'wikispace' || ctx.source === 'docs' ? ctx.source : 'docs'
        return getDingTalkSelectionKey(source, ctx.dingtalk_node_id)
      })
  )
}
