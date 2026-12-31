import { useChoiceSearch } from '@wegent/collaboration/controls'
import { useMemo } from 'react'
import { getModelBaseLabel } from '@/lib/model-ui'
import type { ConversationExecutionTool as Tool } from '@/providers'

function* fields(tool: Tool) {
  yield tool.label
  yield tool.id
  for (const model of tool.models) {
    const label = getModelBaseLabel(model)
    yield label
    if (model.name !== label) yield model.name
    if (model.modelId && model.modelId !== label && model.modelId !== model.name)
      yield model.modelId
  }
}

export function useWorkbenchToolSearch(tools: readonly Tool[], term: string) {
  const { find, pending, failed } = useChoiceSearch(tools, fields, !!term)
  const results = useMemo(() => (term ? find(term) : null), [find, term])
  return { results, pending, failed }
}
