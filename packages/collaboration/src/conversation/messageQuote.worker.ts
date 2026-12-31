import { projectMessageQuote } from './conversationSearchProjection'
import type { QuoteInput } from './messageQuoteFormat'

self.onmessage = ({ data }: MessageEvent<QuoteInput>) => {
  self.postMessage(projectMessageQuote(data))
}
