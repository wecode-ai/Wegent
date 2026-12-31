import { createContext } from 'react'
import { isOversizedAtomicMarkdownChunk } from '../markdown/assistantMarkdownWindowing'
import { projectMessageQuote } from './conversationSearchProjection'
import type { QuoteInput } from './messageQuoteFormat'

type MainComposerAction =
  | { kind?: 'forward'; label: string; append(text: string): void }
  | { kind: 'quote'; label: string; selectionLabel: string; quote(input: QuoteInput): void }
  | null

export const MainComposerActionContext = createContext<MainComposerAction>(null)

export function composerActionFor(
  action: MainComposerAction,
  author: string | undefined,
  format: QuoteInput['format']
) {
  if (action?.kind !== 'quote') return action?.append
  if (author !== 'user' && author !== 'assistant') return
  return (content: string) => action.quote({ author, format, content })
}

export function prepareMessageQuote(input: QuoteInput) {
  const { content, format } = input
  if (format === 'markdown' && isOversizedAtomicMarkdownChunk(content)) {
    const worker = new Worker(new URL('./messageQuote.worker.ts', import.meta.url), {
      type: 'module',
    })
    worker.postMessage(input)
    return worker
  }
  return projectMessageQuote(input)
}
