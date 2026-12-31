import { SquareTerminal } from 'lucide-react'
import { providerExecutionToolId } from '@wegent/chat-core/runtime-model-selection'
import { isAntigravityTool } from '@/features/workbench/runtimeModelSelection'
import { OPENCODE_ACP_PROVIDER_ID } from '@/providers'

const codex = Array.from({ length: 6 }, (_, i) => (
  <path
    key={i}
    transform={`rotate(${i * 60} 12 12)`}
    d="M12 8.2 17.1 11.15V17a5.25 5.25 0 0 1-9.84 2.55"
  />
))

const claude = (
  <g stroke="#d97757" strokeWidth={2.3}>
    {Array.from({ length: 14 }, (_, i) => (
      <path
        key={i}
        d={`M12 12V${[1.6, 2, 3, 1.2, 1.7, 2.8, 1][i % 7]}`}
        transform={`rotate(${(i * 360) / 14 + 6} 12 12)`}
      />
    ))}
  </g>
)

const antigravity = (
  <g strokeWidth={3.7}>
    <path d="M2.5 17.5C6 17 8 6 12 6" stroke="#4285f4" />
    <path d="M12 6c4 0 6 11 9.5 11.5" stroke="#ea4335" />
    <path d="M18 14.4q1.9 3 3.5 3.1" stroke="#fbbc04" />
    <path d="M9.7 7.3Q11 5.5 13.1 6.4" stroke="#34a853" />
  </g>
)

const openCode = (
  <g fill="currentColor" stroke="none">
    <path fillRule="evenodd" d="M3 1h18v22H3ZM8 6v12h8V6Z" />
    <path opacity=".35" d="M8 6h8v8H8Z" />
  </g>
)

function mark(id?: string) {
  if (id === 'codex') return codex
  if (id === 'claude_code') return claude
  if (isAntigravityTool(id)) return antigravity
  if (id === providerExecutionToolId(OPENCODE_ACP_PROVIDER_ID)) return openCode
}

export function WorkbenchToolIcon({
  toolId,
  className = 'size-4 shrink-0',
}: {
  toolId?: string
  className?: string
}) {
  const icon = mark(toolId)
  if (!icon) return <SquareTerminal aria-hidden className={className} />
  return (
    <svg
      aria-hidden
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      {icon}
    </svg>
  )
}
