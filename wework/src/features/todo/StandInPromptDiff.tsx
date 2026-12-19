import { diffLines } from 'diff'
import { useMemo } from 'react'

export function StandInPromptDiff({
  before,
  after,
  testId,
}: {
  before: string
  after: string
  testId?: string
}) {
  const changes = useMemo(
    () => diffLines(before, after).filter(part => part.added || part.removed),
    [before, after]
  )
  return changes.length > 0 ? (
    <div className="overflow-hidden rounded-lg border border-border text-sm" data-testid={testId}>
      {changes.map((part, index) => (
        <div key={index} className={part.added ? 'bg-success/10' : 'bg-destructive/10'}>
          {part.value
            .replace(/\n$/, '')
            .split('\n')
            .map((line, i) => (
              <div key={i} className="flex gap-2 px-2 py-0.5">
                <span className={part.added ? 'text-success' : 'text-destructive'}>
                  {part.added ? '+' : '−'}
                </span>
                <span className="min-w-0 whitespace-pre-wrap break-words">{line}</span>
              </div>
            ))}
        </div>
      ))}
    </div>
  ) : null
}
