import { useLayoutEffect, useState } from 'react'

function createEventBinding<TArgs extends unknown[], TResult>(
  handler: (...args: TArgs) => TResult
) {
  let committed = handler
  return {
    update(next: typeof handler) {
      committed = next
    },
    invoke: (...args: TArgs) => committed(...args),
  }
}

export function useStableEvent<TArgs extends unknown[], TResult>(
  handler: (...args: TArgs) => TResult,
  owner?: unknown
): (...args: TArgs) => TResult {
  // Retained callbacks keep their owner's last committed handler after a scope change.
  const [binding, setBinding] = useState(() => ({ owner, event: createEventBinding(handler) }))
  let current = binding
  if (!Object.is(binding.owner, owner)) {
    current = { owner, event: createEventBinding(handler) }
    setBinding(current)
  }

  useLayoutEffect(() => {
    current.event.update(handler)
  }, [current, handler])

  return current.event.invoke
}
