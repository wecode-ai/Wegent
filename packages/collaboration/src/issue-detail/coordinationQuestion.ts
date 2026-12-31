import type { RequestUserInputQuestion } from '@wegent/chat-core/runtime'
import type { IssuePendingReply } from '../types'

// Only a pending reply identifies a question. Ordinary comment lists are not forms.
export function coordinationQuestion(
  pending: IssuePendingReply,
  content: string
): RequestUserInputQuestion {
  const original = { id: pending.questionId, question: content, is_other: true }
  const lines = content.trim().split(/\r?\n/)
  const marker = lines.findIndex(line => /^\[(单选|多选|Single choice|Multiple choice)\] /.test(line))
  if (marker < 0) {
    // Historical replies may end in an explicit decision section without options.
    const decision = lines.findIndex(line =>
      /^#{1,6}[ \t]+(?:待确认授权|待确认事项|待确认问题|需要你确认|Questions for confirmation|Authorization requested)[：:]?\s*$/i.test(line)
    )
    if (decision <= 0) return original
    const body = lines.slice(decision + 1).join('\n').trim()
    if (!body) return original
    return {
      ...original,
      question: lines[decision].replace(/^#+\s*/, '') + '\n' + body,
      question_context: lines.slice(0, decision).join('\n').trim(),
    }
  }

  const heading = lines[marker]!
  const title = heading.slice(heading.indexOf(']') + 1).trim()
  if (!title) return original
  const labels = new Set<string>()
  for (const line of lines.slice(marker + 1)) {
    if (!line.trim()) continue
    if (!line.startsWith('- ')) return original
    const label = line.slice(2).trim()
    if (!label || labels.has(label)) return original
    labels.add(label)
  }
  if (labels.size < 2) return original
  return {
    ...original,
    question: title,
    question_context: lines.slice(0, marker).join('\n').trim(),
    multi_select: /^\[(多选|Multiple choice)\]/.test(heading),
    options: Array.from(labels, label => ({ label })),
  }
}
