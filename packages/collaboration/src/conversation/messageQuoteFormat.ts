export type QuoteAuthor = 'assistant' | 'user'

export interface QuoteInput {
  author: QuoteAuthor
  format: 'markdown' | 'text'
  content: string
}

// Each line remains literal, even for code fences, authorization records and prompt mentions.
// The executor scans for link delimiters even inside Markdown code.
export function literalMessageQuote(text: string) {
  return (
    '> ' +
    text
      .replace(/[\\`*_[\]<>#~|!+.-]/g, '\\$&')
      .replaceAll('](', ']\\(')
      .replace(/\r\n?|\n/g, '  \n> ')
  )
}

export function encodeMessageQuote(author: QuoteAuthor, text: string) {
  return '> [!QUOTE] ' + author + '\n' + literalMessageQuote(text.trim())
}

// Keep the source and the reply in one human-readable message through queueing and replay.
// An ordinary user-authored Markdown blockquote is part of the reply, never a parent.
export function splitMessageQuote(content: string) {
  if (!content.startsWith('> [!QUOTE] ')) return
  const header = /^> \[!QUOTE\] (assistant|user)\n> /.exec(content)
  if (!header) return
  const end = content.indexOf('\n\n', header[0].length)
  const source = end < 0 ? content : content.slice(0, end)
  const body = source.slice(header[0].length)
  if (!body || /\n(?!> )/.test(body)) return
  return {
    author: header[1] as QuoteAuthor,
    body,
    source,
    reply: end < 0 ? '' : content.slice(end + 2),
  }
}

export function decodeMessageQuoteBody(body: string) {
  return body.replace(/ {2}\n> |\n> /g, '\n').replace(/\\(.)/g, '$1')
}

export function readMessageQuote(content: string) {
  const quote = splitMessageQuote(content)
  if (!quote) return
  const { author, body, source, reply } = quote
  return { author, text: decodeMessageQuoteBody(body), source, reply }
}
